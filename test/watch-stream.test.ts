import { describe, expect, it } from "vitest";
import { RECONNECT_MAX_MS, RECONNECT_MIN_MS, emptyWatch, watchGame, watchReducer, type WatchDeps } from "../web/src/lib/watch";
import type { GameView, StreamEvent } from "../src/server/events";
import type { GameResult } from "../src/engine/types";

class FakeSource {
  readyState = 1;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(e: StreamEvent) {
    this.onmessage?.({ data: JSON.stringify(e) });
  }
  drop() {
    this.readyState = 2;
    this.onerror?.();
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

function harness(views: Array<GameView | null | { message: string }>) {
  const sources: FakeSource[] = [];
  const timers: Array<{ f: () => void; ms: number; cleared: boolean }> = [];
  const wakes: Array<() => void> = [];
  const got: StreamEvent[] = [];
  let gone = 0;
  let fetches = 0;
  const deps: WatchDeps = {
    open: (url) => {
      const s = new FakeSource(url);
      sources.push(s);
      return s as unknown as EventSource;
    },
    fetchGame: async () => {
      fetches++;
      return views.length > 1 ? views.shift()! : views[0]!;
    },
    setTimeout: (f, ms) => {
      const t = { f, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
    onWake: (f) => {
      wakes.push(f);
      return () => wakes.splice(wakes.indexOf(f), 1);
    },
  };
  const stop = watchGame("g1", (e) => got.push(e), () => gone++, deps);
  const pending = () => timers.filter((t) => !t.cleared);
  const fire = () => {
    const t = pending().at(-1)!;
    t.cleared = true;
    t.f();
  };
  return { sources, timers, pending, fire, wakes, got, stop, gone: () => gone, fetches: () => fetches };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const start: StreamEvent = { type: "start", id: "g1", title: "", category: "place", revealCategory: true, guesser: "human", answerer: "b", mode: "human" };
const q1: StreamEvent = { type: "question", turn: 1, question: "Is it big?", answer: "yes", reason: "", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] };
const finishedResult = { id: "g1", outcome: "lost", turnsUsed: 20, guesser: "human", target: { title: "Paris", category: "place" }, events: [] } as unknown as GameResult;

describe("watchGame when the stream drops", () => {
  it("reopens the stream on a live game instead of ending it", async () => {
    const h = harness([{ status: "live", mode: "human", canPlay: true }]);
    h.sources[0]!.send(start);
    h.sources[0]!.drop();
    await flush();
    expect(h.fetches()).toBe(1);
    expect(h.gone()).toBe(0);
    expect(h.got.some((e) => e.type === "result")).toBe(false);
    expect(h.pending()).toHaveLength(1);
    expect(h.pending()[0]!.ms).toBe(RECONNECT_MIN_MS);
    h.fire();
    expect(h.sources).toHaveLength(2);
    expect(h.sources[1]!.url).toBe("/api/games/g1/events");
  });

  it("backs off while the stream keeps dropping, and resets once it opens", async () => {
    const h = harness([{ status: "live", mode: "human", canPlay: true }]);
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      h.sources.at(-1)!.drop();
      await flush();
      delays.push(h.pending()[0]!.ms);
      h.fire();
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, RECONNECT_MAX_MS, RECONNECT_MAX_MS]);
    h.sources.at(-1)!.onopen?.();
    h.sources.at(-1)!.drop();
    await flush();
    expect(h.pending()[0]!.ms).toBe(RECONNECT_MIN_MS);
  });

  it("reconnects at once when the tab or network wakes", async () => {
    const h = harness([{ status: "live", mode: "human", canPlay: true }]);
    h.sources[0]!.drop();
    await flush();
    expect(h.sources).toHaveLength(1);
    h.wakes[0]!();
    expect(h.sources).toHaveLength(2);
    expect(h.pending()).toHaveLength(0);
    // Waking while connected does nothing.
    h.wakes[0]!();
    expect(h.sources).toHaveLength(2);
  });

  it("keeps retrying when the check itself fails", async () => {
    const h = harness([{ message: "Couldn't load the game. Try again." }]);
    h.sources[0]!.drop();
    await flush();
    expect(h.gone()).toBe(0);
    expect(h.pending()).toHaveLength(1);
  });

  it("hands over the real result when the game finished on the server", async () => {
    const h = harness([{ status: "finished", result: finishedResult }]);
    h.sources[0]!.send(start);
    h.sources[0]!.drop();
    await flush();
    const last = h.got.at(-1);
    expect(last?.type === "result" && last.result.target.title).toBe("Paris");
    expect(h.pending()).toHaveLength(0);
    expect(h.wakes).toHaveLength(0);
    const s = h.got.reduce(watchReducer, emptyWatch());
    expect(s.result?.outcome).toBe("lost");
  });

  it("reports the game gone on a 404", async () => {
    const h = harness([null]);
    h.sources[0]!.drop();
    await flush();
    expect(h.gone()).toBe(1);
    expect(h.pending()).toHaveLength(0);
  });

  it("a replayed stream doesn't duplicate turns", async () => {
    const h = harness([{ status: "live", mode: "human", canPlay: true }]);
    h.sources[0]!.send(start);
    h.sources[0]!.send(q1);
    h.sources[0]!.drop();
    await flush();
    h.fire();
    h.sources[1]!.send(start);
    h.sources[1]!.send(q1);
    const s = h.got.reduce(watchReducer, emptyWatch());
    expect(s.events).toHaveLength(1);
  });

  it("stops cleanly: no reconnect after unmount", async () => {
    const h = harness([{ status: "live", mode: "human", canPlay: true }]);
    h.sources[0]!.drop();
    h.stop();
    await flush();
    expect(h.pending()).toHaveLength(0);
    expect(h.sources).toHaveLength(1);
    expect(h.wakes).toHaveLength(0);
  });

  it("closes the stream after the result without checking the server", async () => {
    const h = harness([{ status: "live" }]);
    h.sources[0]!.send({ type: "result", result: finishedResult });
    expect(h.sources[0]!.closed).toBe(true);
    await flush();
    expect(h.fetches()).toBe(0);
  });
});
