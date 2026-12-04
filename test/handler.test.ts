import { describe, expect, it } from "vitest";
import { handleApi, type CapsApi, type GamesApi } from "../src/relay/handler";
import { Caps } from "../src/relay/caps";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage } from "../src/engine/types";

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

function setup(caps: CapsApi = new Caps()) {
  return (path: string, body?: unknown) =>
    handleApi(new Request(`https://x${path}`, body === undefined ? { method: "GET" } : { method: "POST", headers: { Origin: "https://x" }, body: JSON.stringify(body) }), "1.2.3.4", { caps, games, jev });
}

describe("handleApi", () => {
  it("reports free games left for AI and human modes independently", async () => {
    const caps = new Caps();
    const call = setup(caps);
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: true,
      gamesLeft: 5,
      humanAvailable: true,
      humanGamesLeft: 5,
    });

    // Exhausting Hydrogen ($2) closes AI free mode while human Auto remains open on Haiku ($3).
    caps.addCost(2, "google/gemini-4-hydrogen");
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: false,
      gamesLeft: 0,
      humanAvailable: true,
      humanGamesLeft: 5,
    });

    // Exhausting Haiku ($3) closes human Auto as well.
    caps.addCost(3, "anthropic/claude-haiku-5.5");
    expect(await (await call("/api/free/status")).json()).toEqual({
      available: false,
      gamesLeft: 0,
      humanAvailable: false,
      humanGamesLeft: 0,
    });
  });

  it("rejects auto as a model in AI mode", async () => {
    const call = setup();
    const r1 = await call("/api/games", { title: "Paris", reveal: true, answerer: "auto" });
    expect(r1.status).toBe(400);
    expect(await r1.json()).toMatchObject({ error: "bad_model" });
    const r2 = await call("/api/games", { title: "Paris", reveal: true, guesser: "auto" });
    expect(r2.status).toBe(400);
    expect(await r2.json()).toMatchObject({ error: "bad_model" });
  });

  it("classifies through Jev", async () => {
    const call = setup();
    expect(await (await call("/api/classify", { title: "Paris", summary: "City" })).json()).toMatchObject({ category: "place" });
  });

  it("no longer serves the browser-side game routes", async () => {
    const call = setup();
    for (const path of ["/api/free/start", "/api/free/chat/completions", "/api/validate", "/api/judge"]) {
      expect((await call(path, {})).status).toBe(404);
    }
  });

  it("rejects malformed bodies and unknown routes", async () => {
    const call = setup();
    const bad = await handleApi(new Request("https://x/api/classify", { method: "POST", headers: { Origin: "https://x" }, body: "{nope" }), "v", { caps: new Caps(), games, jev });
    expect(bad.status).toBe(400);
    expect((await call("/api/whatever", {})).status).toBe(404);
  });
});

describe("Caps snapshot", () => {
  it("survives a round trip, as the Durable Object stores it", () => {
    const now = () => Date.UTC(2026, 10, 27);
    const a = new Caps(undefined, now);
    a.claimGame("ip");
    a.addCost(0.4);
    const b = new Caps(undefined, now).restore(JSON.parse(JSON.stringify(a.snapshot())));
    expect(b.status("ip")).toEqual({ available: true, gamesLeft: 4, humanAvailable: true, humanGamesLeft: 4 });
    b.addCost(1.7);
    expect(b.status("other").available).toBe(false);
    expect(b.status("other").humanAvailable).toBe(true);
  });
});
