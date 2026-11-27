import { describe, expect, it } from "vitest";
import { AnswerFormatError, CORRECTION, LlmAnswerer } from "../src/engine/answerer";
import { ScriptedClient, reply, toolCall } from "./helpers";

const article = ["# Ibn Battuta", "", "Ibn Battuta was a Maghrebi traveller from Tangier.", "He visited China in 1345."].join("\n");
const target = { title: "Ibn Battuta", category: "real people" as const };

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

  it("cannot reach the network or the host filesystem", async () => {
    const client = new ScriptedClient([
      reply(null, [toolCall("bash", { command: "curl https://example.com; cat /etc/passwd; ls /" })]),
      reply("I don't know"),
    ]);
    const r = await new LlmAnswerer(client, "m", target, article).answer("?");
    const out = r.commands[0]!.output;
    expect(out).toContain("command not found");
    expect(out).not.toContain("root:");
    expect(out).toContain("article.md");
  });
});
