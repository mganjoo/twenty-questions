import { ANSWERER_TIERS, GUESSER_TIERS, MODEL_DAILY_BUDGETS } from "../engine/models";
import type { TargetCategory } from "../engine/types";
import type { GameMode } from "../server/events";

export interface Limits {
  dailyBudget: number;
  gamesPerVisitor: number;
  callsPerGame: number;
  judgeCallsPerVisitor: number;
  reportsPerVisitor: number;
  maxConcurrentFreeGames?: number;
  statsCallsPerVisitor?: number;
  maxDailyJudgeCalls?: number;
  modelDailyBudgets?: Readonly<Record<string, number>>;
  answererTiers?: readonly string[];
  guesserTiers?: readonly string[];
}

export const DEFAULT_LIMITS: Required<Limits> = {
  dailyBudget: 2,
  gamesPerVisitor: 20,
  callsPerGame: 45,
  judgeCallsPerVisitor: 200,
  reportsPerVisitor: 10,
  maxConcurrentFreeGames: 4,
  statsCallsPerVisitor: 120,
  maxDailyJudgeCalls: 5000,
  modelDailyBudgets: MODEL_DAILY_BUDGETS,
  answererTiers: ANSWERER_TIERS,
  guesserTiers: GUESSER_TIERS,
};

export const MAX_RECENT_GAMES = 50;

export interface RecentGameInput {
  mode: GameMode;
  category: TargetCategory;
  guesser: string;
  answerer: string;
}

export interface RecentGame extends RecentGameInput {
  id: string;
  startedAt: string;
}

export interface ClaimGameOptions {
  holdSlot?: boolean;
  model?: string;
  models?: readonly string[];
  recent?: RecentGameInput;
}

function appendRecent(list: RecentGame[], entry: RecentGame): RecentGame[] {
  const filtered = list.filter((g) => g.id !== entry.id);
  filtered.push(entry);
  return filtered.length > MAX_RECENT_GAMES ? filtered.slice(filtered.length - MAX_RECENT_GAMES) : filtered;
}

// Free-game concurrency reservations expire after 15 minutes so a crashed runner never leaks a slot.
export const ACTIVE_GAME_TTL_MS = 15 * 60_000;

export interface CapsStatus {
  available: boolean;
  gamesLeft: number;
  humanAvailable: boolean;
  humanGamesLeft: number;
}

