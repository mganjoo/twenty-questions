import { describe, expect, it } from "vitest";
import { Caps } from "../src/relay/caps";

const limits = { dailyBudget: 1, gamesPerVisitor: 2, callsPerGame: 3, judgeCallsPerVisitor: 2, reportsPerVisitor: 2 };

describe("Caps", () => {
  it("limits games per visitor", () => {
    const caps = new Caps(limits, () => Date.UTC(2026, 10, 27));
    expect(caps.claimGame("ip1")).toEqual({ ok: true });
    expect(caps.claimGame("ip1")).toEqual({ ok: true });
    expect(caps.claimGame("ip1")).toEqual({ error: "visitor_limit" });
    expect(caps.claimGame("ip2")).toEqual({ ok: true });
  });

  it("limits Jev calls per visitor", () => {
    const caps = new Caps(limits, () => Date.UTC(2026, 10, 27));
    expect([1, 2, 3].map(() => caps.useJudge("ip1"))).toEqual([true, true, false]);
  });

  it("stops everything once the daily budget is spent, and resets the next day", () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const caps = new Caps(limits, () => now);
    caps.claimGame("ip1");
    caps.addCost(1.01);
    expect(caps.budgetLeft()).toBe(false);
    expect(caps.claimGame("ip2")).toEqual({ error: "daily_budget" });
    expect(caps.status("ip2")).toEqual({ available: false, gamesLeft: 0 });
    now += 2 * 3600_000;
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 2 });
  });
});
