import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import type { ChatClient, ChatRequest, ChatResponse } from "../src/engine/chat";
import { emptyUsage } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import type { StreamEvent } from "../src/server/events";
import { type GameConfig, GameRun } from "../src/server/runner";
import { MemoryStore, ScriptedClient, reply, toolCall } from "./helpers";

const jev: JevClient = {
  async decide(_s, questions) {
    const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.01 }]));
    return { answers, usage: { ...emptyUsage(), calls: 1, cost: 0.0001 } };
  },
};

const config: GameConfig = {
  id: "g1",
  title: "Eiffel Tower",
  revid: 1,
  category: "place",
  redirects: ["Tour Eiffel"],
  article: "# Eiffel Tower\n\nA wrought-iron tower in Paris.\n",
  revealCategory: true,
  guesser: "google/gemini-4-hydrogen",
  answerer: "google/gemini-3.8-flash",
  payer: { kind: "free", visitor: "ip" },
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);
const yes = () => reply("Yes\nIt's in Paris [L3].");

async function readSse(res: Response): Promise<Array<{ id: number; event: StreamEvent }>> {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((b) => b.startsWith("id: "))
    .map((b) => {
      const [idLine, dataLine] = b.split("\n");
      return { id: Number(idLine!.slice(4)), event: JSON.parse(dataLine!.slice(6)) };
    });
}

async function newGame(store = new MemoryStore()) {
  const run = new GameRun(store);
  await run.init(config);
  return { run, store };
}

describe("GameRun", () => {
  it("plays a game to a result and streams every step", async () => {
    const { run } = await newGame();
    const chat = new ScriptedClient([ask("Is it in Europe?"), yes(), guess("the Eiffel Tower")]);
    await run.run(() => ({ chat, jev, callsPerSide: 45 }));

    const result = await run.result();
    expect(result).toMatchObject({ id: "g1", outcome: "won", turnsUsed: 2, guesser: config.guesser, answerer: config.answerer });
    expect(chat.requests.map((r) => r.model)).toEqual([config.guesser, config.answerer, config.guesser]);

    const events = (await readSse((await run.stream(-1))!)).map((m) => m.event);
    expect(events.map((e) => (e.type === "thinking" ? `thinking:${e.side}:${e.turn}` : e.type))).toEqual([
      "start",
      "thinking:guesser:1",
      "thinking:answerer:1",
      "question",
      "thinking:guesser:2",
      "thinking:judge:2",
      "guess",
      "result",
    ]);
    expect(events[3]).toMatchObject({ type: "question", turn: 1, question: "Is it in Europe?", answer: "yes", reason: "It's in Paris [L3]." });
    // Viewers show the question and the guess while they're being answered.
    expect(events[1]).not.toHaveProperty("text");
    expect(events[2]).toMatchObject({ side: "answerer", text: "Is it in Europe?" });
    expect(events[5]).toMatchObject({ side: "judge", text: "the Eiffel Tower" });
  });

  it("charges every call to the daily budget and ends with error when it runs out", async () => {
    const { run } = await newGame();
    const caps = new Caps({ dailyBudget: 0.0025, gamesPerVisitor: 5, callsPerGame: 45, judgeCallsPerVisitor: 10, reportsPerVisitor: 10 });
    const chat = new ScriptedClient([ask("Q1?"), yes(), ask("Q2?"), yes(), ask("Q3?")]);
    await run.run(() => ({ chat, jev, budget: caps, callsPerSide: 45 }));

    expect(await run.result()).toMatchObject({ outcome: "error", reason: "free games are out of budget for today", turnsUsed: 2 });
    expect(chat.requests).toHaveLength(3);
    expect(caps.status("anyone").available).toBe(false);
  });

  it("caps model calls per side", async () => {
    const { run } = await newGame();
    const chat = new ScriptedClient([ask("Q1?"), yes(), ask("Q2?"), yes()]);
    await run.run(() => ({ chat, jev, callsPerSide: 1 }));
    expect(await run.result()).toMatchObject({ outcome: "error", reason: "guesser went over 1 calls" });
  });

  it("gives a late viewer the events so far, then the live ones, and resumes after Last-Event-ID", async () => {
    const { run } = await newGame();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const script = [ask("Q1?"), yes(), guess("Tour Eiffel")];
    let n = 0;
    const chat: ChatClient = {
      async chat(_req: ChatRequest): Promise<ChatResponse> {
        if (n++ === 2) await gate;
        return script.shift()!;
      },
    };
    const playing = run.run(() => ({ chat, jev, callsPerSide: 45 }));
    while (n < 3) await new Promise((r) => setTimeout(r, 1));

    const late = run.stream(-1);
    const resumed = run.stream(3);
    release();
    await playing;

    const all = await readSse((await late)!);
    expect(all.map((m) => m.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(all.at(-1)!.event).toMatchObject({ type: "result", result: { outcome: "won" } });
    expect((await readSse((await resumed)!)).map((m) => m.id)).toEqual([4, 5, 6, 7]);
  });

  it("replays a finished game from storage after the object restarts", async () => {
    const { run, store } = await newGame();
    await run.run(() => ({ chat: new ScriptedClient([guess("Eiffel Tower")]), jev, callsPerSide: 45 }));
    const fresh = new GameRun(store);
    const events = await readSse((await fresh.stream(-1))!);
    expect(events.at(-1)!.event).toMatchObject({ type: "result", result: { outcome: "won", turnsUsed: 1 } });
    await fresh.run(() => {
      throw new Error("should not replay");
    });
  });

  it("ends a game that was cut off midway with an error result", async () => {
    const { store } = await newGame();
    await store.put("status", "running");
    const run = new GameRun(store);
    await run.run(() => ({ chat: new ScriptedClient([]), jev, callsPerSide: 45 }));
    expect(await run.result()).toMatchObject({ outcome: "error", reason: "interrupted" });
  });

  it("ends a game as an error when depsFor throws (e.g. missing provider key) and redacts long reasons", async () => {
    const { run, store } = await newGame();
    await run.run(() => {
      throw new Error('model "openai/gpt-5.6-sol" is routed to "openai", but no "openai" client is configured');
    });
    expect(await store.get("status")).toBe("done");
    expect(await run.result()).toMatchObject({
      outcome: "error",
      reason: 'model "openai/gpt-5.6-sol" is routed to "openai", but no "openai" client is conf',
    });
  });

  it("redacts upstream error bodies on free games too and releases concurrency slot", async () => {
    const { run, store } = await newGame();
    const released: string[] = [];
    const failing = {
      chat: async () => {
        throw new Error("502: upstream org_secret_12345 failed\nstack trace");
      },
    };
    await run.run(() => ({
      chat: failing,
      jev,
      callsPerSide: 45,
      budget: {
        budgetLeft: () => true,
        addCost: () => {},
        releaseGame: (id) => void released.push(id),
      },
    }));
    expect(await store.get("status")).toBe("done");
    const res = await run.result();
    expect(res?.outcome).toBe("error");
    expect(res?.reason).toBe("unexpected");
    expect(res?.reason).not.toContain("org_secret_12345");
    expect(released).toEqual(["g1"]);
  });

  it("has no stream for an unknown game", async () => {
    expect(await new GameRun(new MemoryStore()).stream(-1)).toBeNull();
  });
});