export interface CapsSnapshot {
  today: string;
  spent: number;
  spentByModel?: Record<string, number>;
  games: Array<[string, number]>;
  judgeCalls: Array<[string, number]>;
  // Missing in snapshots from before reports.
  reports?: Array<[string, number]>;
  // Missing in snapshots from before recent-games tracking.
  recent?: RecentGame[];
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const nextUtcMidnight = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

// Circuit breaker: a model whose site key ran dry is skipped for the rest of
// the UTC day; one that stayed unavailable is skipped for a short cooldown.
export type UnavailableReason = "key" | "outage";
export const OUTAGE_COOLDOWN_MS = 15 * 60_000;
const trippedUntil = (reason: UnavailableReason, now: number) => (reason === "key" ? nextUtcMidnight(now) : now + OUTAGE_COOLDOWN_MS);

// Expand IPv6 into 8 16-bit hextets (or null if invalid). Handles :: compression
// and IPv4-mapped tails like ::ffff:192.0.2.1.
function parseIpv6(raw: string): number[] | null {
  const s = raw.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!s.includes(":")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = tok.split(".");
        if (octets.length !== 4 || octets.some((o) => !/^\d+$/.test(o) || Number(o) > 255)) return null;
        const [a, b, c, d] = octets.map(Number);
        out.push((a! << 8) | b!, (c! << 8) | d!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

// Bucket IPv6 visitors by /64 prefix so a single host with an IPv6 /64 allocation
// cannot rotate addresses to bypass per-visitor limits. IPv4-mapped IPv6 maps to IPv4.
export function visitorBucket(ip: string): string {
  const trimmed = ip.trim();
  if (!trimmed.includes(":")) return trimmed.slice(0, 64);
  const hextets = parseIpv6(trimmed);
  if (!hextets) return trimmed.toLowerCase().slice(0, 64);
  // ::ffff:a.b.c.d -> a.b.c.d
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) {
    return `${hextets[6]! >> 8}.${hextets[6]! & 0xff}.${hextets[7]! >> 8}.${hextets[7]! & 0xff}`;
  }
  return `${hextets
    .slice(0, 4)
    .map((h) => h.toString(16))
    .join(":")}::/64`;
}

function resolvedLimits(l: Limits): Required<Limits> {
  return { ...DEFAULT_LIMITS, ...l };
}

export class Caps {
  readonly limits: Required<Limits>;
  private today = "";
  private spent = 0;
  private spentByModel = new Map<string, number>();
  private tripped = new Map<string, number>();
  private judgeTotal = 0;
  private games = new Map<string, number>();
  private judgeCalls = new Map<string, number>();
  private reports = new Map<string, number>();
  private statsCalls = new Map<string, number>();
  private active = new Map<string, number>();
  private recent: RecentGame[] = [];
  private seq = 0;

  constructor(
    limits: Limits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {
    this.limits = resolvedLimits(limits);
  }

  snapshot(): CapsSnapshot {
    return {
      today: this.today,
      spent: this.spent,
      spentByModel: Object.fromEntries(this.spentByModel),
      games: [...this.games],
      judgeCalls: [...this.judgeCalls],
      reports: [...this.reports],
      recent: this.recent.map((r) => ({ ...r })),
    };
  }

  restore(s: CapsSnapshot | undefined): this {
    if (!s) return this;
    this.today = s.today;
    this.spent = s.spent;
    this.spentByModel = new Map(Object.entries(s.spentByModel ?? {}));
    this.games = new Map(s.games);
    this.judgeCalls = new Map(s.judgeCalls);
    this.reports = new Map(s.reports ?? []);
    this.recent = (s.recent ?? []).slice(-MAX_RECENT_GAMES).map((r) => ({ ...r }));
    return this;
  }

  private roll() {
    const t = this.now();
    const d = day(t);
    if (d !== this.today) {
      this.today = d;
      this.spent = 0;
      this.spentByModel.clear();
      this.tripped.clear();
      this.judgeTotal = 0;
      this.games.clear();
      this.judgeCalls.clear();
      this.reports.clear();
      this.statsCalls.clear();
      this.active.clear();
      return;
    }
    for (const [id, at] of this.active) {
      if (t - at >= ACTIVE_GAME_TTL_MS) this.active.delete(id);
    }
  }

  private hasModelBudget(model: string): boolean {
    if (!Object.hasOwn(this.limits.modelDailyBudgets, model)) {
      return this.spent < this.limits.dailyBudget;
    }
    return (this.spentByModel.get(model) ?? 0) < this.limits.modelDailyBudgets[model]!;
  }

  private isTripped(model: string): boolean {
    const until = this.tripped.get(model);
    return until !== undefined && this.now() < until;
  }

  private usable(model: string): boolean {
    return this.hasModelBudget(model) && !this.isTripped(model);
  }

  private pickFrom(tiers: readonly string[]): string | null {
    for (const model of tiers) {
      if (this.usable(model)) return model;
    }
    return null;
  }

  private findAnswererModel(): string | null {
    return this.pickFrom(this.limits.answererTiers);
  }

  private findGuesserModel(): string | null {
    return this.pickFrom(this.limits.guesserTiers);
  }

  private findAiModels(): { guesser: string; answerer: string } | null {
    const guesser = this.findGuesserModel();
    const answerer = this.findAnswererModel();
    return guesser && answerer ? { guesser, answerer } : null;
  }

  private withinBudgetFor(opts?: ClaimGameOptions): boolean {
    if (opts?.models !== undefined) {
      return opts.models.length > 0 && opts.models.every((m) => this.usable(m));
    }
    if (opts?.model !== undefined) {
      return this.usable(opts.model);
    }
    return this.findAiModels() !== null;
  }

  status(visitor: string): CapsStatus {
    this.roll();
    const key = visitorBucket(visitor);
    const aiAvailable = this.findAiModels() !== null;
    const humanAvailable = this.findAnswererModel() !== null;
    const left = Math.max(0, this.limits.gamesPerVisitor - (this.games.get(key) ?? 0));
    return {
      available: aiAvailable,
      gamesLeft: aiAvailable ? left : 0,
      humanAvailable,
      humanGamesLeft: humanAvailable ? left : 0,
    };
  }

  claimGame(visitor: string, gameId?: string, opts?: ClaimGameOptions): { ok: true } | { error: string } {
    this.roll();
    const holdSlot = opts?.holdSlot !== false;
    if (!this.withinBudgetFor(opts)) return { error: "daily_budget" };
    if (holdSlot && this.active.size >= this.limits.maxConcurrentFreeGames) return { error: "busy" };
    const key = visitorBucket(visitor);
    const played = this.games.get(key) ?? 0;
    if (played >= this.limits.gamesPerVisitor) return { error: "visitor_limit" };
    this.games.set(key, played + 1);
    if (holdSlot) this.active.set(gameId ?? `g:${++this.seq}`, this.now());
    if (gameId && opts?.recent) {
      this.recent = appendRecent(this.recent, { id: gameId, startedAt: new Date(this.now()).toISOString(), ...opts.recent });
    }
    return { ok: true };
  }

  // Most recently started games, newest first (bounded to MAX_RECENT_GAMES).
  recentGames(): RecentGame[] {
    return this.recent.map((r) => ({ ...r })).reverse();
  }

  releaseGame(gameId: string): void {
    this.active.delete(gameId);
  }

  useJudge(visitor: string): boolean {
    this.roll();
    if (this.judgeTotal >= this.limits.maxDailyJudgeCalls) return false;
    const key = visitorBucket(visitor);
    const n = this.judgeCalls.get(key) ?? 0;
    if (n >= this.limits.judgeCallsPerVisitor) return false;
    this.judgeCalls.set(key, n + 1);
    this.judgeTotal += 1;
    return true;
  }

  useReport(visitor: string): boolean {
    this.roll();
    const key = visitorBucket(visitor);
    const n = this.reports.get(key) ?? 0;
    if (n >= this.limits.reportsPerVisitor) return false;
    this.reports.set(key, n + 1);
    return true;
  }

  useStats(visitor: string): boolean {
    this.roll();
    const key = visitorBucket(visitor);
    const n = this.statsCalls.get(key) ?? 0;
    if (n >= this.limits.statsCallsPerVisitor) return false;
    this.statsCalls.set(key, n + 1);
    return true;
  }

  addCost(dollars: number, model?: string) {
    this.roll();
    if (Number.isFinite(dollars) && dollars > 0) {
      this.spent += dollars;
      if (model) this.spentByModel.set(model, (this.spentByModel.get(model) ?? 0) + dollars);
    }
  }

  budgetLeft(): boolean {
    this.roll();
    return this.spent < this.limits.dailyBudget;
  }

  pickAnswererModel(): string | null {
    this.roll();
    return this.findAnswererModel();
  }

  pickGuesserModel(): string | null {
    this.roll();
    return this.findGuesserModel();
  }

  pickAiModels(): { guesser: string; answerer: string } | null {
    this.roll();
    return this.findAiModels();
  }

  modelBudgetLeft(model: string): boolean {
    this.roll();
    return this.hasModelBudget(model);
  }

  // Whether a game may fall back to `model` now: budget left and not tripped.
  modelUsable(model: string): boolean {
    this.roll();
    return this.usable(model);
  }

  markModelUnavailable(model: string, reason: UnavailableReason): void {
    this.roll();
    const until = trippedUntil(reason, this.now());
    this.tripped.set(model, Math.max(this.tripped.get(model) ?? 0, until));
  }
}

// Per-visitor-bucket KV storage backing for CapsStore (Durable Object).
// Stores global state (including an ephemeral daily salt) in one tiny "meta"
// row and each visitor's counters under a daily-salted SHA-256 hash key
// "v:<hash>", avoiding both raw IP persistence and the single-key DO value
// size limit (~2 MB) under rotating IPv6 traffic.
export interface CapsKV {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  deleteAll(): Promise<void>;
}

interface CapsMeta {
  today: string;
  // Ephemeral 128-bit random hex salt rotated and wiped at 00:00 UTC.
  salt?: string;
  spent: number;
  spentByModel?: Record<string, number>;
  // Model -> epoch ms until which the circuit breaker skips it.
  tripped?: Record<string, number>;
  judgeTotal?: number;
  active: Array<[string, number]>;
  // Ring buffer of the last MAX_RECENT_GAMES started games (kept across UTC rollover).
  recent?: RecentGame[];
}

interface VisitorRow {
  games: number;
  judge: number;
  reports: number;
  stats: number;
}

const META_KEY = "meta";
const MAX_CACHE_ENTRIES = 1024;
const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function randomSalt(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

async function hashBucket(salt: string, bucket: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`${salt}:${bucket}`));
  // 128 bits (32 hex chars): compact DO key with negligible daily collision risk.
  return toHex(new Uint8Array(digest, 0, 16));
}

export class SplitCaps {
  readonly limits: Required<Limits>;
  private today = "";
  private salt = "";
  private spent = 0;
  private spentByModel = new Map<string, number>();
  private tripped = new Map<string, number>();
  private judgeTotal = 0;
  private active = new Map<string, number>();
  private recent: RecentGame[] = [];
  private visitors = new Map<string, VisitorRow>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private rolling: Promise<void> | null = null;
  private seq = 0;

  constructor(
    private readonly kv: CapsKV,
    limits: Limits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {
    this.limits = resolvedLimits(limits);
  }

  private async load(): Promise<void> {
    const meta = await this.kv.get<CapsMeta>(META_KEY);
    if (meta) {
      this.today = meta.today;
      this.salt = meta.salt ?? "";
      this.spent = meta.spent;
      this.spentByModel = new Map(Object.entries(meta.spentByModel ?? {}));
      this.tripped = new Map(Object.entries(meta.tripped ?? {}));
      this.judgeTotal = meta.judgeTotal ?? 0;
      this.active = new Map(meta.active ?? []);
      this.recent = (meta.recent ?? []).slice(-MAX_RECENT_GAMES).map((r) => ({ ...r }));
      this.loaded = true;
      return;
    }
    // Migrate legacy single-key "caps" snapshot if from today.
    const legacy = await this.kv.get<CapsSnapshot>("caps");
    if (legacy && legacy.today === day(this.now())) {
      this.today = legacy.today;
      this.spent = legacy.spent;
      this.spentByModel = new Map(Object.entries(legacy.spentByModel ?? {}));
    }
    this.loaded = true;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loading) {
      this.loading = this.load().finally(() => {
        this.loading = null;
      });
    }
    await this.loading;
  }

  private async safePut(key: string, value: unknown): Promise<void> {
    try {
      await this.kv.put(key, value);
    } catch (e) {
      console.error("caps storage put failed", key, (e as Error).name);
    }
  }

  private async saveMeta(): Promise<void> {
    await this.safePut(META_KEY, {
      today: this.today,
      ...(this.salt ? { salt: this.salt } : {}),
      spent: this.spent,
      spentByModel: Object.fromEntries(this.spentByModel),
      tripped: Object.fromEntries(this.tripped),
      judgeTotal: this.judgeTotal,
      active: [...this.active],
      ...(this.recent.length ? { recent: this.recent } : {}),
    } satisfies CapsMeta);
  }

  private async resetStorage(): Promise<void> {
    try {
      await this.kv.deleteAll();
    } catch (e) {
      console.error("caps storage deleteAll failed", (e as Error).name);
    }
    await this.saveMeta();
  }

  private async roll(): Promise<void> {
    if (this.rolling) await this.rolling;
    await this.ensureLoaded();
    if (this.rolling) await this.rolling;
    const t = this.now();
    const d = day(t);
    if (d !== this.today) {
      this.today = d;
      this.salt = randomSalt();
      this.spent = 0;
      this.spentByModel.clear();
      this.tripped.clear();
      this.judgeTotal = 0;
      this.active.clear();
      this.visitors.clear();
      this.rolling = this.resetStorage().finally(() => {
        this.rolling = null;
      });
      await this.rolling;
      return;
    }
    if (!this.salt) {
      // Mid-day upgrade from pre-salt storage: preserve today's global budgets
      // and circuit-breaker state while purging any legacy plaintext IP keys.
      this.salt = randomSalt();
      this.visitors.clear();
      this.rolling = this.resetStorage().finally(() => {
        this.rolling = null;
      });
      await this.rolling;
    }
    let pruned = false;
    for (const [id, at] of this.active) {
      if (t - at >= ACTIVE_GAME_TTL_MS) {
        this.active.delete(id);
        pruned = true;
      }
    }
    if (pruned) await this.saveMeta();
  }

  private visitorKey(visitor: string): Promise<string> {
    return hashBucket(this.salt, visitorBucket(visitor));
  }

  private cacheVisitor(key: string, row: VisitorRow) {
    if (this.visitors.size >= MAX_CACHE_ENTRIES && !this.visitors.has(key)) {
      const oldest = this.visitors.keys().next().value;
      if (oldest !== undefined) this.visitors.delete(oldest);
    }
    this.visitors.set(key, row);
  }

  private async getVisitor(key: string): Promise<VisitorRow> {
    const cached = this.visitors.get(key);
    if (cached) return cached;
    const stored = await this.kv.get<Partial<VisitorRow>>(`v:${key}`);
    const row: VisitorRow = {
      games: stored?.games ?? 0,
      judge: stored?.judge ?? 0,
      reports: stored?.reports ?? 0,
      stats: stored?.stats ?? 0,
    };
    this.cacheVisitor(key, row);
    return row;
  }

  private hasModelBudget(model: string): boolean {
    if (!Object.hasOwn(this.limits.modelDailyBudgets, model)) {
      return this.spent < this.limits.dailyBudget;
    }
    return (this.spentByModel.get(model) ?? 0) < this.limits.modelDailyBudgets[model]!;
  }

  private isTripped(model: string): boolean {
    const until = this.tripped.get(model);
    return until !== undefined && this.now() < until;
  }

  private usable(model: string): boolean {
    return this.hasModelBudget(model) && !this.isTripped(model);
  }

  private pickFrom(tiers: readonly string[]): string | null {
    for (const model of tiers) {
      if (this.usable(model)) return model;
    }
    return null;
  }

  private findAnswererModel(): string | null {
    return this.pickFrom(this.limits.answererTiers);
  }

  private findGuesserModel(): string | null {
    return this.pickFrom(this.limits.guesserTiers);
  }

  private findAiModels(): { guesser: string; answerer: string } | null {
    const guesser = this.findGuesserModel();
    const answerer = this.findAnswererModel();
    return guesser && answerer ? { guesser, answerer } : null;
  }

  private withinBudgetFor(opts?: ClaimGameOptions): boolean {
    if (opts?.models !== undefined) {
      return opts.models.length > 0 && opts.models.every((m) => this.usable(m));
    }
    if (opts?.model !== undefined) {
      return this.usable(opts.model);
    }
    return this.findAiModels() !== null;
  }

  async status(visitor: string): Promise<CapsStatus> {
    await this.roll();
    const aiAvailable = this.findAiModels() !== null;
    const humanAvailable = this.findAnswererModel() !== null;
    if (!aiAvailable && !humanAvailable) {
      return { available: false, gamesLeft: 0, humanAvailable: false, humanGamesLeft: 0 };
    }
    const key = await this.visitorKey(visitor);
    const row = await this.getVisitor(key);
    const left = Math.max(0, this.limits.gamesPerVisitor - row.games);
    return {
      available: aiAvailable,
      gamesLeft: aiAvailable ? left : 0,
      humanAvailable,
      humanGamesLeft: humanAvailable ? left : 0,
    };
  }

  async claimGame(visitor: string, gameId?: string, opts?: ClaimGameOptions): Promise<{ ok: true } | { error: string }> {
    await this.roll();
    const holdSlot = opts?.holdSlot !== false;
    if (!this.withinBudgetFor(opts)) return { error: "daily_budget" };
    if (holdSlot && this.active.size >= this.limits.maxConcurrentFreeGames) return { error: "busy" };
    const key = await this.visitorKey(visitor);
    const row = await this.getVisitor(key);
    if (row.games >= this.limits.gamesPerVisitor) return { error: "visitor_limit" };
    row.games += 1;
    let dirtyMeta = false;
    if (holdSlot) {
      this.active.set(gameId ?? `g:${++this.seq}`, this.now());
      dirtyMeta = true;
    }
    if (gameId && opts?.recent) {
      this.recent = appendRecent(this.recent, { id: gameId, startedAt: new Date(this.now()).toISOString(), ...opts.recent });
      dirtyMeta = true;
    }
    if (dirtyMeta) {
      await Promise.all([this.safePut(`v:${key}`, row), this.saveMeta()]);
    } else {
      await this.safePut(`v:${key}`, row);
    }
    return { ok: true };
  }

  async recentGames(): Promise<RecentGame[]> {
    await this.ensureLoaded();
    return this.recent.map((r) => ({ ...r })).reverse();
  }

  async releaseGame(gameId: string): Promise<void> {
    await this.ensureLoaded();
    if (this.active.delete(gameId)) await this.saveMeta();
  }

  async useJudge(visitor: string): Promise<boolean> {
    await this.roll();
    if (this.judgeTotal >= this.limits.maxDailyJudgeCalls) return false;
    const key = await this.visitorKey(visitor);
    const row = await this.getVisitor(key);
    if (row.judge >= this.limits.judgeCallsPerVisitor) return false;
    row.judge += 1;
    this.judgeTotal += 1;
    await Promise.all([this.safePut(`v:${key}`, row), this.saveMeta()]);
    return true;
  }

  async useReport(visitor: string): Promise<boolean> {
    await this.roll();
    const key = await this.visitorKey(visitor);
    const row = await this.getVisitor(key);
    if (row.reports >= this.limits.reportsPerVisitor) return false;
    row.reports += 1;
    await this.safePut(`v:${key}`, row);
    return true;
  }

  async useStats(visitor: string): Promise<boolean> {
    await this.roll();
    const key = await this.visitorKey(visitor);
    const row = await this.getVisitor(key);
    if (row.stats >= this.limits.statsCallsPerVisitor) return false;
    row.stats += 1;
    await this.safePut(`v:${key}`, row);
    return true;
  }

  async budgetLeft(): Promise<boolean> {
    await this.roll();
    return this.spent < this.limits.dailyBudget;
  }

  async pickAnswererModel(): Promise<string | null> {
    await this.roll();
    return this.findAnswererModel();
  }

  async pickGuesserModel(): Promise<string | null> {
    await this.roll();
    return this.findGuesserModel();
  }

  async pickAiModels(): Promise<{ guesser: string; answerer: string } | null> {
    await this.roll();
    return this.findAiModels();
  }

  async modelBudgetLeft(model: string): Promise<boolean> {
    await this.roll();
    return this.hasModelBudget(model);
  }

  async modelUsable(model: string): Promise<boolean> {
    await this.roll();
    return this.usable(model);
  }

  async markModelUnavailable(model: string, reason: UnavailableReason): Promise<void> {
    await this.roll();
    const until = trippedUntil(reason, this.now());
    this.tripped.set(model, Math.max(this.tripped.get(model) ?? 0, until));
    await this.saveMeta();
  }

  async addCost(dollars: number, model?: string): Promise<void> {
    await this.roll();
    if (Number.isFinite(dollars) && dollars > 0) {
      this.spent += dollars;
      if (model) this.spentByModel.set(model, (this.spentByModel.get(model) ?? 0) + dollars);
      await this.saveMeta();
    }
  }
}
