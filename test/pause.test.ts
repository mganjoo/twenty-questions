import { describe, expect, it, vi } from "vitest";
import { TypeSafeJev } from "../src/engine/jev";
import { OpenRouterClient } from "../src/engine/openrouter";
import type { StreamEvent } from "../src/server/events";
import { type GameConfig, GameRun, PAUSE_MS, type RunDeps } from "../src/server/runner";
import { FakeUpstream } from "./fake-upstream";
import { MemoryStore } from "./helpers";

const config: GameConfig = {
  id: "g1",
  title: "Paris",
  revid: 1,
  category: "place",
  redirects: [],
  article: "Paris is the capital of France.\n",
  revealCategory: true,
  guesser: "anthropic/claude-opus-5.5",
  answerer: "openai/gpt-5.6-sol",
  payer: { kind: "user", owner: "owner-hash" },
};

// A fake OpenRouter that plays 3 questions then guesses "Paris"; `failAt`
// makes every key fail from that chat call on.
function world(failAt?: { call: number; status: "invalid" | "out_of_credit" }) {
  const fake = new FakeUpstream();
  let calls = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/chat/") && failAt && ++calls === failAt.call) fake.setStatus(failAt.status);
    return fake.fetch(input, init);
  }) as typeof globalThis.fetch;
  const key = (n = 1) => {
    const k = `sk-or-v1-fake-${n}-${crypto.randomUUID()}`;
    fake.keys.set(k, { status: "ok", limit: 2, expiresAt: null, userId: "u" });
    return k;
  };
  const deps = (k: string): RunDeps => ({
    chat: new OpenRouterClient({ apiKey: k, baseUrl: "http://fake/openrouter", fetch, retries: 0 }),
    jev: new TypeSafeJev("jev", fetch, "http://fake/jev"),
    callsPerSide: 45,
  });
  return { fake, key, deps };
}

async function newGame(c: GameConfig = config) {
  const store = new MemoryStore();
  const run = new GameRun(store);
  await run.init(c);
  return { run, store };
}

async function events(run: GameRun): Promise<StreamEvent[]> {
  const text = await (await run.stream(-1))!.text();
  return text
    .split("\n\n")
    .filter((b) => b.startsWith("id: "))
    .map((b) => JSON.parse(b.split("\n")[1]!.slice(6)));
}

// Reads a live stream until a paused event, since a paused game's stream stays open.
async function eventsUntilPaused(run: GameRun, pauses = 1): Promise<StreamEvent[]> {
  const reader = (await run.stream(-1))!.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  for (;;) {
    const { value } = await reader.read();
    text += dec.decode(value);
    if (text.split('"type":"paused"').length > pauses) break;
  }
  await reader.cancel();
  return text
    .split("\n\n")
    .filter((b) => b.startsWith("id: "))
    .map((b) => JSON.parse(b.split("\n")[1]!.slice(6)));
}

const moves = (es: StreamEvent[]) =>
  es.flatMap((e) => (e.type === "question" ? [`Q${e.turn}:${e.question}`] : e.type === "guess" ? [`G${e.turn}:${e.guess}`] : e.type === "paused" ? [`paused:${e.reason}@${e.turn}`] : e.type === "resumed" ? ["resumed"] : []));

