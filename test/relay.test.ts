import { describe, expect, it } from "vitest";
import { ACTIVE_GAME_TTL_MS, Caps, type CapsKV, DEFAULT_LIMITS, MAX_RECENT_GAMES, OUTAGE_COOLDOWN_MS, SplitCaps, visitorBucket } from "../src/relay/caps";

const limits = { dailyBudget: 1, gamesPerVisitor: 2, callsPerGame: 3, judgeCallsPerVisitor: 2, reportsPerVisitor: 2 };

describe("DEFAULT_LIMITS", () => {
  it("gives each visitor 20 games and 200 judge calls a day", () => {
    expect(DEFAULT_LIMITS.gamesPerVisitor).toBe(20);
    expect(DEFAULT_LIMITS.judgeCallsPerVisitor).toBe(200);
  });
});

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

  it("caps concurrent free games and frees slots on release or expiry", () => {
    let now = Date.UTC(2026, 10, 27, 12);
    const caps = new Caps({ ...limits, gamesPerVisitor: 5, maxConcurrentFreeGames: 2 }, () => now);
    expect(caps.claimGame("ip1", "g1")).toEqual({ ok: true });
    expect(caps.claimGame("ip2", "g2")).toEqual({ ok: true });
    // Concurrency cap reached
    expect(caps.claimGame("ip3", "g3")).toEqual({ error: "busy" });
    // Release g1 -> slot opens
    caps.releaseGame("g1");
    expect(caps.claimGame("ip3", "g3")).toEqual({ ok: true });
    // Still full with g2 and g3 active
    expect(caps.claimGame("ip4", "g4")).toEqual({ error: "busy" });
    // Stale active reservations expire automatically
    now += ACTIVE_GAME_TTL_MS + 1000;
    expect(caps.claimGame("ip4", "g4")).toEqual({ ok: true });
  });

  it("stops everything once per-model budgets are spent, and resets the next day", () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const caps = new Caps(
      {
        ...limits,
        modelDailyBudgets: { "anthropic/claude-haiku-5.5": 1, "google/gemini-4-hydrogen": 1, "anthropic/claude-opus-5.5": 1 },
      },
      () => now,
    );
    caps.claimGame("ip1", "g1");
    caps.addCost(1.01, "anthropic/claude-opus-5.5");
    caps.addCost(1.01, "anthropic/claude-haiku-5.5");
    caps.addCost(1.01, "google/gemini-4-hydrogen");
    expect(caps.claimGame("ip2", "g2")).toEqual({ error: "daily_budget" });
    expect(caps.status("ip2")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });
    now += 2 * 3600_000;
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 2, humanAvailable: true, humanGamesLeft: 2 });
  });

  it("tracks per-model daily budgets and resolves guesser and answerer tiers independently", () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const caps = new Caps(undefined, () => now);

    // Initially: guesser=Hydrogen ($2), answerer=Opus ($2) for both AI and Me modes.
    expect(caps.pickGuesserModel()).toBe("google/gemini-4-hydrogen");
    expect(caps.pickAnswererModel()).toBe("anthropic/claude-opus-5.5");
    expect(caps.pickAiModels()).toEqual({ guesser: "google/gemini-4-hydrogen", answerer: "anthropic/claude-opus-5.5" });
    expect(caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(true);
    expect(caps.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(true);
    expect(caps.modelBudgetLeft("anthropic/claude-opus-5.5")).toBe(true);
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 20, humanAvailable: true, humanGamesLeft: 20 });

    // Exhausting Hydrogen ($2) rolls AI guesser to Opus ($2) while answerer stays on Opus ($2).
    caps.addCost(2.0, "google/gemini-4-hydrogen");
    expect(caps.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(false);
    expect(caps.pickGuesserModel()).toBe("anthropic/claude-opus-5.5");
    expect(caps.pickAnswererModel()).toBe("anthropic/claude-opus-5.5");
    expect(caps.pickAiModels()).toEqual({ guesser: "anthropic/claude-opus-5.5", answerer: "anthropic/claude-opus-5.5" });
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 20, humanAvailable: true, humanGamesLeft: 20 });
    expect(caps.claimGame("ip1", "ai-blocked", { models: ["google/gemini-4-hydrogen", "anthropic/claude-opus-5.5"] })).toEqual({ error: "daily_budget" });
    expect(caps.claimGame("ip1", "ai1", { models: ["anthropic/claude-opus-5.5", "anthropic/claude-opus-5.5"] })).toEqual({ ok: true });
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 19, humanAvailable: true, humanGamesLeft: 19 });

    // Exhausting Opus ($2) rolls both AI guesser and answerer to Haiku ($3).
    caps.addCost(2.0, "anthropic/claude-opus-5.5");
    expect(caps.modelBudgetLeft("anthropic/claude-opus-5.5")).toBe(false);
    expect(caps.pickGuesserModel()).toBe("anthropic/claude-haiku-5.5");
    expect(caps.pickAnswererModel()).toBe("anthropic/claude-haiku-5.5");
    expect(caps.pickAiModels()).toEqual({ guesser: "anthropic/claude-haiku-5.5", answerer: "anthropic/claude-haiku-5.5" });

    // Haiku works up to $3/day, then both AI and Me modes close.
    caps.addCost(2.5, "anthropic/claude-haiku-5.5");
    expect(caps.pickAnswererModel()).toBe("anthropic/claude-haiku-5.5");
    caps.addCost(0.5, "anthropic/claude-haiku-5.5");
    expect(caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(false);
    expect(caps.pickAnswererModel()).toBeNull();
    expect(caps.pickGuesserModel()).toBeNull();
    expect(caps.pickAiModels()).toBeNull();
    expect(caps.status("ip1")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });
    expect(caps.claimGame("ip1", "h2", { holdSlot: false, models: ["anthropic/claude-haiku-5.5"] })).toEqual({ error: "daily_budget" });

    // Snapshot round-trips spentByModel.
    const restored = new Caps(undefined, () => now).restore(JSON.parse(JSON.stringify(caps.snapshot())));
    expect(restored.pickAnswererModel()).toBeNull();
    expect(restored.pickAiModels()).toBeNull();
    expect(restored.status("ip2")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });

    // UTC midnight resets spentByModel alongside spent and visitor counters.
    now += 2 * 3600_000;
    expect(caps.pickAiModels()).toEqual({ guesser: "google/gemini-4-hydrogen", answerer: "anthropic/claude-opus-5.5" });
    expect(caps.status("ip1")).toEqual({ available: true, gamesLeft: 20, humanAvailable: true, humanGamesLeft: 20 });
  });

  it("closes AI mode when all answerer tiers are exhausted even if another guesser tier still has budget", () => {
    const caps = new Caps(
      {
        ...limits,
        modelDailyBudgets: { "anthropic/claude-opus-5.5": 2, "google/gemini-4-hydrogen": 2, "anthropic/claude-haiku-5.5": 3 },
        guesserTiers: ["google/gemini-4-hydrogen", "anthropic/claude-opus-5.5"],
        answererTiers: ["google/gemini-4-hydrogen", "anthropic/claude-haiku-5.5"],
      },
      () => Date.UTC(2026, 10, 27, 12),
    );
    // Exhaust Haiku ($3) first -> answerer stays Hydrogen ($2), guesser stays Hydrogen ($2).
    caps.addCost(3.0, "anthropic/claude-haiku-5.5");
    expect(caps.pickAnswererModel()).toBe("google/gemini-4-hydrogen");
    expect(caps.pickAiModels()).toEqual({ guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-4-hydrogen" });

    // Now exhaust Hydrogen ($2): Opus still has $2 as guesser, but no answerer remains -> both modes closed.
    caps.addCost(2.0, "google/gemini-4-hydrogen");
    expect(caps.pickGuesserModel()).toBe("anthropic/claude-opus-5.5");
    expect(caps.pickAnswererModel()).toBeNull();
    expect(caps.pickAiModels()).toBeNull();
    expect(caps.status("ip1")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });
    expect(caps.claimGame("ip1", "ai1")).toEqual({ error: "daily_budget" });
  });
});

