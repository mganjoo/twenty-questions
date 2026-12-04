import { describe, expect, it } from "vitest";
import { ACTIVE_GAME_TTL_MS, Caps, type CapsKV, SplitCaps, visitorBucket } from "../src/relay/caps";

const limits = { dailyBudget: 1, gamesPerVisitor: 2, callsPerGame: 3, judgeCallsPerVisitor: 2, reportsPerVisitor: 2 };

class MemoryKV implements CapsKV {
  data = new Map<string, unknown>();
  failPuts = false;
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    if (this.failPuts) throw new Error("storage full");
    this.data.set(key, structuredClone(value));
  }
  async deleteAll() {
    this.data.clear();
  }
}

describe("visitorBucket", () => {
  it("buckets IPv6 addresses to /64 and normalizes IPv4-mapped IPv6", () => {
    expect(visitorBucket("2001:0db8:85a3:0001:0000:8a2e:0370:7334")).toBe("2001:db8:85a3:1::/64");
    expect(visitorBucket("2001:db8:85a3:1::ffff")).toBe("2001:db8:85a3:1::/64");
    expect(visitorBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(visitorBucket("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(visitorBucket("192.0.2.1")).toBe("192.0.2.1");
  });
});

describe("Caps", () => {
  it("limits games per visitor and groups IPv6 /64 siblings together", () => {
    const caps = new Caps(limits, () => Date.UTC(2026, 10, 27));
    expect(caps.claimGame("2001:db8:1:2::1", "g1")).toEqual({ ok: true });
    expect(caps.claimGame("2001:db8:1:2::9999", "g2")).toEqual({ ok: true });
    expect(caps.claimGame("2001:db8:1:2::abcd", "g3")).toEqual({ error: "visitor_limit" });
    expect(caps.claimGame("ip2", "g4")).toEqual({ ok: true });
  });

  it("limits Jev calls per visitor", () => {
    const caps = new Caps(limits, () => Date.UTC(2026, 10, 27));
    expect([1, 2, 3].map(() => caps.useJudge("ip1"))).toEqual([true, true, false]);
  });

  it("caps concurrent free games, reserves estimated cost, and frees slots on release or expiry", () => {
    let now = Date.UTC(2026, 10, 27, 12);
    const caps = new Caps({ ...limits, dailyBudget: 1, gamesPerVisitor: 5, maxConcurrentFreeGames: 2, reservePerGame: 0.4 }, () => now);
    expect(caps.claimGame("ip1", "g1")).toEqual({ ok: true });
    expect(caps.claimGame("ip2", "g2")).toEqual({ ok: true });
    // Concurrency cap reached
    expect(caps.claimGame("ip3", "g3")).toEqual({ error: "busy" });
    // Release g1 -> slot opens, and 1 active * 0.4 < 1.0
    caps.releaseGame("g1");
    expect(caps.claimGame("ip3", "g3")).toEqual({ ok: true });
    // Reserve blocks overshoot: 0.3 spent + 2 * 0.4 reserved = 1.1 >= 1.0
    caps.addCost(0.3);
    expect(caps.status("ip4")).toEqual({ available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 5 });
    // Stale active reservations expire automatically
    now += ACTIVE_GAME_TTL_MS + 1000;
    expect(caps.status("ip4")).toEqual({ available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 5 });
  });

  it("stops everything once the daily budget is spent, and resets the next day", () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const caps = new Caps(limits, () => now);
    caps.claimGame("ip1", "g1");
    caps.addCost(1.01);
    expect(caps.budgetLeft()).toBe(false);
    expect(caps.claimGame("ip2", "g2")).toEqual({ error: "daily_budget" });
    expect(caps.status("ip2")).toEqual({ available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 2 });
    now += 2 * 3600_000;
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 2, humanAvailable: true, humanGamesLeft: 2 });
  });

  it("tracks per-model daily budgets for human Auto rollover independently from AI's $2 global cap", () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const caps = new Caps(undefined, () => now);

    // Initially picks Hydrogen ($2/day) and both AI and human modes are available.
    expect(caps.pickHumanAutoModel()).toBe("google/gemini-4-hydrogen");
    expect(caps.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(true);
    expect(caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(true);
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 5 });

    // Hydrogen spend counts against both global AI $2 cap and Hydrogen's $2 human tier.
    caps.addCost(2.0, "google/gemini-4-hydrogen");
    expect(caps.budgetLeft()).toBe(false);
    expect(caps.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(false);
    expect(caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(true);
    expect(caps.pickHumanAutoModel()).toBe("anthropic/claude-haiku-5.5");
    expect(caps.status("ip1")).toEqual({ available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 5 });

    // AI claimGame is blocked by global $2 cap, while human claimGame on Haiku succeeds.
    expect(caps.claimGame("ip1", "ai1")).toEqual({ error: "daily_budget" });
    expect(caps.claimGame("ip1", "h1", { holdSlot: false, model: "anthropic/claude-haiku-5.5" })).toEqual({ ok: true });
    expect(caps.status("ip1")).toEqual({ available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 4 });

    // Haiku keeps working up to $3/day, then human Auto is exhausted.
    caps.addCost(2.5, "anthropic/claude-haiku-5.5");
    expect(caps.pickHumanAutoModel()).toBe("anthropic/claude-haiku-5.5");
    expect(caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(true);
    caps.addCost(0.5, "anthropic/claude-haiku-5.5");
    expect(caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(false);
    expect(caps.pickHumanAutoModel()).toBeNull();
    expect(caps.status("ip1")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });
    expect(caps.claimGame("ip1", "h2", { holdSlot: false, model: "anthropic/claude-haiku-5.5" })).toEqual({ error: "daily_budget" });

    // Snapshot round-trips spentByModel.
    const restored = new Caps(undefined, () => now).restore(JSON.parse(JSON.stringify(caps.snapshot())));
    expect(restored.pickHumanAutoModel()).toBeNull();
    expect(restored.status("ip2")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });

    // UTC midnight resets spentByModel alongside spent and visitor counters.
    now += 2 * 3600_000;
    expect(caps.pickHumanAutoModel()).toBe("google/gemini-4-hydrogen");
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 5 });
  });
});

