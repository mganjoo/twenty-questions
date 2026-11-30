import { describe, expect, it } from "vitest";
import { CATEGORY_DEFINITIONS, JevJudge, aliasMatch, checkQuestion, classifyCategory, classifyMany } from "../src/engine/judge";
import type { JevClient, JevQuestion } from "../src/engine/jev";
import { CATEGORIES, emptyUsage } from "../src/engine/types";

const target = { title: "Ibn Battuta", redirects: ["Ibn Battutah", "Ibn Batuta"], category: "person" as const };

const fakeJev = (answer: (q: Record<string, JevQuestion>) => any) => {
  const calls: unknown[] = [];
  const jev: JevClient = {
    async decide(state, questions) {
      calls.push(state);
      return { answers: answer(questions), usage: { ...emptyUsage(), calls: 1, cost: 0.00001 } };
    },
  };
  return { jev, calls };
};

describe("aliasMatch", () => {
  it("matches the title and redirects loosely", () => {
    expect(aliasMatch("ibn baṭṭūṭah", target)).toBe(true);
    expect(aliasMatch("Ibn-Batuta!", target)).toBe(true);
    expect(aliasMatch("Marco Polo", target)).toBe(false);
    expect(aliasMatch("", target)).toBe(false);
  });
});

describe("JevJudge", () => {
  it("skips Jev for alias matches", async () => {
    const { jev, calls } = fakeJev(() => ({}));
    expect(await new JevJudge(jev, target).judge("Ibn Batuta")).toEqual({ correct: true, method: "alias" });
    expect(calls).toHaveLength(0);
  });

  it("needs at least 0.8 from Jev", async () => {
    const at = (p: number) => new JevJudge(fakeJev(() => ({ same: { type: "noul", noul: p } })).jev, target);
    expect(await at(0.79).judge("Abu Abdullah")).toMatchObject({ correct: false, probability: 0.79 });
    expect(await at(0.8).judge("Abu Abdullah")).toMatchObject({ correct: true, method: "jev" });
  });
});

describe("checkQuestion", () => {
  const withYes = (p: number) => fakeJev(() => ({ answerable: { type: "noul", noul: p } })).jev;

  it("only flags a question invalid when Jev is at least 0.8 sure", async () => {
    expect((await checkQuestion(withYes(0.1), "Which century?")).invalid).toBe(true);
    expect((await checkQuestion(withYes(0.2), "Which century?")).invalid).toBe(true);
    expect((await checkQuestion(withYes(0.3), "Is it old-ish?")).invalid).toBe(false);
  });
});

describe("classifyMany", () => {
  it("classifies a page of search hits in one Jev call, rejecting unsupported ones", async () => {
    const { jev, calls } = fakeJev((q) =>
      Object.fromEntries(Object.keys(q).map((k, i) => [k, { type: "choice", choice: ["place", "unsupported"][i], confidence: 1, probabilities: {} }])),
    );
    const cats = await classifyMany(jev, [
      { title: "Paris", description: "Capital of France" },
      { title: "Paris syndrome", description: "Psychological condition" },
    ]);
    expect(cats).toEqual(["place", null]);
    expect(calls).toHaveLength(1);
  });
});

describe("classifyCategory", () => {
  it("rejects things outside the supported categories", async () => {
    const pick = (choice: string) => fakeJev(() => ({ category: { type: "choice", choice, confidence: 0.9, probabilities: {} } })).jev;
    expect((await classifyCategory(pick("place"), "Paris", "")).category).toBe("place");
    expect((await classifyCategory(pick("unsupported"), "Photosynthesis", "")).category).toBeNull();
  });
});

describe("category criteria", () => {
  it("sends Jev every category's definition, and what counts as unsupported", async () => {
    const seen: Array<Record<string, JevQuestion>> = [];
    const jev = fakeJev((q) => {
      seen.push(q);
      return Object.fromEntries(Object.keys(q).map((k) => [k, { type: "choice", choice: "animal", confidence: 1, probabilities: {} }]));
    }).jev;
    await classifyCategory(jev, "Tiger", "");
    await classifyMany(jev, [{ title: "Tiger", description: "" }]);
    for (const q of seen.flatMap((s) => Object.values(s))) {
      const criteria = (q as { criteria: Record<string, string> }).criteria;
      expect(Object.keys(criteria).sort()).toEqual([...CATEGORIES, "unsupported"].sort());
      for (const c of CATEGORIES) expect(criteria[c]).toBe(CATEGORY_DEFINITIONS[c]);
      expect(criteria.animal).toContain("Not a breed");
      expect(criteria.unsupported).toMatch(/breeds, cultivars, subspecies.*objects or inventions/);
    }
    expect(seen).toHaveLength(2);
  });
});
