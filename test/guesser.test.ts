import { describe, expect, it } from "vitest";
import { LlmGuesser } from "../src/engine/guesser";
import { ModelError } from "../src/engine/openrouter";
import { ScriptedClient, reply, toolCall } from "./helpers";

describe("LlmGuesser", () => {
  it("sends answers back as the result of its own tool call", async () => {
    const ask = toolCall("ask_question", { question: "Is it alive?" });
    const client = new ScriptedClient([reply(null, [ask]), reply(null, [toolCall("make_guess", { guess: "Tiger" })])]);
    const g = new LlmGuesser(client, "m");
    expect(await g.next("Start")).toMatchObject({ kind: "question", text: "Is it alive?" });
    expect(await g.next("Yes.")).toMatchObject({ kind: "guess", text: "Tiger" });
    expect(client.requests[1]!.messages.at(-1)).toEqual({ role: "tool", tool_call_id: ask.id, content: "Yes." });
  });

  it("acts on only the first of several tool calls", async () => {
    const first = toolCall("ask_question", { question: "A?" });
    const client = new ScriptedClient([reply(null, [first, toolCall("ask_question", { question: "B?" })])]);
    const g = new LlmGuesser(client, "m");
    expect((await g.next("Start")).text).toBe("A?");
    const assistant = g.messages.at(-1) as { tool_calls?: unknown[] };
    expect(assistant.tool_calls).toHaveLength(1);
  });

  it("nudges a guesser that chats instead of playing, without using a turn", async () => {
    const nudges: string[] = [];
    const client = new ScriptedClient([reply("Hmm, let me think."), reply(null, [toolCall("make_guess", { guess: "Tiger" })])]);
    const action = await new LlmGuesser(client, "m").next("Start", (e) => nudges.push(e.text));
    expect(action.kind).toBe("guess");
    expect(nudges).toEqual(["Hmm, let me think."]);
  });

  it("forfeits after three nudges", async () => {
    const client = new ScriptedClient([reply("a"), reply("b"), reply("c")]);
    await expect(new LlmGuesser(client, "m").next("Start")).rejects.toBeInstanceOf(ModelError);
  });

  it("tracks cost across calls", async () => {
    const client = new ScriptedClient([reply("chat", undefined, 0.01), reply(null, [toolCall("make_guess", { guess: "X" })], 0.02)]);
    const g = new LlmGuesser(client, "m");
    await g.next("Start");
    expect(g.usage.cost).toBeCloseTo(0.03);
    expect(g.usage.calls).toBe(2);
  });
});
