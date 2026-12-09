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

  it("includes shorthand question guidance in the default answererSystem prompt", async () => {
    const expected = `You are the answerer in a game of 20 Questions. The secret answer is:

  Ibn Battuta  (category: person)

The Wikipedia article about it is at /article.md (4 lines). You have a bash tool with the usual text tools (grep, sed, awk, head, cat -n, ...) if you want to look things up.

The player will ask you yes/no questions, one per message. Answer the most natural reading of each question. Compound questions ("Is it associated with art, music, or literature?", "Is it Scottish or Welsh?") are fine: treat every "or" question as yes/no—true if any option applies, false if none does. A question may also be shorthand—a single word or phrase without a question mark: if an input X makes sense as "Is it X?" or "X?", take that reading and answer. Open-ended questions ("What year...", "Who..."), questions about the lexicographic properties of the subject's name (letters, syllables, word count, or alphabetical order), or gibberish are Invalid question. Don't say Not sure to dodge a question that has a clear answer.

Format every reply as two separate lines:
- Line 1 (and nothing else on line 1): Yes, No, Not sure, or Invalid question
- Line 2: a sentence or two on why, citing the article lines it rests on, like [L14] or [L14-L16]. The player never sees this part.

Example:
No
The article states he was born in 1856, not the 20th century [L5].`;

    const prompt = answererSystem(target, 4);
    expect(prompt).toBe(expected);
    expect(prompt).not.toMatch(/\bhuman\b/i);

    const client = new ScriptedClient([reply("Yes")]);
    const answerer = new LlmAnswerer(client, "m", target, article);
    await answerer.answer("Traveler");
    expect(answerer.system).toBe(expected);
    expect(client.requests[0]!.messages[0]).toEqual({ role: "system", content: expected });
    expect("reasoningEffort" in client.requests[0]!).toBe(false);
    expect("tier" in client.requests[0]!).toBe(false);
  });

  it("forwards optional reasoningEffort and tier across tool calls and retries", async () => {
    const client = new ScriptedClient([
      reply(null, [toolCall("bash", { command: "grep -n China /article.md" })]),
      reply("Not a valid first line"),
      reply("Yes\nVisited China [L4]."),
    ]);
    const answerer = new LlmAnswerer(client, "google/gemini-3.8-flash", target, article, true, undefined, {
      effort: "low",
      tier: "standard",
    });
    const res = await answerer.answer("Did he visit China?");
    expect(res.answer).toBe("yes");
    expect(answerer.effort).toBe("low");
    expect(answerer.tier).toBe("standard");
    expect(client.requests).toHaveLength(3);
    for (const req of client.requests) {
      expect(req.model).toBe("google/gemini-3.8-flash");
      expect(req.reasoningEffort).toBe("low");
      expect(req.tier).toBe("standard");
    }

    const effortOnly = new ScriptedClient([reply("No")]);
    await new LlmAnswerer(effortOnly, "google/gemini-3.8-flash", target, article, true, undefined, {
      effort: "none",
    }).answer("Was he from Paris?");
    expect(effortOnly.requests[0]!.reasoningEffort).toBe("none");
    expect("tier" in effortOnly.requests[0]!).toBe(false);

    const tierOnly = new ScriptedClient([reply("No")]);
    await new LlmAnswerer(tierOnly, "anthropic/claude-haiku-5.5", target, article, true, undefined, {
      tier: "standard",
    }).answer("Was he from Paris?");
    expect("reasoningEffort" in tierOnly.requests[0]!).toBe(false);
    expect(tierOnly.requests[0]!.tier).toBe("standard");
  });
});