describe("a game on the player's key", () => {
  it("pauses when the key runs out of credit, then carries on from the same turn", async () => {
    // Calls: g1 a1 g2 a2 ... the 4th is the answerer on turn 2.
    const w = world({ call: 4, status: "out_of_credit" });
    const key = w.key();
    const { run, store } = await newGame();
    const t0 = Date.now();
    const again = await run.run(() => w.deps(key), () => t0);
    expect(again).toBe(t0 + PAUSE_MS);
    expect(await store.get("status")).toBe("paused");
    expect(await run.result()).toBeUndefined();
    expect(moves(await eventsUntilPaused(run))).toEqual(["Q1:Is it question 1?", "paused:key_out_of_credit@2"]);

    // The player tops up; the same key works again.
    w.fake.setStatus("ok");
    expect(await run.resume("owner-hash")).toBe("ok");
    expect(await run.run(() => w.deps(key))).toBeUndefined();
    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(result.events.filter((e) => e.type !== "nudge").map((e) => (e.type === "question" ? e.question : e.type === "guess" ? e.guess : ""))).toEqual([
      "Is it question 1?",
      "Is it question 2?",
      "Is it question 3?",
      "Paris",
    ]);
    expect(moves(await events(run))).toEqual([
      "Q1:Is it question 1?",
      "paused:key_out_of_credit@2",
      "resumed",
      "Q2:Is it question 2?",
      "Q3:Is it question 3?",
      "G4:Paris",
    ]);
    // The guesser asked question 2 once: the resume picked up at the answerer.
    expect(result.usage.guesser.calls).toBe(4);
  });

  it("pauses on a revoked key and resumes with a new one from a reconnect", async () => {
    const w = world({ call: 3, status: "invalid" });
    const first = w.key(1);
    const { run, store } = await newGame();
    await run.run(() => w.deps(first));
    expect(await store.get("status")).toBe("paused");
    expect(moves(await eventsUntilPaused(run)).at(-1)).toBe("paused:key_invalid@2");

    const second = w.key(2);
    expect(await run.resume("owner-hash")).toBe("ok");
    await run.run(() => w.deps(second));
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(w.fake.chatKeys.filter((k) => k === second).length).toBe(5);
  });

  it("pauses again if the key still fails on resume", async () => {
    const w = world({ call: 2, status: "out_of_credit" });
    const key = w.key();
    const { run, store } = await newGame();
    await run.run(() => w.deps(key));
    expect(await run.resume("owner-hash")).toBe("ok");
    await run.run(() => w.deps(key));
    expect(await store.get("status")).toBe("paused");
    expect(moves(await eventsUntilPaused(run, 2))).toEqual(["paused:key_out_of_credit@1", "resumed", "paused:key_out_of_credit@1"]);
  });

  it("doesn't restart the hour when a resume gets nowhere", async () => {
    const w = world({ call: 2, status: "out_of_credit" });
    const key = w.key();
    const { run } = await newGame();
    const t0 = Date.now();
    await run.run(() => w.deps(key), () => t0);
    await run.resume("owner-hash", () => t0 + 1000);
    expect(await run.run(() => w.deps(key), () => t0 + 1000)).toBe(t0 + PAUSE_MS);
  });

  it("keeps upstream error text out of the result", async () => {
    const fake = new FakeUpstream();
    const fetch = (async () =>
      Response.json({ error: { message: "account user_42 email a@b.c" } }, { status: 400 })) as unknown as typeof globalThis.fetch;
    const { run } = await newGame();
    await run.run(() => ({
      chat: new OpenRouterClient({ apiKey: "k", baseUrl: "http://fake/openrouter", fetch, retries: 0 }),
      jev: new TypeSafeJev("jev", fake.fetch, "http://fake/jev"),
      callsPerSide: 45,
    }));
    const result = (await run.result())!;
    expect(result).toMatchObject({ outcome: "forfeit", reason: "400" });
    expect(JSON.stringify(result)).not.toContain("user_42");
  });

  it("ends as an error once paused for over an hour", async () => {
    const w = world({ call: 2, status: "invalid" });
    const key = w.key();
    const { run } = await newGame();
    const t0 = Date.now();
    await run.run(() => w.deps(key), () => t0);
    // The alarm fires an hour on.
    expect(await run.run(() => null, () => t0 + PAUSE_MS - 1)).toBe(t0 + PAUSE_MS);
    expect(await run.result()).toBeUndefined();
    expect(await run.run(() => null, () => t0 + PAUSE_MS)).toBeUndefined();
    expect(await run.result()).toMatchObject({ outcome: "error", reason: "paused too long" });
    expect(await run.resume("owner-hash")).toBe("not_paused");
  });

  it("won't resume after the hour, even before the alarm has fired", async () => {
    const w = world({ call: 2, status: "invalid" });
    const { run } = await newGame();
    const t0 = Date.now();
    await run.run(() => w.deps(w.key()), () => t0);
    expect(await run.resume("owner-hash", () => t0 + PAUSE_MS + 1)).toBe("expired");
    expect(await run.result()).toMatchObject({ outcome: "error", reason: "paused too long" });
  });

  it("only resumes for the player who started it", async () => {
    const w = world({ call: 2, status: "invalid" });
    const { run } = await newGame();
    await run.run(() => w.deps(w.key()));
    expect(await run.resume("someone-else")).toBe("forbidden");
    expect(await run.resume("owner-hash")).toBe("ok");
  });

  it("goes back to paused if the key is gone by the time it resumes", async () => {
    const w = world({ call: 2, status: "invalid" });
    const { run, store } = await newGame();
    await run.run(() => w.deps(w.key()));
    expect(await run.resume("owner-hash")).toBe("ok");
    expect(await run.run(() => null)).toBeGreaterThan(Date.now());
    expect(await store.get("status")).toBe("paused");
  });

  it("never stores the key, or puts it in an event or the result", async () => {
    const w = world({ call: 4, status: "out_of_credit" });
    const key = w.key();
    const { run, store } = await newGame();
    await run.run(() => w.deps(key));
    expect(JSON.stringify([...store.data])).not.toContain(key);
    w.fake.setStatus("ok");
    await run.resume("owner-hash");
    await run.run(() => w.deps(key));
    expect(JSON.stringify([...store.data])).not.toContain(key);
    expect(JSON.stringify(await events(run))).not.toContain(key);
    expect(JSON.stringify(await run.result())).not.toContain(key);
    expect(JSON.stringify([...store.data])).not.toContain("sk-or");
  });
});

