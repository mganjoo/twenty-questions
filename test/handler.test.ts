import { describe, expect, it } from "vitest";
import { handleApi, type CapsApi, type GamesApi } from "../src/relay/handler";
import { Caps, FREE_MODEL } from "../src/relay/caps";
import { GUESSER_SYSTEM, GUESSER_TOOLS } from "../src/engine/guesser";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage } from "../src/engine/types";

const games: GamesApi = {
  start: async () => {},
  events: async () => new Response(null, { status: 404 }),
};

const jev: JevClient = {
  async decide(_state, questions) {
    const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul" as const, noul: 0.05 }]));
    return { answers, usage: emptyUsage() };
  },
};

function setup(caps: CapsApi = new Caps()) {
  const upstream: Array<{ url: string; body: any; auth: string | null }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    upstream.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify({ choices: [], usage: { cost: 0.002 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    handleApi(
      new Request(`https://x${path}`, body === undefined ? { method: "GET" } : { method: "POST", body: JSON.stringify(body), headers }),
      "1.2.3.4",
      { caps, games, jev, openrouterKey: "server-key", fetch: fetchFn },
    );
  return { call, upstream };
}

const guesserBody = { model: "anthropic/claude-opus-5.5", messages: [{ role: "system", content: GUESSER_SYSTEM }, { role: "user", content: "go" }], tools: GUESSER_TOOLS };

describe("handleApi", () => {
  it("relays a free game on the server key, forcing the free model", async () => {
    const { call, upstream } = setup();
    const { token } = await (await call("/api/free/start", {})).json();
    const res = await call("/api/free/chat/completions", guesserBody, { "x-game-token": token });
    expect(res.status).toBe(200);
    expect(upstream[0]).toMatchObject({ auth: "Bearer server-key", body: { model: FREE_MODEL } });
  });

  it("refuses chat without a valid game token, before reaching OpenRouter", async () => {
    const { call, upstream } = setup();
    expect((await call("/api/free/chat/completions", guesserBody, { "x-game-token": "made-up" })).status).toBe(429);
    expect(upstream).toHaveLength(0);
  });

  it("counts upstream cost against the daily budget", async () => {
    const caps = new Caps({ dailyBudget: 0.003, gamesPerVisitor: 5, callsPerGame: 45, judgeCallsPerVisitor: 10 });
    const { call } = setup(caps);
    const { token } = await (await call("/api/free/start", {})).json();
    await call("/api/free/chat/completions", guesserBody, { "x-game-token": token });
    await call("/api/free/chat/completions", guesserBody, { "x-game-token": token });
    expect(await (await call("/api/free/status")).json()).toEqual({ available: false, gamesLeft: 0 });
  });

  it("flags open-ended questions through Jev", async () => {
    const { call } = setup();
    expect(await (await call("/api/validate", { question: "Which century?" })).json()).toMatchObject({ invalid: true });
  });

  it("rejects malformed bodies and unknown routes", async () => {
    const { call } = setup();
    const bad = await handleApi(new Request("https://x/api/validate", { method: "POST", body: "{nope" }), "v", { caps: new Caps(), games, jev, openrouterKey: "k" });
    expect(bad.status).toBe(400);
    expect((await call("/api/whatever", {})).status).toBe(404);
  });
});

describe("Caps snapshot", () => {
  it("survives a round trip, as the Durable Object stores it", () => {
    const now = () => Date.UTC(2026, 10, 27);
    const a = new Caps(undefined, now, () => "tok");
    a.startGame("ip");
    a.addCost(0.4);
    const b = new Caps(undefined, now).restore(JSON.parse(JSON.stringify(a.snapshot())));
    expect(b.status("ip")).toEqual({ available: true, gamesLeft: 4 });
    expect(b.useCall("tok")).toBe(true);
    b.addCost(0.7);
    expect(b.status("other").available).toBe(false);
  });
});