describe("SplitCaps", () => {
  it("stores each visitor bucket in its own row and wipes cleanly on day rollover", async () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, { ...limits, gamesPerOwner: 2, statsCallsPerVisitor: 2 }, () => now);

    // Distinct IPv6 /64 prefixes write separate tiny rows rather than one growing blob
    for (let i = 0; i < 5; i++) {
      expect(await caps.useJudge(`2001:db8:0:${i}::1`)).toBe(true);
    }
    expect(kv.data.has("meta")).toBe(true);
    expect(kv.data.has("caps")).toBe(false);
    expect(kv.data.has("v:2001:db8:0:0::/64")).toBe(true);
    expect(kv.data.has("v:2001:db8:0:4::/64")).toBe(true);

    // Same /64 shares a single row
    expect(await caps.useJudge("2001:db8:0:0::999")).toBe(true);
    expect(await caps.useJudge("2001:db8:0:0::aaa")).toBe(false);

    // Owner and stats caps
    expect(await caps.claimUserGame("owner1")).toBe(true);
    expect(await caps.claimUserGame("owner1")).toBe(true);
    expect(await caps.claimUserGame("owner1")).toBe(false);
    expect(await caps.useStats("1.2.3.4")).toBe(true);
    expect(await caps.useStats("1.2.3.4")).toBe(true);
    expect(await caps.useStats("1.2.3.4")).toBe(false);

    // Day rollover clears all rows
    now += 2 * 3600_000;
    expect(await caps.useJudge("2001:db8:0:0::1")).toBe(true);
    expect(kv.data.has("v:2001:db8:0:4::/64")).toBe(false);
  });

  it("enforces global maxDailyJudgeCalls across distinct IPv6 /64 prefixes and recovers after a failed KV load", async () => {
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, { ...limits, maxDailyJudgeCalls: 3, judgeCallsPerVisitor: 10 }, () => Date.UTC(2026, 10, 27));
    expect(await caps.useJudge("2001:db8:0:1::1")).toBe(true);
    expect(await caps.useJudge("2001:db8:0:2::1")).toBe(true);
    expect(await caps.useJudge("2001:db8:0:3::1")).toBe(true);
    expect(await caps.useJudge("2001:db8:0:4::1")).toBe(false);

    // Failed initial load must NOT mark loaded=true and trigger deleteAll on retry.
    let failGet = true;
    const flakyKv: CapsKV = {
      get: async <T>(k: string) => {
        if (failGet) throw new Error("transient read error");
        return kv.get<T>(k);
      },
      put: (k, v) => kv.put(k, v),
      deleteAll: () => kv.deleteAll(),
    };
    const caps2 = new SplitCaps(flakyKv, { ...limits, maxDailyJudgeCalls: 3, judgeCallsPerVisitor: 10 }, () => Date.UTC(2026, 10, 27));
    await expect(caps2.useJudge("2001:db8:0:5::1")).rejects.toThrow("transient read error");
    failGet = false;
    // After read recovers, existing judgeTotal (3) is preserved rather than wiped.
    expect(await caps2.useJudge("2001:db8:0:5::1")).toBe(false);
  });

  it("does not throw if KV storage put fails", async () => {
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, limits, () => Date.UTC(2026, 10, 27));
    kv.failPuts = true;
    expect(await caps.claimGame("1.2.3.4", "g1")).toEqual({ ok: true });
    await expect(caps.addCost(0.1)).resolves.toBeUndefined();
  });

  it("persists per-model spend in DO meta across restarts, rolls Hydrogen -> Haiku -> exhausted, and resets at UTC midnight", async () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, undefined, () => now);

    expect(await caps.pickHumanAutoModel()).toBe("google/gemini-4-hydrogen");
    await caps.addCost(2.0, "google/gemini-4-hydrogen");

    // Simulate Durable Object cold restart: new SplitCaps over same KV preserves spentByModel.
    const restarted = new SplitCaps(kv, undefined, () => now);
    expect(await restarted.budgetLeft()).toBe(false);
    expect(await restarted.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(false);
    expect(await restarted.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(true);
    expect(await restarted.pickHumanAutoModel()).toBe("anthropic/claude-haiku-5.5");
    expect(await restarted.status("1.2.3.4")).toEqual({ available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 5 });

    expect(await restarted.claimGame("1.2.3.4", "h1", { holdSlot: false, model: "anthropic/claude-haiku-5.5" })).toEqual({ ok: true });
    expect(await restarted.status("1.2.3.4")).toEqual({ available: false, gamesLeft: 0, humanAvailable: true, humanGamesLeft: 4 });

    await restarted.addCost(3.0, "anthropic/claude-haiku-5.5");
    const restarted2 = new SplitCaps(kv, undefined, () => now);
    expect(await restarted2.pickHumanAutoModel()).toBeNull();
    expect(await restarted2.status("1.2.3.4")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });

    // Day rollover resets spentByModel along with spent.
    now += 2 * 3600_000;
    expect(await restarted2.pickHumanAutoModel()).toBe("google/gemini-4-hydrogen");
    expect(await restarted2.status("1.2.3.4")).toEqual({ available: true, gamesLeft: 5, humanAvailable: true, humanGamesLeft: 5 });
  });
});
