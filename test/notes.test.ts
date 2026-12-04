import { describe, expect, it } from "vitest";
import type { JevClient } from "../src/engine/jev";
import { stripCites } from "../src/engine/notes";
import type { ChatClient, ChatResponse } from "../src/engine/openrouter";
import { type GameResult, emptyUsage } from "../src/engine/types";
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
  answerer: "google/gemini-4-hydrogen",
  payer: { kind: "free", visitor: "ip" },
};

const ask = (q: string) => reply(null, [toolCall("ask_question", { question: q })]);
const guess = (g: string) => reply(null, [toolCall("make_guess", { guess: g })]);

describe("stripCites", () => {
  it("strips single, range, and comma-separated line cites", () => {
    expect(stripCites("Born in Cardiff [L5]. Lives in LA [L12-L14], [L20, L22].")).toBe("Born in Cardiff. Lives in LA,.");
    expect(stripCites("  It's wrought iron [L3-L4].  ")).toBe("It's wrought iron.");
  });

  it("returns empty string for cite-only or blank reasons", () => {
    expect(stripCites(" [L3] ")).toBe("");
    expect(stripCites("   ")).toBe("");
    expect(stripCites("")).toBe("");
  });
});

describe("AI site games without note summarizer", () => {
  it("makes zero note-model calls, emits no note events, and preserves answerer reasoning", async () => {
    const script: ChatResponse[] = [
      ask("Is it in Europe?"),
      reply("Yes\nIt's in Paris, France [L3]."),
      ask("Is it made of stone?"),
      reply("No\nIt's wrought iron [L3-L4]."),
      guess("Eiffel Tower"),
    ];
    let calls = 0;
    const chat: ChatClient = {
      async chat() {
        calls++;
        const next = script.shift();
        if (!next) throw new Error("unexpected extra model call");
        return next;
      },
    };

    const run = new GameRun(new MemoryStore());
    await run.init(config);
    await run.run(() => ({ chat, jev, callsPerSide: 45 }));

    const text = await (await run.stream(-1))!.text();
    const events = text
      .split("\n\n")
      .filter((b) => b.startsWith("id: "))
      .map((b) => JSON.parse(b.split("\n")[1]!.slice(6)) as StreamEvent);

    const result = (await run.result())!;
    expect(result.outcome).toBe("won");
    expect(calls).toBe(5);
    expect(events.some((e) => (e as { type: string }).type === "note")).toBe(false);
    expect(result.usage.notes).toBeUndefined();
    expect(result.events.filter((e) => e.type === "question").map((e) => e.reason)).toEqual([
      "It's in Paris, France [L3].",
      "It's wrought iron [L3-L4].",
    ]);
  });

  it("still computes cost_usd cleanly for legacy archived games with usage.notes", () => {
    const legacy = {
      id: "g-legacy",
      target: { id: "Eiffel Tower", title: "Eiffel Tower", category: "place", revid: 1 },
      guesser: config.guesser,
      answerer: config.answerer,
      revealCategory: true,
      outcome: "won",
      turnsUsed: 2,
      events: [],
      usage: {
        guesser: { ...emptyUsage(), calls: 2, cost: 0.002 },
        answerer: { ...emptyUsage(), calls: 1, cost: 0.001 },
        judge: emptyUsage(),
        notes: { ...emptyUsage(), calls: 1, cost: 0.0004 },
      },
      durationMs: 1000,
      startedAt: "2026-12-01T00:00:00.000Z",
    } satisfies GameResult;
    expect(gameRow(config, legacy, "v").cost_usd).toBeCloseTo(0.0034);
  });
});
