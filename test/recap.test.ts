import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/openrouter";
import { RECAP_SYSTEM, cleanRecap } from "../src/engine/recap";
import { MAX_TURNS } from "../src/engine/rules";
import { type GameResult, emptyUsage } from "../src/engine/types";
import { gameRow } from "../src/server/archive";
import type { StreamEvent } from "../src/server/events";
import { type GameConfig, GameRun } from "../src/server/runner";
import { MemoryStore, driveRun, reply, toolCall } from "./helpers";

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
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);
const yes = () => reply("Yes\nIt's in Paris [L3].");
const RECAP = "Europe and a landmark took two questions, then the tower was the obvious punt.";

// The players follow a script; the recap request goes to `recap`.
class Client implements ChatClient {
  readonly recaps: ChatRequest[] = [];
  constructor(
    private readonly script: ChatResponse[],
    private readonly recap: () => Promise<ChatResponse> = () => Promise.resolve(reply(RECAP, undefined, 0.003)),
  ) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.messages[0]?.content === RECAP_SYSTEM) {
      this.recaps.push(structuredClone(req));
      return this.recap();
    }
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    return next;
  }
}

async function play(chat: ChatClient, extra: { recapTimeoutMs?: number; callsPerSide?: number } = {}) {
  const saved: GameResult[] = [];
  const run = new GameRun(new MemoryStore(), { save: async (_c, r) => void saved.push(r) });
  await run.init(config);
  await driveRun(run, () => ({ chat, jev, callsPerSide: 45, recap: true, ...extra }));
  const text = await (await run.stream(-1))!.text();
  const events = text
    .split("\n\n")
    .filter((b) => b.startsWith("id: "))
    .map((b) => JSON.parse(b.split("\n")[1]!.slice(6)) as StreamEvent);
  return { result: (await run.result())!, events, saved };
}

const won = () => [ask("Is it in Europe?"), yes(), guess("Eiffel Tower")];
const lost = () => Array.from({ length: MAX_TURNS }, (_, i) => [ask(`Q${i + 1}?`), yes()]).flat();
const userText = (req: ChatRequest) => req.messages[1]!.content as string;

describe("guesser recap", () => {
  it("follows the result on a win, is stored, archived and counted", async () => {
    const chat = new Client(won());
    const { result, events, saved } = await play(chat);

    expect(events.at(-2)).toMatchObject({ type: "result", recap: "pending", result: { outcome: "won" } });
    expect(events.at(-2)).not.toHaveProperty("result.recap");
    expect(events.at(-1)).toEqual({ type: "recap", text: RECAP });
    expect(result.recap).toBe(RECAP);
    expect(result.usage.recap).toMatchObject({ calls: 1, cost: 0.003 });
    expect(saved).toEqual([result]);
    expect(gameRow(config, result, "v").cost_usd).toBeCloseTo(result.usage.guesser.cost + result.usage.answerer.cost + 0.003);
    expect(chat.recaps[0]!.model).toBe(config.guesser);
    expect(chat.recaps[0]!.reasoningEffort).toBe("low");
    expect(userText(chat.recaps[0]!)).toContain("You got it in 2.");
    expect(userText(chat.recaps[0]!)).not.toContain("The answer was");
  });

  it("tells the guesser the secret on a loss", async () => {
    const chat = new Client(lost());
    const { result } = await play(chat);
    expect(result.outcome).toBe("lost");
    expect(userText(chat.recaps[0]!)).toContain("The answer was Eiffel Tower.");
    expect(userText(chat.recaps[0]!)).toContain("You were told the category: place.");
    expect(userText(chat.recaps[0]!)).toContain("1. You asked: Q1? Answer: Yes");
    expect(result.recap).toBe(RECAP);
  });

  it("makes no call for error or forfeit games", async () => {
    const error = new Client([ask("Q1?")]);
    const a = await play(error);
    expect(a.result.outcome).toBe("error");
    expect(a.events.at(-1)).toMatchObject({ type: "result" });
    expect(a.events.at(-1)).not.toHaveProperty("recap");

    const forfeit = new Client([ask("Q1?"), ...Array.from({ length: 4 }, () => reply("Maybe"))]);
    const b = await play(forfeit);
    expect(b.result.outcome).toBe("forfeit");
    expect(error.recaps.length + forfeit.recaps.length).toBe(0);
  });

  it("leaves no recap when the call fails or times out, and still archives the game", async () => {
    const failing = new Client(won(), () => Promise.reject(new Error("502")));
    const a = await play(failing);
    expect(a.events.at(-1)).toEqual({ type: "recap" });
    expect(a.result.recap).toBeUndefined();
    expect(a.saved).toHaveLength(1);

    const hanging = new Client(won(), () => new Promise(() => {}));
    const b = await play(hanging, { recapTimeoutMs: 20 });
    expect(b.events.at(-1)).toEqual({ type: "recap" });
    expect(b.result).toMatchObject({ outcome: "won" });
    expect(b.result.recap).toBeUndefined();
    expect(b.saved).toHaveLength(1);
  });

  it("drops empty, over-long and refusing replies", () => {
    expect(cleanRecap("  ")).toBeNull();
    expect(cleanRecap("x".repeat(1001))).toBeNull();
    expect(cleanRecap("I'm sorry, I can't help with that.")).toBeNull();
    expect(cleanRecap(` ${RECAP}\n`)).toBe(RECAP);
  });

  it("closes a stream whose recap will never come", async () => {
    const store = new MemoryStore();
    const run = new GameRun(store);
    await run.init(config);
    const chat = new Client(won());
    await driveRun(run, () => ({ chat, jev, callsPerSide: 45 }));
    // As if the object died between the result and the recap.
    const key = [...store.data.keys()].filter((k) => k.startsWith("e:")).sort().at(-1)!;
    store.data.set(key, { ...(store.data.get(key) as object), recap: "pending" });
    const fresh = new GameRun(store);
    expect(await (await fresh.stream(-1))!.text()).toContain('"recap":"pending"');
  });
});
