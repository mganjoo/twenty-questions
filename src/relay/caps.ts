export interface Limits {
  dailyBudget: number;
  gamesPerVisitor: number;
  callsPerGame: number;
  judgeCallsPerVisitor: number;
  reportsPerVisitor: number;
}

export const DEFAULT_LIMITS: Limits = { dailyBudget: 2, gamesPerVisitor: 5, callsPerGame: 45, judgeCallsPerVisitor: 400, reportsPerVisitor: 10 };

export interface CapsSnapshot {
  today: string;
  spent: number;
  games: Array<[string, number]>;
  judgeCalls: Array<[string, number]>;
  // Missing in snapshots from before reports.
  reports?: Array<[string, number]>;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class Caps {
  private today = "";
  private spent = 0;
  private games = new Map<string, number>();
  private judgeCalls = new Map<string, number>();
  private reports = new Map<string, number>();

  constructor(
    readonly limits: Limits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  snapshot(): CapsSnapshot {
    return {
      today: this.today,
      spent: this.spent,
      games: [...this.games],
      judgeCalls: [...this.judgeCalls],
      reports: [...this.reports],
    };
  }

  restore(s: CapsSnapshot | undefined): this {
    if (!s) return this;
    this.today = s.today;
    this.spent = s.spent;
    this.games = new Map(s.games);
    this.judgeCalls = new Map(s.judgeCalls);
    this.reports = new Map(s.reports ?? []);
    return this;
  }

  private roll() {
    const d = day(this.now());
    if (d !== this.today) {
      this.today = d;
      this.spent = 0;
      this.games.clear();
      this.judgeCalls.clear();
      this.reports.clear();
    }
  }

  status(visitor: string) {
    this.roll();
    const budgetLeft = this.spent < this.limits.dailyBudget;
    return { available: budgetLeft, gamesLeft: budgetLeft ? Math.max(0, this.limits.gamesPerVisitor - (this.games.get(visitor) ?? 0)) : 0 };
  }

  claimGame(visitor: string): { ok: true } | { error: string } {
    this.roll();
    if (this.spent >= this.limits.dailyBudget) return { error: "daily_budget" };
    const played = this.games.get(visitor) ?? 0;
    if (played >= this.limits.gamesPerVisitor) return { error: "visitor_limit" };
    this.games.set(visitor, played + 1);
    return { ok: true };
  }

  useJudge(visitor: string): boolean {
    this.roll();
    const n = this.judgeCalls.get(visitor) ?? 0;
    if (n >= this.limits.judgeCallsPerVisitor) return false;
    this.judgeCalls.set(visitor, n + 1);
    return true;
  }

  useReport(visitor: string): boolean {
    this.roll();
    const n = this.reports.get(visitor) ?? 0;
    if (n >= this.limits.reportsPerVisitor) return false;
    this.reports.set(visitor, n + 1);
    return true;
  }

  addCost(dollars: number) {
    this.roll();
    this.spent += dollars;
  }

  budgetLeft(): boolean {
    this.roll();
    return this.spent < this.limits.dailyBudget;
  }
}
