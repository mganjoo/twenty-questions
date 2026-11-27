import { describe, expect, it } from "vitest";
import { JevJudge, aliasMatch, classifyCategory } from "../src/engine/judge";
import type { JevClient, JevQuestion } from "../src/engine/jev";
import { emptyUsage } from "../src/engine/types";

const target = { title: "Ibn Battuta", redirects: ["Ibn Battutah", "Ibn Batuta"], category: "real people" as const };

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

describe("classifyCategory", () => {
  it("rejects things outside the supported categories", async () => {
    const pick = (choice: string) => fakeJev(() => ({ category: { type: "choice", choice, confidence: 0.9, probabilities: {} } })).jev;
    expect((await classifyCategory(pick("cities"), "Paris", "")).category).toBe("cities");
    expect((await classifyCategory(pick("unsupported"), "Photosynthesis", "")).category).toBeNull();
  });
});
