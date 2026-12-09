import { describe, expect, it } from "vitest";
import { MAX_TURNS, combinedScore, isLexicographicQuestion, normalizeName, parseCitations, parseReply, penalizedTurns } from "../src/engine/rules";

describe("parseReply", () => {
  it.each([
    ["Yes", "yes"],
    ["no.", "no"],
    [" Not sure!\n", "not_sure"],
    ["not sure.", "not_sure"],
    ["Invalid question.", "invalid_question"],
  ])("accepts %j", (text, answer) => {
    expect(parseReply(text).answer).toBe(answer);
  });

  it.each(["No, but you're close!", "Probably yes", "14th century", "Invalid", "Maybe", "I don't know", ""])("rejects %j", (text) => {
    expect(parseReply(text).answer).toBeNull();
  });

  it("keeps everything after the first line as the private reason", () => {
    expect(parseReply("\nNo.\nHe was human [L14].\nAlso [L20]")).toEqual({
      answer: "no",
      reason: "He was human [L14].\nAlso [L20]",
    });
  });

  it("does not let a hint ride along on the answer line", () => {
    expect(parseReply("No. It's a Moroccan traveller\nreason").answer).toBeNull();
  });
});

describe("parseCitations", () => {
  it("expands ranges in either notation", () => {
    expect(parseCitations("Born [L14]; travels [L20-L22] and L31–33.")).toEqual([14, 20, 21, 22, 31, 32, 33]);
  });

  it("caps absurd ranges", () => {
    expect(parseCitations("[L1-L99999]")).toHaveLength(201);
  });
});

describe("normalizeName", () => {
  it("ignores diacritics, case, punctuation and parenthetical qualifiers", () => {
    expect(normalizeName("Ibn Baṭṭūṭah")).toBe("ibnbattutah");
    expect(normalizeName("Mercury (planet)")).toBe("mercury");
    expect(normalizeName("A tiger")).toBe("tiger");
    expect(normalizeName("The Godfather")).toBe(normalizeName("Godfather"));
  });
});

describe("combinedScore", () => {
  it("rewards fast wins and gives nothing for losses", () => {
    expect(combinedScore(true, 3)).toBe(1);
    expect(combinedScore(true, 15)).toBeCloseTo(0.8);
    expect(combinedScore(false, 20)).toBe(0);
  });
});

describe("penalizedTurns", () => {
  it("returns turnsUsed for wins and MAX_TURNS + 1 for losses and forfeits", () => {
    expect(penalizedTurns("won", 1)).toBe(1);
    expect(penalizedTurns("won", 14)).toBe(14);
    expect(penalizedTurns("won", MAX_TURNS)).toBe(20);
    expect(penalizedTurns("lost", 20)).toBe(21);
    expect(penalizedTurns("forfeit", 3)).toBe(21);
  });
});

describe("isLexicographicQuestion", () => {
  it.each([
    "Does the title start with a letter from A to M?",
    "Does the subject's name begin with a letter in the first half of the alphabet?",
    "Does its name come before M alphabetically?",
    "Does the title start with A-L?",
    "Does the surname start with a vowel?",
    "Does its name start with 'S'?",
    "Does it start with S?",
    "Does the title contain the letter Z?",
    "Is it a one-word title?",
    "Does its name consist of two words?",
    "Does the name have more than three syllables?",
    "Is its name spelled with a K?",
    "Does it have more than 8 letters?",
    "Does its name come before M?",
  ])("flags lexicographic question %j", (q) => {
    expect(isLexicographicQuestion(q)).toBe(true);
  });

  it.each([
    "Is it a person?",
    "Is it a love letter?",
    "Did they write famous letters?",
    "Does it start with a battle scene?",
    "Did it begin in the 20th century?",
    "Is it named after a real person?",
    "Is it written in English?",
    "Does it come before World War II?",
    "Is it a word game?",
  ])("allows normal question %j", (q) => {
    expect(isLexicographicQuestion(q)).toBe(false);
  });
});