describe("a free game", () => {
  it("ends as an error when the site's key fails, rather than pausing", async () => {
    const w = world({ call: 2, status: "invalid" });
    const key = w.key();
    const { run, store } = await newGame({ ...config, payer: { kind: "free", visitor: "ip" } });
    expect(await run.run(() => w.deps(key))).toBeUndefined();
    expect(await store.get("status")).toBe("done");
    expect(await run.result()).toMatchObject({ outcome: "error" });
  });
});

// A live game's client whose sleeps take no time but move its clock on.
function liveClient(apiKey: string, fetch: typeof globalThis.fetch) {
  let t = 0;
  return new OpenRouterClient({ apiKey, baseUrl: "http://fake/openrouter", fetch, patienceMs: 120_000, now: () => t, random: () => 0.5, sleep: async (ms) => void (t += ms) });
}

// A fake OpenRouter that answers 503 to chat call `downAt` and every one after,
// until `up()`. The client is a live game's, with sleeps that take no time.
function outage(downAt: number) {
  const fake = new FakeUpstream();
  let calls = 0;
  let isDown = false;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/chat/")) {
      if (++calls === downAt) isDown = true;
      if (isDown) return new Response(`overloaded, key ${key}`, { status: 503 });
    }
    return fake.fetch(input, init);
  }) as typeof globalThis.fetch;
  const key = `sk-or-v1-fake-${crypto.randomUUID()}`;
  fake.keys.set(key, { status: "ok", limit: 2, expiresAt: null, userId: "u" });
  const deps = (): RunDeps => ({
    chat: liveClient(key, fetch),
    jev: new TypeSafeJev("jev", fetch, "http://fake/jev"),
    callsPerSide: 45,
  });
  return { key, deps, up: () => void (isDown = false) };
}

describe("a model that stays unavailable", () => {
  it("tells viewers it's retrying, pauses instead of ending, and Retry carries on from the same turn", async () => {
    // Calls: g1 a1 g2 a2 ... the 4th is the answerer on turn 2.
    const o = outage(4);
    const { run, store } = await newGame();
    const t0 = Date.now();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await run.run(o.deps, () => t0)).toBe(t0 + PAUSE_MS);
      expect(await store.get("status")).toBe("paused");
      const es = await eventsUntilPaused(run);
      expect(moves(es)).toEqual(["Q1:Is it question 1?", "paused:model_unavailable@2"]);
      const retrying = es.filter((e) => e.type === "retrying");
      expect(retrying.length).toBeGreaterThan(4);
      expect(retrying[0]).toEqual({ type: "retrying", side: "answerer", turn: 2, attempt: 1, seconds: 2 });

      // The full error goes to the log, without the key.
      const logged = JSON.stringify(errors.mock.calls);
      expect(logged).toContain("model call gave up");
      expect(logged).toContain('"model":"openai/gpt-5.6-sol"');
      expect(logged).toContain('"status":"503"');
      expect(logged).toContain("overloaded");
      expect(logged).toContain("game paused");
      expect(logged).not.toContain(o.key);
    } finally {
      errors.mockRestore();
    }

    o.up();
    expect(await run.resume("owner-hash")).toBe("ok");
    await run.run(o.deps);
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(moves(await events(run))).toEqual(["Q1:Is it question 1?", "paused:model_unavailable@2", "resumed", "Q2:Is it question 2?", "Q3:Is it question 3?", "G4:Paris"]);
  });

  it("goes back to plain thinking once a retried call gets through", async () => {
    const fake = new FakeUpstream();
    let calls = 0;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/chat/") && ++calls === 1 ? new Response("busy", { status: 503 }) : fake.fetch(input, init)) as typeof globalThis.fetch;
    const key = "sk-or-v1-fake-x";
    fake.keys.set(key, { status: "ok", limit: 2, expiresAt: null, userId: "u" });
    const { run } = await newGame();
    await run.run(() => ({
      chat: liveClient(key, fetch),
      jev: new TypeSafeJev("jev", fetch, "http://fake/jev"),
      callsPerSide: 45,
    }));
    const es = await events(run);
    const types = es.slice(0, 4).map((e) => (e.type === "thinking" || e.type === "retrying" ? `${e.type}:${e.side}` : e.type));
    expect(types).toEqual(["start", "thinking:guesser", "retrying:guesser", "thinking:guesser"]);
    expect(await run.result()).toMatchObject({ outcome: "won" });
  });

  it("pauses a free game too, and anyone with the game can resume it", async () => {
    const o = outage(2);
    const { run, store } = await newGame({ ...config, payer: { kind: "free", visitor: "ip" } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await run.run(o.deps);
    errors.mockRestore();
    expect(await store.get("status")).toBe("paused");
    expect(moves(await eventsUntilPaused(run)).at(-1)).toBe("paused:model_unavailable@1");
    o.up();
    expect(await run.resume(undefined)).toBe("ok");
    await run.run(o.deps);
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 4 });
  });

  it("still needs the owner to resume a player's game", async () => {
    const o = outage(2);
    const { run } = await newGame();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await run.run(o.deps);
    errors.mockRestore();
    expect(await run.resume(undefined)).toBe("forbidden");
    expect(await run.resume("someone-else")).toBe("forbidden");
  });

  it("logs the full reason when a game ends badly, while the public one stays short", async () => {
    const fake = new FakeUpstream();
    const fetch = (async () => Response.json({ error: { message: "account user_42 email a@b.c" } }, { status: 400 })) as unknown as typeof globalThis.fetch;
    const { run } = await newGame();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await run.run(() => ({
      chat: liveClient("k", fetch),
      jev: new TypeSafeJev("jev", fake.fetch, "http://fake/jev"),
      callsPerSide: 45,
    }));
    const logged = JSON.stringify(errors.mock.calls);
    errors.mockRestore();
    expect(logged).toContain("game ended");
    expect(logged).toContain("user_42");
    expect((await run.result())!.reason).toBe("400");
  });
});

