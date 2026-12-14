import { describe, expect, it } from "vitest";
import { REASONING_EFFORTS, isReasoningEffort } from "../src/engine/chat";
import { LlmGuesser, handoffBrief, openingMessage } from "../src/engine/guesser";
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

  it("drops only the discarded call's reasoning_details entry", async () => {
    const first = toolCall("ask_question", { question: "A?" });
    const second = toolCall("ask_question", { question: "B?" });
    const kept = [{ type: "reasoning.text", text: "Hmm." }, { type: "reasoning", id: "rs_1", encrypted_content: "x" }, { type: "reasoning.encrypted", id: first.id }];
    const message = { role: "assistant" as const, content: null, tool_calls: [first, second], reasoning_details: [...kept, { type: "reasoning.encrypted", id: second.id }] };
    const g = new LlmGuesser(new ScriptedClient([{ ...reply(null, [first]), message }]), "m");
    await g.next("Start");
    expect(g.messages.at(-1)).toEqual({ role: "assistant", content: null, tool_calls: [first], reasoning_details: kept });
  });

  it("keeps reasoning and reasoning_details on the assistant message as returned, through a snapshot", async () => {
    const ask = toolCall("ask_question", { question: "Is it alive?" });
    const details = [{ text: "Hmm.", thought: true }, { functionCall: { name: "ask_question", args: { question: "Is it alive?" } }, thoughtSignature: "sig" }];
    const client = new ScriptedClient([{ ...reply(null, [ask]), message: { role: "assistant", content: null, tool_calls: [ask], reasoning: "Hmm.", reasoning_details: details } }]);
    const g = new LlmGuesser(client, "m");
    expect(await g.next("Start")).toMatchObject({ kind: "question", reasoning: "Hmm." });
    const restored = new LlmGuesser(client, "m").restore(JSON.parse(JSON.stringify(g.snapshot())));
    expect(restored.messages.filter((m) => m.role === "assistant")).toEqual([
      { role: "assistant", content: null, tool_calls: [ask], reasoning: "Hmm.", reasoning_details: details },
    ]);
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

  it("forwards reasoningEffort on every chat call when constructed with effort and omits it otherwise", async () => {
    const withEffort = new ScriptedClient([
      reply("chatting"),
      reply(null, [toolCall("ask_question", { question: "Is it alive?" })]),
      reply(null, [toolCall("make_guess", { guess: "Tiger" })]),
    ]);
    const gWith = new LlmGuesser(withEffort, "m", undefined, "low");
    expect(gWith.effort).toBe("low");
    await gWith.next("Start");
    await gWith.next("Yes.");
    expect(withEffort.requests).toHaveLength(3);
    expect(withEffort.requests.every((r) => r.reasoningEffort === "low")).toBe(true);

    const withoutEffort = new ScriptedClient([reply(null, [toolCall("make_guess", { guess: "Tiger" })])]);
    const gWithout = new LlmGuesser(withoutEffort, "m");
    expect(gWithout.effort).toBeUndefined();
    await gWithout.next("Start");
    expect("reasoningEffort" in withoutEffort.requests[0]!).toBe(false);
  });

  it("exports the five reasoning effort levels and validates them with isReasoningEffort", () => {
    expect(REASONING_EFFORTS).toEqual(["none", "low", "medium", "high", "xhigh"]);
    for (const level of REASONING_EFFORTS) expect(isReasoningEffort(level)).toBe(true);
    for (const bad of ["", "max", "minimal", "LOW", "auto", null, undefined, 0, {}]) {
      expect(isReasoningEffort(bad)).toBe(false);
    }
  });
});

describe("handoffBrief", () => {
  it("is the opening message before any move, and a plain-text recap after", () => {
    expect(handoffBrief("animal", [])).toBe(openingMessage("animal"));
    const q = { type: "question" as const, turn: 1, question: "Is it alive?", answer: "yes" as const, reason: "r", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] };
    const brief = handoffBrief(null, [
      q,
      { type: "nudge", text: "hmm" },
      { ...q, turn: 2, question: "Is it a dog?", answer: "not_sure" },
      { type: "guess", turn: 3, guess: "Cat", correct: false, method: "jev" },
    ]);
    expect(brief).toBe(
      "I'm thinking of something. Start asking. You have 20 turns.\n\nThe game so far:\n1. Q: Is it alive? -> Yes.\n2. Q: Is it a dog? -> Not sure.\n3. Guess: Cat -> No, that's not it.\n\nYour move. (17 turns left.)",
    );
  });
});
