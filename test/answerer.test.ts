import { describe, expect, it } from "vitest";
import { AnswerFormatError, CORRECTION, LlmAnswerer, answererSystem } from "../src/engine/answerer";
import { ScriptedClient, reply, toolCall } from "./helpers";

const article = ["# Ibn Battuta", "", "Ibn Battuta was a Maghrebi traveller from Tangier.", "He visited China in 1345."].join("\n");
const target = { title: "Ibn Battuta", category: "person" as const };

describe("LlmAnswerer", () => {
  it("runs bash commands against the article and returns only a valid answer", async () => {
    const client = new ScriptedClient([
      reply(null, [toolCall("bash", { command: "grep -n China /article.md" })]),
      (req) => {
        const last = req.messages.at(-1)!;
        expect(last).toMatchObject({ role: "tool", content: "4:He visited China in 1345.\n" });
        return reply("Yes\nHe visited China [L4].");
      },
    ]);
    const a = new LlmAnswerer(client, "m", target, article);
    const r = await a.answer("Did they go to China?");
    expect(r).toMatchObject({ answer: "yes", cited: [4], citedUnseen: [], rejectedReplies: [] });
    expect(r.commands[0]!.command).toBe("grep -n China /article.md");
  });

  it("flags citations of lines its commands never printed", async () => {
    const client = new ScriptedClient([reply("No\nHe was from Tangier [L3].")]);
    const r = await new LlmAnswerer(client, "m", target, article).answer("Was he from Paris?");
    expect(r.citedUnseen).toEqual([3]);
  });

  it("corrects a reply that sneaks in a hint, then accepts the retry", async () => {
    const client = new ScriptedClient([reply("No, but you're very close!"), reply("No")]);
    const r = await new LlmAnswerer(client, "m", target, article).answer("Is it Marco Polo?");
    expect(r.answer).toBe("no");
    expect(r.rejectedReplies).toEqual(["No, but you're very close!"]);
    expect(client.requests[1]!.messages.at(-1)).toEqual({ role: "user", content: CORRECTION });
  });

  it("gives up after four bad replies", async () => {
    const client = new ScriptedClient(Array.from({ length: 4 }, () => reply("Hint: Morocco")));
    await expect(new LlmAnswerer(client, "m", target, article).answer("?")).rejects.toBeInstanceOf(AnswerFormatError);
  });

  it("keeps one conversation and mentions wrong guesses with the next question", async () => {
    const client = new ScriptedClient([reply("Yes"), reply("No")]);
    const a = new LlmAnswerer(client, "m", target, article);
    await a.answer("Is it a person?");
    a.noteWrongGuess("Marco Polo");
    await a.answer("Is it European?");
    const msgs = client.requests[1]!.messages;
    expect(msgs.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "Is it a person?",
      '(The player guessed "Marco Polo"; that was wrong.)\nIs it European?',
    ]);
  });

  it("starts fresh for every question when history is off", async () => {
    const client = new ScriptedClient([reply("Yes"), reply("No")]);
    const a = new LlmAnswerer(client, "m", target, article, false);
    await a.answer("Q1");
    await a.answer("Q2");
    expect(client.requests[1]!.messages.filter((m) => m.role !== "system")).toEqual([{ role: "user", content: "Q2" }]);
  });

  it("keeps every turn's messages, tool calls included, even when history is off", async () => {
    const client = new ScriptedClient([
      reply(null, [toolCall("bash", { command: "head -1 /article.md" })]),
      { ...reply("Yes\nSee [L1]."), message: { role: "assistant", content: "Yes\nSee [L1].", reasoning: "check the article" } },
      reply("Maybe"),
      reply("No"),
    ]);
    const a = new LlmAnswerer(client, "m", target, article, false);
    await a.answer("Q1");
    await a.answer("Q2");
    expect(a.turns.map((t) => t.question)).toEqual(["Q1", "Q2"]);
    const [t1, t2] = a.turns;
    expect(t1!.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(t1!.messages[1]).toMatchObject({ tool_calls: [{ function: { name: "bash" } }] });
    expect(t1!.messages[2]).toMatchObject({ role: "tool", content: expect.stringContaining("Ibn Battuta") });
    expect(t1!.messages[3]).toMatchObject({ reasoning: "check the article" });
    expect(t2!.messages.map((m) => m.content)).toEqual(["Q2", "Maybe", CORRECTION, "No"]);
    // A restored answerer carries its turns on.
    expect(new LlmAnswerer(client, "m", target, article, false).restore(a.snapshot()).turns).toEqual(a.turns);
  });

  it("keeps a turn that failed", async () => {
    const client = new ScriptedClient([reply("?"), reply("?"), reply("?"), reply("?")]);
    const a = new LlmAnswerer(client, "m", target, article);
    await expect(a.answer("Q1")).rejects.toBeInstanceOf(AnswerFormatError);
    expect(a.turns).toHaveLength(1);
    expect(a.turns[0]!.messages.at(-1)).toMatchObject({ role: "user", content: CORRECTION });
  });

  it("cannot reach the network or the host filesystem", async () => {
    const client = new ScriptedClient([
      reply(null, [toolCall("bash", { command: "curl https://example.com; cat /etc/passwd; ls /" })]),
      reply("Not sure"),
    ]);
    const r = await new LlmAnswerer(client, "m", target, article).answer("?");
    const out = r.commands[0]!.output;
    expect(out).toContain("command not found");
    expect(out).not.toContain("root:");
    expect(out).toContain("article.md");
  });

  it("keeps the default answererSystem prompt byte-for-byte unchanged and gates human shorthand guidance on humanGuesser", async () => {
    const baseline = `You are the answerer in a game of 20 Questions. The secret answer is:

  Ibn Battuta  (category: person)

The Wikipedia article about it is at /article.md (4 lines). You have a bash tool with the usual text tools (grep, sed, awk, head, cat -n, ...) if you want to look things up.

The player will ask you yes/no questions, one per message. Answer the most natural reading of each question. Compound questions ("Is it associated with art, music, or literature?") are fine: an "or" question is true if any part is. Don't say Not sure to dodge a question that has a clear answer.

Format every reply like this:
- First line: exactly one of Yes, No, Not sure, Invalid question.
- After that: a sentence or two on why, citing the article lines it rests on, like [L14] or [L14-L16]. The player never sees this part.`;

    expect(answererSystem(target, 4)).toBe(baseline);
    expect(answererSystem(target, 4, { humanGuesser: false })).toBe(baseline);
    expect(answererSystem(target, 4)).not.toContain("shorthand");

    const humanPrompt = answererSystem(target, 4, { humanGuesser: true });
    expect(humanPrompt).toContain(
      'Human players often type shorthand—a single word or phrase without a question mark. If an input X makes sense as a yes/no question read as "Is it X?" or "X?", take that reading and answer.',
    );

    const defaultClient = new ScriptedClient([reply("Yes")]);
    await new LlmAnswerer(defaultClient, "m", target, article).answer("Is it a person?");
    expect(defaultClient.requests[0]!.messages[0]).toEqual({ role: "system", content: baseline });

    const humanClient = new ScriptedClient([reply("Yes")]);
    const humanAnswerer = new LlmAnswerer(humanClient, "m", target, article, true, undefined, { humanGuesser: true });
    await humanAnswerer.answer("Traveler");
    expect(humanAnswerer.system).toBe(humanPrompt);
    expect(humanClient.requests[0]!.messages[0]).toEqual({ role: "system", content: humanPrompt });
  });
});