// A fake OpenRouter whose chat call `hangAt` never answers, so only the game's
// own timeout can end it. Later calls answer at once.
function hang(hangAt: number) {
  const fake = new FakeUpstream();
  let calls = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/chat/") && ++calls === hangAt) {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    return fake.fetch(input, init);
  }) as typeof globalThis.fetch;
  const key = `sk-or-v1-fake-${crypto.randomUUID()}`;
  fake.keys.set(key, { status: "ok", limit: 2, expiresAt: null, userId: "u" });
  const deps = (): RunDeps => ({
    chat: liveClient(key, fetch),
    jev: new TypeSafeJev("jev", fetch, "http://fake/jev"),
    callsPerSide: 45,
    timeoutMs: 50,
  });
  return { deps, calls: () => calls };
}

describe("a game that runs out of time", () => {
  it("pauses as a model outage instead of ending, and Retry carries on with a new clock", async () => {
    // Calls: g1 a1 g2 a2 ... the 4th is the answerer on turn 2.
    const h = hang(4);
    const { run, store } = await newGame();
    const t0 = Date.now();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await run.run(h.deps, () => t0)).toBe(t0 + PAUSE_MS);
      expect(JSON.stringify(errors.mock.calls)).toContain("game paused");
    } finally {
      errors.mockRestore();
    }
    expect(await store.get("status")).toBe("paused");
    expect(await run.result()).toBeUndefined();
    expect(moves(await eventsUntilPaused(run))).toEqual(["Q1:Is it question 1?", "paused:model_unavailable@2"]);

    expect(await run.resume("owner-hash")).toBe("ok");
    // Takes longer than the first run's 50 ms clock, which a reused signal would trip.
    await new Promise((r) => setTimeout(r, 60));
    await run.run(h.deps);
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 4 });
    expect(moves(await events(run))).toEqual(["Q1:Is it question 1?", "paused:model_unavailable@2", "resumed", "Q2:Is it question 2?", "Q3:Is it question 3?", "G4:Paris"]);
  });

  it("pauses a free game too, and anyone can resume it", async () => {
    const h = hang(2);
    const { run, store } = await newGame({ ...config, payer: { kind: "free", visitor: "ip" } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await run.run(h.deps);
    errors.mockRestore();
    expect(await store.get("status")).toBe("paused");
    expect(moves(await eventsUntilPaused(run)).at(-1)).toBe("paused:model_unavailable@1");
    expect(await run.resume(undefined)).toBe("ok");
    await run.run(h.deps);
    expect(await run.result()).toMatchObject({ outcome: "won", turnsUsed: 4 });
  });
});
