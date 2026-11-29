import { describe, expect, it } from "vitest";
import { Caps, FREE_MODEL, sanitizeFreeRequest } from "../src/relay/caps";
import { GUESSER_SYSTEM, GUESSER_TOOLS } from "../src/engine/guesser";

const limits = { dailyBudget: 1, gamesPerVisitor: 2, callsPerGame: 3, judgeCallsPerVisitor: 2 };

describe("Caps", () => {
  it("limits games per visitor and calls per game", () => {
    let n = 0;
    const caps = new Caps(limits, () => Date.UTC(2026, 10, 27), () => `tok${++n}`);
    const g = caps.startGame("ip1");
    expect(g).toEqual({ token: "tok1" });
    expect([1, 2, 3, 4].map(() => caps.useCall("tok1"))).toEqual([true, true, true, false]);
    caps.startGame("ip1");
    expect(caps.startGame("ip1")).toEqual({ error: "visitor_limit" });
    expect(caps.startGame("ip2")).toEqual({ token: "tok3" });
    expect(caps.useCall("forged")).toBe(false);
  });

  it("stops everything once the daily budget is spent, and resets the next day", () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const caps = new Caps(limits, () => now);
    const g = caps.startGame("ip1") as { token: string };
    caps.addCost(1.01);
    expect(caps.useCall(g.token)).toBe(false);
    expect(caps.startGame("ip2")).toEqual({ error: "daily_budget" });
    expect(caps.status("ip2")).toEqual({ available: false, gamesLeft: 0 });
    now += 2 * 3600_000;
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 2 });
  });
});

describe("sanitizeFreeRequest", () => {
  const ok = { model: "anthropic/claude-opus-5.5", messages: [{ role: "system", content: GUESSER_SYSTEM }, { role: "user", content: "go" }], tools: GUESSER_TOOLS };

  it("forces the free model whatever the client asked for", () => {
    const r = sanitizeFreeRequest(ok);
    expect(r.ok && r.body.model).toBe(FREE_MODEL);
  });

  it("lets the client drop the flex tier but not pick other providers", () => {
    const order = (provider: unknown) => {
      const r = sanitizeFreeRequest({ ...ok, provider });
      return r.ok ? (r.body.provider as { order: string[] }).order : undefined;
    };
    expect(order(undefined)).toEqual(["google-ai-studio/flex", "google-ai-studio"]);
    expect(order({ order: ["google-ai-studio"] })).toEqual(["google-ai-studio"]);
    expect(order({ order: ["openai"] })).toEqual(["google-ai-studio/flex", "google-ai-studio"]);
    expect(order({ order: ["google-ai-studio", "openai"] })).toEqual(["google-ai-studio/flex", "google-ai-studio"]);
  });

  it("refuses anything that isn't a 20 Questions guesser", () => {
    expect(sanitizeFreeRequest({ ...ok, messages: [{ role: "system", content: "You are a helpful assistant" }, ok.messages[1]] })).toMatchObject({ ok: false });
    expect(sanitizeFreeRequest({ ...ok, tools: [] })).toMatchObject({ ok: false });
    expect(sanitizeFreeRequest({ ...ok, messages: [] })).toMatchObject({ ok: false });
  });
});
