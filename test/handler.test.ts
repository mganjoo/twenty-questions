import { describe, expect, it } from "vitest";
import { handleApi, type CapsApi, type GamesApi, type RelayDeps } from "../src/relay/handler";
import { Caps, type CapsKV, SplitCaps } from "../src/relay/caps";
import { type GameConfig, GameRun } from "../src/server/runner";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage } from "../src/engine/types";
import { MemoryStore } from "./helpers";

const games: GamesApi = {
  start: async () => {},
  resume: async () => "not_paused",
  events: async () => new Response(null, { status: 404 }),
  access: async () => null,
  finished: async () => null,
};

const jev: JevClient = {
  async decide() {
    return { answers: { category: { type: "choice" as const, choice: "place", confidence: 0.9, probabilities: {} } }, usage: emptyUsage() };
  },
};

function setup(caps: CapsApi = new Caps(), extra: Partial<RelayDeps> = {}) {
  return (path: string, body?: unknown) =>
    handleApi(new Request(`https://x${path}`, body === undefined ? { method: "GET" } : { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }), "1.2.3.4", { caps, games, jev, ...extra });
}

describe("handleApi", () => {
  it("reports free games left for AI and human modes across tier rollover", async () => {
    const caps = new Caps();
    const call = setup(caps);
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: true,
      gamesLeft: 20,
      humanAvailable: true,
      humanGamesLeft: 20,
    });

    // Exhausting Hydrogen ($2) rolls AI guesser to Opus ($2) while answerer stays on Haiku ($3).
    caps.addCost(2, "google/gemini-4-hydrogen");
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: true,
      gamesLeft: 20,
      humanAvailable: true,
      humanGamesLeft: 20,
    });

    // Exhausting Haiku ($3) as well leaves no answerer tier -> closes both AI and Me modes even though Opus has $2.
    caps.addCost(3, "anthropic/claude-haiku-5.5");
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: false,
      gamesLeft: 0,
      humanAvailable: false,
      humanGamesLeft: 0,
    });
  });

  it("classifies through Jev", async () => {
    const call = setup();
    expect(await (await call("/api/classify", { title: "Paris", summary: "City" })).json()).toMatchObject({ category: "place" });
  });

  it("no longer serves removed browser-side or OpenRouter OAuth routes", async () => {
    const call = setup();
    for (const path of ["/api/free/start", "/api/free/chat/completions", "/api/validate", "/api/judge", "/api/auth/signout"]) {
      expect((await call(path, {})).status, path).toBe(404);
    }
    expect((await call("/api/auth/start")).status).toBe(405);
    expect((await call("/api/auth/me")).status).toBe(405);
  });

  it("rejects malformed or non-object bodies, cross-origin POSTs, and unknown routes", async () => {
    const call = setup();
    const bad = await handleApi(new Request("https://x/api/classify", { method: "POST", headers: { Origin: "https://x" }, body: "{nope" }), "v", { caps: new Caps(), games, jev });
    expect(bad.status).toBe(400);
    for (const body of [null, [1], "x"]) {
      expect((await call("/api/games", body)).status).toBe(400);
    }
    expect((await call("/api/whatever", {})).status).toBe(404);

    // CSRF: state-changing requests must come from the same origin.
    const id = "0b8a3c52-1f2e-4c8b-9a0d-2e5f6a7b8c9d";
    for (const origin of ["https://evil.example", null]) {
      for (const path of ["/api/games", `/api/games/${id}/resume`, "/api/classify", "/api/feedback"]) {
        const headers = new Headers();
        if (origin) headers.set("Origin", origin);
        const res = await handleApi(new Request(`https://x${path}`, { method: "POST", headers, body: "{}" }), "1.2.3.4", { caps: new Caps(), games, jev });
        expect(res.status, `${path} from ${origin}`).toBe(403);
      }
    }
  });

  it("resumes a paused game without a session", async () => {
    const id = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    const resumed: string[] = [];
    const call = setup(new Caps(), {
      games: {
        ...games,
        resume: async (gid) => (resumed.push(gid), "ok"),
      },
    });
    expect((await call(`/api/games/${id}/resume`, {})).status).toBe(200);
    expect(resumed).toEqual([id]);
  });

  it("never persists raw IPv4 or IPv6 strings in CapsKV or GameRunner RunnerStore for free AI and human games", async () => {
    const kvData = new Map<string, unknown>();
    const kv: CapsKV = {
      get: async <T>(k: string) => kvData.get(k) as T | undefined,
      put: async (k, v) => void kvData.set(k, structuredClone(v)),
      deleteAll: async () => void kvData.clear(),
    };
    const caps = new SplitCaps(kv, undefined, () => Date.UTC(2026, 10, 27, 12));
    const stores = new Map<string, MemoryStore>();
    const wiki = (async (url: string) => {
      const u = new URL(url);
      if (u.searchParams.get("prop") === "redirects") return Response.json({ query: { pages: [{ title: "Paris", ns: 0 }] } });
      return Response.json({ query: { pages: [{ title: "Paris", ns: 0, revisions: [{ revid: 7 }], extract: "Paris is the capital of France." }] } });
    }) as unknown as typeof fetch;

    const runnerGames: GamesApi = {
      ...games,
      start: async (cfg: GameConfig) => {
        const store = new MemoryStore();
        stores.set(cfg.id, store);
        await new GameRun(store).init(cfg);
      },
    };
    const post = (ip: string, body: unknown) =>
      handleApi(new Request("https://x/api/games", { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }), ip, {
        caps,
        games: runnerGames,
        jev,
        fetch: wiki,
        pickTargets: () => [{ title: "Paris", category: "place", themes: ["capital of France"] }],
      });

    const ipv4 = "198.51.100.42";
    const ipv6 = "2001:db8:abcd:ef01::42";
    const aiRes = await post(ipv4, { title: "Paris", reveal: true });
    expect(aiRes.status).toBe(200);
    const { id: aiId } = await aiRes.json();

    const humanRes = await post(ipv6, { mode: "human", category: "place" });
    expect(humanRes.status).toBe(200);
    const { id: humanId } = await humanRes.json();

    for (const id of [aiId, humanId]) {
      const store = stores.get(id)!;
      const runnerDump = JSON.stringify([...store.data.entries()]);
      for (const forbidden of [ipv4, ipv6, "2001:db8:abcd", '"visitor"', '"payer"']) {
        expect(runnerDump).not.toContain(forbidden);
      }
    }

    const capsDump = JSON.stringify([...kvData.entries()]);
    for (const forbidden of [ipv4, ipv6, "2001:db8:abcd"]) {
      expect(capsDump).not.toContain(forbidden);
    }
    const visitorKeys = [...kvData.keys()].filter((k) => k.startsWith("v:"));
    expect(visitorKeys).toHaveLength(2);
    for (const k of visitorKeys) expect(k).toMatch(/^v:[0-9a-f]{32}$/);
  });
});

describe("Caps snapshot", () => {
  it("survives a round trip, as the Durable Object stores it", () => {
    const now = () => Date.UTC(2026, 10, 27);
    const a = new Caps(undefined, now);
    a.claimGame("ip");
    a.addCost(0.4, "google/gemini-4-hydrogen");
    const b = new Caps(undefined, now).restore(JSON.parse(JSON.stringify(a.snapshot())));
    expect(b.status("ip")).toEqual({ available: true, gamesLeft: 19, humanAvailable: true, humanGamesLeft: 19 });
    b.addCost(1.7, "google/gemini-4-hydrogen");
    b.addCost(3.0, "anthropic/claude-haiku-5.5");
    expect(b.status("other").available).toBe(false);
    expect(b.status("other").humanAvailable).toBe(false);
  });
});
