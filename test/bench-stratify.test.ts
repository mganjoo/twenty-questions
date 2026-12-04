import { describe, expect, it } from "vitest";
import { describeSample, stratify } from "../src/bench/stratify";
import { CATEGORIES, type Target } from "../src/engine/types";

type T = Pick<Target, "id" | "category" | "tier">;
const TIERS = ["easy", "medium", "hard"] as const;

// 4 targets per (category, tier): 72 in all, listed in a scrambled order.
const pool: T[] = CATEGORIES.flatMap((category) =>
  TIERS.flatMap((tier) => [3, 1, 2, 0].map((i) => ({ id: `${category.replace(" ", "-")}-${tier}-${i}`, category, tier }))),
);

const countBy = (ts: T[], f: (t: T) => string) => {
  const m: Record<string, number> = {};
  for (const t of ts) m[f(t)] = (m[f(t)] ?? 0) + 1;
  return m;
};

describe("stratify", () => {
  it("picks one target per category for n=6, spread across tiers", () => {
    const s = stratify(pool, 6);
    expect(s.map((t) => t.category)).toEqual([...CATEGORIES]);
    expect(countBy(s, (t) => t.tier!)).toEqual({ easy: 2, medium: 2, hard: 2 });
  });

  it("picks two per category for n=12 with tiers balanced overall and within each category", () => {
    const s = stratify(pool, 12);
    expect(Object.values(countBy(s, (t) => t.category))).toEqual([2, 2, 2, 2, 2, 2]);
    expect(countBy(s, (t) => t.tier!)).toEqual({ easy: 4, medium: 4, hard: 4 });
    for (const c of CATEGORIES) {
      const tiers = s.filter((t) => t.category === c).map((t) => t.tier);
      expect(new Set(tiers).size).toBe(2);
    }
  });

  it("is deterministic and independent of input order", () => {
    const a = stratify(pool, 12).map((t) => t.id);
    const b = stratify([...pool].reverse(), 12).map((t) => t.id);
    expect(a).toEqual(b);
    expect(a[0]).toBe("animal-easy-0");
  });

  it("fills remainders category by category and stops when targets run out", () => {
    expect(Object.values(countBy(stratify(pool, 8), (t) => t.category))).toEqual([2, 2, 1, 1, 1, 1]);
    const small: T[] = [
      { id: "a1", category: "animal" },
      { id: "a2", category: "animal", tier: "hard" },
      { id: "p1", category: "place" },
    ];
    expect(stratify(small, 3).map((t) => t.id)).toEqual(["a2", "p1", "a1"]);
    expect(stratify(small, 10)).toHaveLength(3);
  });

  it("treats untiered targets as their own bucket", () => {
    const mixed: T[] = [
      { id: "x1", category: "food" },
      { id: "x2", category: "food" },
      { id: "x3", category: "food", tier: "easy" },
    ];
    const s = stratify(mixed, 2);
    expect(s.map((t) => t.tier ?? null).sort()).toEqual(["easy", null]);
  });

  it("rejects non-positive or non-integer n", () => {
    expect(() => stratify(pool, 0)).toThrow(/positive integer/);
    expect(() => stratify(pool, Number("six"))).toThrow(/positive integer/);
  });

  it("describes the sample with a category/tier breakdown", () => {
    const lines = describeSample(stratify(pool, 6));
    expect(lines[0]).toMatch(/^stratified sample: 6 targets \(animal\/easy 1, creative work\/medium 1/);
    expect(lines).toHaveLength(7);
  });
});
