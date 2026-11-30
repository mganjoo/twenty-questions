import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import { NOTE_SYSTEM, cleanNote, noteRequest, stripCites, writeNote } from "../src/engine/notes";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/openrouter";
import { emptyUsage } from "../src/engine/types";
import { gameRow } from "../src/server/archive";
import type { StreamEvent } from "../src/server/events";
import { type GameConfig, GameRun } from "../src/server/runner";
import { MemoryStore, reply, toolCall } from "./helpers";

const jev: JevClient = {
  async decide(_s, questions) {
    const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.01 }]));
    return { answers, usage: { ...emptyUsage(), calls: 1 } };
  },
};

const config: GameConfig = {
  id: "g1",
  title: "Eiffel Tower",
  revid: 1,
  category: "place",
  redirects: [],
  article: "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n",
  revealCategory: true,
  guesser: "google/gemini-4-hydrogen",
  answerer: "google/gemini-3.8-flash",
  payer: { kind: "free", visitor: "ip" },
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);

// Players follow a script; the note model answers through `note`.
class Routed implements ChatClient {
  readonly notes: ChatRequest[] = [];
  constructor(
    private readonly script: ChatResponse[],
    private readonly note: (req: ChatRequest, n: number) => Promise<ChatResponse>,
  ) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    // By prompt, not model id: the note model can be the same model as a player.
    if (req.messages[0]?.content === NOTE_SYSTEM) {
      this.notes.push(structuredClone(req));
      return this.note(req, this.notes.length);
    }
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    return next;
  }
}

const noteReply = (text: string) => Promise.resolve(reply(text, undefined, 0.0002));
const userText = (req: ChatRequest) => req.messages.find((m) => m.role === "user")!.content as string;

async function play(chat: ChatClient, extra: { noteTimeoutMs?: number } = {}) {
  const run = new GameRun(new MemoryStore());
  await run.init(config);
  await run.run(() => ({ chat, jev, callsPerSide: 45, notes: true, ...extra }));
  const text = await (await run.stream(-1))!.text();
  const events = text
    .split("\n\n")
    .filter((b) => b.startsWith("id: "))
    .map((b) => JSON.parse(b.split("\n")[1]!.slice(6)) as StreamEvent);
  return { result: (await run.result())!, events };
}

const game = () => [ask("Is it in Europe?"), reply("Yes\nIt's in Paris, France [L3]."), ask("Is it made of stone?"), reply("No\nIt's wrought iron [L3-L4]."), guess("Eiffel Tower")];

describe("article notes", () => {
  it("streams a note after each answer, stores it on the turn and counts its usage", async () => {
    const chat = new Routed(game(), (_r, n) => noteReply(n === 1 ? "In Paris, on the Champ de Mars." : "Wrought iron, finished in 1889."));
    const { result, events } = await play(chat);

    expect(result.outcome).toBe("won");
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "note")).toHaveLength(2);
    expect(types.indexOf("note")).toBeGreaterThan(types.indexOf("question"));
    expect(types.at(-1)).toBe("result");
    expect(events.find((e) => e.type === "note")).toEqual({ type: "note", turn: 1, text: "In Paris, on the Champ de Mars." });
    expect(result.events.filter((e) => e.type === "question").map((e) => e.note)).toEqual(["In Paris, on the Champ de Mars.", "Wrought iron, finished in 1889."]);
    // Guesses get no note call.
    expect(chat.notes).toHaveLength(2);
    expect(result.usage.notes).toMatchObject({ calls: 2, cost: 0.0004 });
    expect(gameRow(config, result, "v").cost_usd).toBeCloseTo(result.usage.guesser.cost + result.usage.answerer.cost + 0.0004);
  });

  it("sends the earlier notes and strips cites", async () => {
    const chat = new Routed(game(), (_r, n) => noteReply(n === 1 ? "On the Champ de Mars." : ""));
    await play(chat);
    expect(userText(chat.notes[0]!)).toContain("Explanation: It's in Paris, France.");
    expect(userText(chat.notes[0]!)).toContain("Earlier notes:\n(none)");
    expect(userText(chat.notes[1]!)).toContain("Explanation: It's wrought iron.");
    expect(userText(chat.notes[1]!)).toContain("Earlier notes:\n- On the Champ de Mars.");
    expect(userText(chat.notes[1]!)).not.toContain("[L");
  });

  it("gives no note for empty or over-long output", async () => {
    const chat = new Routed(game(), (_r, n) => noteReply(n === 1 ? "   " : "x".repeat(101)));
    const { result, events } = await play(chat);
    expect(events.some((e) => e.type === "note")).toBe(false);
    expect(result.events.some((e) => e.type === "question" && e.note)).toBe(false);
    expect(result.usage.notes?.calls).toBe(2);
  });

  it("gives no note when the model fails or times out, and the game goes on", async () => {
    const failing = new Routed(game(), () => Promise.reject(new Error("502")));
    const a = await play(failing);
    expect(a.result.outcome).toBe("won");
    expect(a.events.some((e) => e.type === "note")).toBe(false);

    const hanging = new Routed(game(), () => new Promise(() => {}));
    const b = await play(hanging, { noteTimeoutMs: 20 });
    expect(b.result.outcome).toBe("won");
    expect(b.events.some((e) => e.type === "note")).toBe(false);
  });

  it("skips invalid questions and is off unless asked for", async () => {
    const chat = new Routed([ask("Is it?"), reply("Invalid question\nNot yes/no."), guess("Eiffel Tower")], () => noteReply("x"));
    await play(chat);
    expect(chat.notes).toHaveLength(0);

    const off = new Routed(game(), () => noteReply("x"));
    const run = new GameRun(new MemoryStore());
    await run.init(config);
    await run.run(() => ({ chat: off, jev, callsPerSide: 45 }));
    expect(off.notes).toHaveLength(0);
    expect((await run.result())!.usage.notes).toBeUndefined();
  });
});

describe("note helpers", () => {
  it("strips line cites", () => {
    expect(stripCites("Born in Cardiff [L5]. Lives in LA [L12-L14], [L20, L22].")).toBe("Born in Cardiff. Lives in LA,.");
  });
  it("cleans the reply", () => {
    expect(cleanNote(' "Welsh, born in Cardiff." ')).toBe("Welsh, born in Cardiff.");
    expect(cleanNote("None")).toBeNull();
    expect(cleanNote(null)).toBeNull();
    expect(cleanNote("x".repeat(100))).toHaveLength(100);
  });
  it("asks with the answer's text", () => {
    expect(noteRequest({ question: "Is he American?", answer: "no", reason: "Welsh [L2].", prior: [] })).toContain("Answer: No");
  });
  it("makes no call when there's no reason to draw on", async () => {
    let called = false;
    const chat: ChatClient = {
      async chat() {
        called = true;
        return reply("x");
      },
    };
    expect(await writeNote(chat, { question: "Q?", answer: "yes", reason: " [L3] ", prior: [] })).toEqual({ text: null });
    expect(called).toBe(false);
  });
});
