import { CATEGORIES, type Target } from "../engine/types";

const TIERS = ["easy", "medium", "hard", undefined] as const;

// Picks n targets spread evenly over categories (round-robin), and within each
// category over the tiers it has. Each category starts its tier rotation one step later,
// so --stratify 6 gets easy, medium and hard picks rather than six easy ones.
// Targets without a tier form their own bucket. Order inside a bucket is by id,
// so the same target set always gives the same sample.
export function stratify<T extends Pick<Target, "id" | "category" | "tier">>(targets: T[], n: number): T[] {
  if (!Number.isInteger(n) || n < 1) throw new Error(`--stratify needs a positive integer, got ${n}`);
  const coreSet = new Set<string>(CATEGORIES);
  const extra = [...new Set(targets.map((t) => t.category).filter((c) => !coreSet.has(c)))].sort((a, b) => a.localeCompare(b));
  const orderedCategories = [...CATEGORIES, ...extra];
  const queues = orderedCategories.map((category, ci) => {
    const inCat = targets.filter((t) => t.category === category).sort((a, b) => a.id.localeCompare(b.id));
    const present = TIERS.map((tier) => inCat.filter((t) => t.tier === tier)).filter((b) => b.length > 0);
    const shift = present.length ? ci % present.length : 0;
    const buckets = [...present.slice(shift), ...present.slice(0, shift)];
    const queue: T[] = [];
    for (let i = 0; queue.length < inCat.length; i++) for (const b of buckets) if (b[i]) queue.push(b[i]!);
    return queue;
  });
  const picked: T[] = [];
  for (let round = 0; picked.length < n && queues.some((q) => q.length > round); round++)
    for (const q of queues) if (q[round] && picked.length < n) picked.push(q[round]!);
  return picked;
}

export function describeSample(targets: Array<Pick<Target, "id" | "category" | "tier">>): string[] {
  const counts = new Map<string, number>();
  for (const t of targets) {
    const cat = t.category || "-";
    const key = `${cat}/${t.tier ?? "no tier"}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [
    `stratified sample: ${targets.length} targets (${[...counts].map(([k, c]) => `${k} ${c}`).join(", ")})`,
    ...targets.map((t) => `  ${t.id.padEnd(28)} ${(t.category || "-").padEnd(20)} ${t.tier ?? "-"}`),
  ];
}