describe("SplitCaps", () => {
  it("stores each visitor bucket in its own row and wipes cleanly on day rollover", async () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, { ...limits, statsCallsPerVisitor: 2 }, () => now);

    // Distinct IPv6 /64 prefixes write separate tiny hashed rows rather than one growing blob
    for (let i = 0; i < 5; i++) {
      expect(await caps.useJudge(`2001:db8:0:${i}::1`)).toBe(true);
    }
    expect(kv.data.has("meta")).toBe(true);
    expect(kv.data.has("caps")).toBe(false);
    const day1VisitorKeys = [...kv.data.keys()].filter((k) => k.startsWith("v:"));
    expect(day1VisitorKeys).toHaveLength(5);
    for (const k of day1VisitorKeys) expect(k).toMatch(/^v:[0-9a-f]{32}$/);

    // Same /64 shares a single hashed row
    expect(await caps.useJudge("2001:db8:0:0::999")).toBe(true);
    expect(await caps.useJudge("2001:db8:0:0::aaa")).toBe(false);
    expect([...kv.data.keys()].filter((k) => k.startsWith("v:"))).toHaveLength(5);

    // Stats caps
    expect(await caps.useStats("1.2.3.4")).toBe(true);
    expect(await caps.useStats("1.2.3.4")).toBe(true);
    expect(await caps.useStats("1.2.3.4")).toBe(false);

    // Day rollover clears all rows and rotates the salt
    const day1Salt = (kv.data.get("meta") as { salt?: string }).salt;
    expect(day1Salt).toMatch(/^[0-9a-f]{32}$/);
    now += 2 * 3600_000;
    expect(await caps.useJudge("2001:db8:0:0::1")).toBe(true);
    const day2VisitorKeys = [...kv.data.keys()].filter((k) => k.startsWith("v:"));
    expect(day2VisitorKeys).toHaveLength(1);
    expect(day1VisitorKeys).not.toContain(day2VisitorKeys[0]);
    expect((kv.data.get("meta") as { salt?: string }).salt).not.toBe(day1Salt);
  });

  it("never writes raw IPv4 or IPv6 addresses to CapsKV, preserves /64 and IPv4-mapped equivalence, and rotates hashes at UTC midnight", async () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, { ...limits, gamesPerVisitor: 2, statsCallsPerVisitor: 2 }, () => now);

    const ipv4 = "192.0.2.1";
    const ipv4Mapped = "::ffff:192.0.2.1";
    const ipv6a = "2001:0db8:85a3:0001:0000:8a2e:0370:7334";
    const ipv6b = "2001:db8:85a3:1::ffff";

    // IPv4 and IPv4-mapped IPv6 share the exact same hashed key and counter within the day
    expect(await caps.claimGame(ipv4, "g1")).toEqual({ ok: true });
    const keysAfterIpv4 = [...kv.data.keys()].filter((k) => k.startsWith("v:"));
    expect(keysAfterIpv4).toHaveLength(1);
    expect(keysAfterIpv4[0]).toMatch(/^v:[0-9a-f]{32}$/);

    // Survives a cold DO restart with the same daily salt
    const restarted = new SplitCaps(kv, { ...limits, gamesPerVisitor: 2, statsCallsPerVisitor: 2 }, () => now);
    expect(await restarted.claimGame(ipv4Mapped, "g2")).toEqual({ ok: true });
    expect(await restarted.claimGame(ipv4, "g3")).toEqual({ error: "visitor_limit" });
    expect([...kv.data.keys()].filter((k) => k.startsWith("v:"))).toEqual(keysAfterIpv4);

    // IPv6 /64 siblings share the exact same hashed key and counter within the day
    expect(await restarted.useJudge(ipv6a)).toBe(true);
    const keysAfterIpv6 = [...kv.data.keys()].filter((k) => k.startsWith("v:"));
    expect(keysAfterIpv6).toHaveLength(2);
    const ipv6KeyDay1 = keysAfterIpv6.find((k) => k !== keysAfterIpv4[0])!;
    expect(ipv6KeyDay1).toMatch(/^v:[0-9a-f]{32}$/);
    expect(await restarted.useJudge(ipv6b)).toBe(true);
    expect(await restarted.useJudge(ipv6a)).toBe(false);
    expect([...kv.data.keys()].filter((k) => k.startsWith("v:"))).toHaveLength(2);

    // Report, stats, and status all avoid writing raw IPs
    expect(await restarted.useReport(ipv4)).toBe(true);
    expect(await restarted.useStats(ipv6b)).toBe(true);
    expect(await restarted.status(ipv4Mapped)).toMatchObject({ gamesLeft: 0 });

    // No raw IPv4, IPv6, or /64 prefix appears anywhere in any key or value in CapsKV
    const dump = JSON.stringify([...kv.data.entries()]);
    for (const forbidden of [ipv4, "192.0.2", ipv6a, ipv6b, "2001:db8:85a3", "2001:0db8"]) {
      expect(dump).not.toContain(forbidden);
    }

    const saltDay1 = (kv.data.get("meta") as { salt?: string }).salt!;
    expect(saltDay1).toMatch(/^[0-9a-f]{32}$/);

    // UTC rollover rotates salt, wipes old rows, and produces new hashes for the same IPs
    now += 2 * 3600_000;
    expect(await restarted.claimGame(ipv4, "g4")).toEqual({ ok: true });
    expect(await restarted.useJudge(ipv6a)).toBe(true);

    const saltDay2 = (kv.data.get("meta") as { salt?: string }).salt!;
    expect(saltDay2).toMatch(/^[0-9a-f]{32}$/);
    expect(saltDay2).not.toBe(saltDay1);

    const keysDay2 = [...kv.data.keys()].filter((k) => k.startsWith("v:"));
    expect(keysDay2).toHaveLength(2);
    expect(keysDay2).not.toContain(keysAfterIpv4[0]);
    expect(keysDay2).not.toContain(ipv6KeyDay1);
    expect(JSON.stringify([...kv.data.entries()])).not.toContain(ipv4);
    expect(JSON.stringify([...kv.data.entries()])).not.toContain("2001:db8");
  });

  it("upgrades legacy pre-salt CapsMeta mid-day without losing global spend or breaker state and purges plaintext IP rows", async () => {
    const now = Date.UTC(2026, 10, 27, 15);
    const kv = new MemoryKV();
    // Simulate pre-upgrade DO state from earlier today: meta has no salt, and a raw IP row exists.
    await kv.put("meta", {
      today: "2026-11-27",
      spent: 1.5,
      spentByModel: { "google/gemini-4-hydrogen": 2.0 },
      tripped: { "anthropic/claude-haiku-5.5": Date.UTC(2026, 10, 28) },
      judgeTotal: 2,
      active: [["g-live", now]],
    });
    await kv.put("v:198.51.100.9", { games: 1, judge: 1, reports: 0, stats: 0 });

    const caps = new SplitCaps(kv, { ...limits, maxDailyJudgeCalls: 3 }, () => now);
    expect(await caps.useJudge("198.51.100.9")).toBe(true);
    // Global judgeTotal (2 + 1 = 3) preserved -> 4th call blocked
    expect(await caps.useJudge("198.51.100.10")).toBe(false);
    // Per-model spend and circuit breaker preserved
    expect(await caps.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(false);
    expect(await caps.modelUsable("anthropic/claude-haiku-5.5")).toBe(false);
    // Legacy plaintext IP row purged and replaced by salted hash
    expect(kv.data.has("v:198.51.100.9")).toBe(false);
    expect(JSON.stringify([...kv.data.entries()])).not.toContain("198.51.100.9");
    expect((kv.data.get("meta") as { salt?: string }).salt).toMatch(/^[0-9a-f]{32}$/);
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

  it("persists per-model spend in DO meta across restarts, rolls role tiers cleanly, and resets at UTC midnight", async () => {
    let now = Date.UTC(2026, 10, 27, 23);
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, undefined, () => now);

    expect(await caps.pickAnswererModel()).toBe("anthropic/claude-opus-5.5");
    expect(await caps.pickAiModels()).toEqual({ guesser: "google/gemini-4-hydrogen", answerer: "anthropic/claude-opus-5.5" });
    await caps.addCost(2.0, "anthropic/claude-opus-5.5");

    // Simulate Durable Object cold restart: new SplitCaps over same KV preserves spentByModel.
    const restarted = new SplitCaps(kv, undefined, () => now);
    expect(await restarted.modelBudgetLeft("anthropic/claude-opus-5.5")).toBe(false);
    expect(await restarted.modelBudgetLeft("google/gemini-4-hydrogen")).toBe(true);
    expect(await restarted.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(true);
    expect(await restarted.pickAnswererModel()).toBe("google/gemini-4-hydrogen");
    expect(await restarted.pickAiModels()).toEqual({ guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-4-hydrogen" });
    expect(await restarted.status("1.2.3.4")).toEqual({ available: true, gamesLeft: 20, humanAvailable: true, humanGamesLeft: 20 });

    expect(await restarted.claimGame("1.2.3.4", "h1", { holdSlot: false, models: ["google/gemini-4-hydrogen"] })).toEqual({ ok: true });
    expect(await restarted.status("1.2.3.4")).toEqual({ available: true, gamesLeft: 19, humanAvailable: true, humanGamesLeft: 19 });

    await restarted.addCost(2.0, "google/gemini-4-hydrogen");
    await restarted.addCost(3.0, "anthropic/claude-haiku-5.5");
    const restarted2 = new SplitCaps(kv, undefined, () => now);
    // All three models are exhausted.
    expect(await restarted2.pickAnswererModel()).toBeNull();
    expect(await restarted2.pickGuesserModel()).toBeNull();
    expect(await restarted2.pickAiModels()).toBeNull();
    expect(await restarted2.status("1.2.3.4")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });

    // Day rollover resets spentByModel along with spent.
    now += 2 * 3600_000;
    expect(await restarted2.pickAnswererModel()).toBe("anthropic/claude-opus-5.5");
    expect(await restarted2.pickAiModels()).toEqual({ guesser: "google/gemini-4-hydrogen", answerer: "anthropic/claude-opus-5.5" });
    expect(await restarted2.status("1.2.3.4")).toEqual({ available: true, gamesLeft: 20, humanAvailable: true, humanGamesLeft: 20 });
  });

  it("circuit breaker: a key failure skips the model until UTC midnight, an outage for the cooldown, and both survive a restart", async () => {
    let now = Date.UTC(2026, 10, 27, 20);
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, undefined, () => now);

    await caps.markModelUnavailable("anthropic/claude-opus-5.5", "key");
    await caps.markModelUnavailable("anthropic/claude-haiku-5.5", "key");
    await caps.markModelUnavailable("google/gemini-4-hydrogen", "outage");
    expect(await caps.modelUsable("anthropic/claude-haiku-5.5")).toBe(false);
    // Budget is untouched; only the breaker skips them.
    expect(await caps.modelBudgetLeft("anthropic/claude-haiku-5.5")).toBe(true);

    const restarted = new SplitCaps(kv, undefined, () => now);
    // No answerer or guesser left while all three are tripped.
    expect(await restarted.pickAnswererModel()).toBeNull();
    expect(await restarted.pickGuesserModel()).toBeNull();
    expect(await restarted.status("1.2.3.4")).toEqual({ available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 });
    expect(await restarted.claimGame("1.2.3.4", "g", { models: ["google/gemini-4-hydrogen", "anthropic/claude-opus-5.5"] })).toEqual({ error: "daily_budget" });

    // The outage cools down; the dead keys stay out for the rest of the day.
    now += OUTAGE_COOLDOWN_MS;
    expect(await restarted.pickAiModels()).toEqual({ guesser: "google/gemini-4-hydrogen", answerer: "google/gemini-4-hydrogen" });
    expect(await restarted.modelUsable("anthropic/claude-opus-5.5")).toBe(false);
    expect(await restarted.modelUsable("anthropic/claude-haiku-5.5")).toBe(false);

    now = Date.UTC(2026, 10, 28, 0, 0, 1);
    expect(await restarted.pickAnswererModel()).toBe("anthropic/claude-opus-5.5");
    expect(await restarted.modelUsable("anthropic/claude-opus-5.5")).toBe(true);
    expect(await restarted.modelUsable("anthropic/claude-haiku-5.5")).toBe(true);
  });

  it("in-memory Caps trips and recovers the same way", () => {
    let now = Date.UTC(2026, 10, 27, 12);
    const caps = new Caps(undefined, () => now);
    caps.markModelUnavailable("google/gemini-4-hydrogen", "outage");
    expect(caps.pickGuesserModel()).toBe("anthropic/claude-opus-5.5");
    now += OUTAGE_COOLDOWN_MS - 1;
    expect(caps.modelUsable("google/gemini-4-hydrogen")).toBe(false);
    now += 1;
    expect(caps.pickGuesserModel()).toBe("google/gemini-4-hydrogen");
  });

  it("tracks the last 50 started games across AI/human modes, restarts, and UTC rollover without storing IPs", async () => {
    let now = Date.UTC(2026, 10, 27, 23, 0, 0);
    const kv = new MemoryKV();
    const caps = new SplitCaps(kv, { ...limits, gamesPerVisitor: 100, maxConcurrentFreeGames: 100 }, () => now);
    const mem = new Caps({ ...limits, gamesPerVisitor: 100, maxConcurrentFreeGames: 100 }, () => now);

    for (let i = 0; i < MAX_RECENT_GAMES + 7; i++) {
      now += 1000;
      const isHuman = i % 2 === 1;
      const opts = {
        holdSlot: !isHuman,
        recent: {
          mode: isHuman ? ("human" as const) : ("ai" as const),
          category: "place" as const,
          guesser: isHuman ? "human" : "google/gemini-4-hydrogen",
          answerer: "anthropic/claude-haiku-5.5",
        },
      };
      expect(await caps.claimGame("203.0.113.5", `g-${i}`, opts)).toEqual({ ok: true });
      expect(mem.claimGame("203.0.113.5", `g-${i}`, opts)).toEqual({ ok: true });
    }

    // Bounded to MAX_RECENT_GAMES, newest first, oldest 7 pruned.
    const recentSplit = await caps.recentGames();
    const recentMem = mem.recentGames();
    expect(recentSplit).toHaveLength(MAX_RECENT_GAMES);
    expect(recentSplit).toEqual(recentMem);
    expect(recentSplit[0]).toMatchObject({ id: `g-${MAX_RECENT_GAMES + 6}`, mode: "ai", category: "place" });
    expect(recentSplit.at(-1)?.id).toBe("g-7");

    // Survives cold DO restart and UTC midnight rollover, while visitor keys wipe.
    const restarted = new SplitCaps(kv, { ...limits, gamesPerVisitor: 100, maxConcurrentFreeGames: 100 }, () => now);
    expect((await restarted.recentGames()).map((r) => r.id)).toEqual(recentSplit.map((r) => r.id));

    now = Date.UTC(2026, 10, 28, 0, 5, 0);
    expect(await restarted.status("203.0.113.5")).toMatchObject({ gamesLeft: 100 });
    expect((await restarted.recentGames()).map((r) => r.id)).toEqual(recentSplit.map((r) => r.id));

    // Caps snapshot round-trips recent games too.
    const restored = new Caps(undefined, () => now).restore(JSON.parse(JSON.stringify(mem.snapshot())));
    expect(restored.recentGames().map((r) => r.id)).toEqual(recentMem.map((r) => r.id));

    // Zero raw IP addresses persisted in meta/recent.
    expect(JSON.stringify([...kv.data.entries()])).not.toContain("203.0.113.5");
  });
});
