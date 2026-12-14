import { Bash } from "just-bash";
import { type Answer, CORRECTION, MAX_ANSWER_TRIES, parseCitations, parseReply } from "./rules";
import { type ChatClient, type ChatRequest, type Message, ModelError, type ReasoningEffort, type Tool } from "./chat";
import { addUsage, emptyUsage, type AnswerTurn, type Command, type Target, type Usage } from "./types";

export { CORRECTION };

export interface AnswerResult {
  answer: Answer;
  reason: string;
  rejectedReplies: string[];
  commands: Command[];
  cited: number[];
  citedUnseen: number[];
}

export interface Answerer {
  answer(question: string): Promise<AnswerResult>;
  noteWrongGuess(guess: string): void;
}

export class AnswerFormatError extends ModelError {}

const MAX_OUTPUT_CHARS = 20_000;
const COMMAND_TIMEOUT_MS = 10_000;
// Cap bash tool rounds per answer turn so a looping answerer cannot burn the
// Worker subrequest budget inside one alarm invocation.
export const MAX_BASH_ROUNDS = 8;

export function answererSystem(target: Pick<Target, "title" | "category">, articleLines: number): string {
  const cat = target.category ? `  (category: ${target.category})` : "";
  return `You are the answerer in a game of 20 Questions. The secret answer is:

  ${target.title}${cat}

The Wikipedia article about it is at /article.md (${articleLines} lines). You have a bash tool with the usual text tools (grep, sed, awk, head, cat -n, ...) if you want to look things up.

The player will ask you yes/no questions, one per message. Answer the most natural reading of each question. Compound questions ("Is it associated with art, music, or literature?", "Is it Scottish or Welsh?") are fine: treat every "or" question as yes/no—true if any option applies, false if none does. A question may also be shorthand—a single word or phrase without a question mark: if an input X makes sense as "Is it X?" or "X?", take that reading and answer. Open-ended questions ("What year...", "Who..."), questions about the lexicographic properties of the subject's name (letters, syllables, word count, or alphabetical order), or gibberish are Invalid question. Don't say Not sure to dodge a question that has a clear answer.

Format every reply as two separate lines:
- Line 1 (and nothing else on line 1): Yes, No, Not sure, or Invalid question
- Line 2: a sentence or two on why, citing the article lines it rests on, like [L14] or [L14-L16]. The player never sees this part.

Example:
No
The article states he was born in 1856, not the 20th century [L5].`;
}

