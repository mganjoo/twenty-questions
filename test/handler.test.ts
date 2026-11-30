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
  it("reports free games left", async () => {
    const call = setup();
    expect(await (await call("/api/free/status")).json()).toEqual({ available: true, gamesLeft: 5 });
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
    expect(b.status("ip")).toEqual({ available: true, gamesLeft: 4 });
    b.addCost(1.7);
    expect(b.status("other").available).toBe(false);
  });
});