const BASH_TOOL: Tool = {
  type: "function",
  function: {
    name: "bash",
    description: "Run a bash command in a sandbox containing /article.md. No network.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
};

export function unseenCitations(cited: number[], articleLines: string[], outputs: string): number[] {
  return cited.filter((n) => {
    const text = articleLines[n - 1]?.trim();
    return text ? !outputs.includes(text.slice(0, 200)) : false;
  });
}

export interface AnswererSnapshot {
  usage: Usage;
  messages: Message[];
  seenOutputs: string;
  pending: string[];
  // Optional: snapshots from before transcripts were kept have none.
  turns?: AnswerTurn[];
}

export interface LlmAnswererOptions {
  effort?: ReasoningEffort;
  tier?: ChatRequest["tier"];
  // Optional per-turn cap on bash tool rounds (set by live Worker games; omitted by benchmarks).
  maxBashRounds?: number;
}

export class LlmAnswerer implements Answerer {
  usage = emptyUsage();
  messages: Message[] = [];
  // Every turn's messages, kept even when `messages` is reset between questions.
  turns: AnswerTurn[] = [];
  readonly system: string;
  readonly effort?: ReasoningEffort;
  readonly tier?: ChatRequest["tier"];
  readonly maxBashRounds?: number;
  private readonly lines: string[];
  private bash: Bash;
  private seenOutputs = "";
  private pending: string[] = [];

  constructor(
    private readonly client: ChatClient,
    readonly model: string,
    target: Pick<Target, "title" | "category">,
    private readonly article: string,
    private readonly keepHistory = true,
    private readonly signal?: AbortSignal,
    options?: LlmAnswererOptions,
  ) {
    this.effort = options?.effort;
    this.tier = options?.tier;
    this.maxBashRounds = options?.maxBashRounds;
    this.lines = article.split("\n");
    this.system = answererSystem(target, this.lines.length);
    this.bash = this.freshBash();
  }

  // The bash sandbox isn't saved: a restored answerer starts with a fresh copy of the article.
  snapshot(): AnswererSnapshot {
    return structuredClone({ usage: this.usage, messages: this.messages, seenOutputs: this.seenOutputs, pending: this.pending, turns: this.turns });
  }

  restore(s: AnswererSnapshot): this {
    ({ usage: this.usage, messages: this.messages, seenOutputs: this.seenOutputs, pending: this.pending } = structuredClone(s));
    this.turns = structuredClone(s.turns ?? []);
    return this;
  }

  // Carries on another answerer's game on this one's model: its usage and
  // transcript, and the wrong guesses so far, but not its conversation, which
  // may hold another vendor's reasoning and tool-call ids.
  carryOver(from: Pick<AnswererSnapshot, "usage" | "turns">, wrongGuesses: readonly string[]): this {
    this.usage = structuredClone(from.usage);
    this.turns = structuredClone(from.turns ?? []);
    for (const g of wrongGuesses) this.noteWrongGuess(g);
    return this;
  }

  private freshBash(): Bash {
    return new Bash({ files: { "/article.md": this.article.endsWith("\n") ? this.article : `${this.article}\n` }, cwd: "/" });
  }

  noteWrongGuess(guess: string): void {
    if (this.keepHistory) this.pending.push(`(The player guessed ${JSON.stringify(guess)}; that was wrong.)`);
  }

  private async run(command: string): Promise<string> {
    try {
      const r = await this.bash.exec(command, { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) });
      let out = r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "");
      if (r.exitCode !== 0) out += `\n[exit ${r.exitCode}]`;
      if (out.length > MAX_OUTPUT_CHARS) out = `${out.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated]`;
      return out || "(no output)";
    } catch (e) {
      return `[error] ${(e as Error).message}`;
    }
  }

  private async reply(commands: Command[], bashBudget: { used: number; warned: boolean }): Promise<string> {
    for (;;) {
      const res = await this.client.chat(
        {
          model: this.model,
          messages: [{ role: "system", content: this.system }, ...this.messages],
          tools: [BASH_TOOL],
          ...(this.effort !== undefined ? { reasoningEffort: this.effort } : {}),
          ...(this.tier !== undefined ? { tier: this.tier } : {}),
        },
        this.signal,
      );
      addUsage(this.usage, res.usage);
      this.messages.push(res.message);
      const calls = res.message.tool_calls ?? [];
      if (!calls.length) return (res.message.content ?? "").trim();
      if (this.maxBashRounds !== undefined && bashBudget.used >= this.maxBashRounds) {
        for (const call of calls) {
          this.messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "[error] bash tool limit reached for this turn; answer the question now",
          });
        }
        if (bashBudget.warned) {
          throw new AnswerFormatError(`exceeded ${this.maxBashRounds} bash rounds in one turn`);
        }
        bashBudget.warned = true;
        continue;
      }
      bashBudget.used++;
      for (const call of calls) {
        let command = "";
        try {
          command = String(JSON.parse(call.function.arguments || "{}").command ?? "");
        } catch {}
        const output = command ? await this.run(command) : "[error] missing command";
        commands.push({ command, output });
        this.seenOutputs += `\n${output}`;
        this.messages.push({ role: "tool", tool_call_id: call.id, content: output });
      }
    }
  }

  async answer(question: string): Promise<AnswerResult> {
    if (!this.keepHistory) {
      this.messages = [];
      this.seenOutputs = "";
      this.bash = this.freshBash();
    }
    const start = this.messages.length;
    this.messages.push({ role: "user", content: [...this.pending, question].join("\n") });
    this.pending = [];
    try {
      return await this.answerTurn();
    } finally {
      this.turns.push({ question, messages: structuredClone(this.messages.slice(start)) });
    }
  }

  private async answerTurn(): Promise<AnswerResult> {
    const commands: Command[] = [];
    const attempts: string[] = [];
    const bashBudget = { used: 0, warned: false };
    for (let i = 0; i < MAX_ANSWER_TRIES; i++) {
      const text = await this.reply(commands, bashBudget);
      attempts.push(text);
      const { answer, reason } = parseReply(text);
      if (answer) {
        const cited = parseCitations(reason);
        return {
          answer,
          reason,
          rejectedReplies: attempts.slice(0, -1),
          commands,
          cited,
          citedUnseen: unseenCitations(cited, this.lines, this.seenOutputs),
        };
      }
      this.messages.push({ role: "user", content: CORRECTION });
    }
    throw new AnswerFormatError(`no valid answer after ${MAX_ANSWER_TRIES} tries: ${JSON.stringify(attempts).slice(0, 500)}`);
  }
}
