import { describe, expect, it, vi } from "vitest";
import {
  COACHING_SYSTEM,
  COACHING_TIMEOUT_MS,
  MAX_COACHING_CHARS,
  cleanCoaching,
  coachingRequest,
  wantsCoaching,
  writeCoaching,
  type CoachingHuman,
} from "../src/engine/coaching";
import type { ChatClient, ChatRequest } from "../src/engine/chat";
import { emptyUsage, type GameEvent, type GameResult, type GuessEvent, type QuestionEvent } from "../src/engine/types";
import { reply } from "./helpers";

const q = (turn: number, question: string, answer: QuestionEvent["answer"] = "yes"): QuestionEvent => ({
  type: "question",
  turn,
  question,
  answer,
  reason: "From article [L1].",
  rejectedReplies: [],
  commands: [],
  cited: [1],
  citedUnseen: [],
});

const g = (turn: number, guess: string, correct: boolean): GuessEvent => ({
  type: "guess",
  turn,
  guess,
  correct,
  method: "alias",
});

const target = { id: "Eiffel Tower", title: "Eiffel Tower", category: "place" as const, revid: 42 };

const makeAiResult = (overrides: Partial<GameResult> = {}): GameResult => ({
  id: "ai-1",
  target,
  guesser: "google/gemini-4-hydrogen",
  answerer: "anthropic/claude-haiku-5.5",
  revealCategory: true,
  outcome: "won",
  turnsUsed: 3,
  events: [q(1, "Is it in Europe?", "yes"), q(2, "Is it a landmark?", "yes"), g(3, "Eiffel Tower", true)],
  usage: { guesser: emptyUsage(), answerer: emptyUsage(), judge: emptyUsage() },
  durationMs: 5_000,
  startedAt: "2026-12-05T12:00:00.000Z",
  ...overrides,
});

const makeHuman = (overrides: Partial<CoachingHuman> = {}): CoachingHuman => ({
  target,
  outcome: "won",
  turnsUsed: 5,
  events: [
    q(1, "Is it in Europe?", "yes"),
    q(2, "Is it a city?", "no"),
    g(3, "Colosseum", false),
    q(4, "Is it in France?", "yes"),
    g(5, "Eiffel Tower", true),
  ],
  ...overrides,
});

describe("wantsCoaching", () => {
  const oneQuestion: GameEvent[] = [q(1, "Is it in Europe?")];
  const oneGuess: GameEvent[] = [g(1, "Eiffel Tower", true)];

  it("is true for won/lost AI games when the human made at least one move", () => {
    expect(wantsCoaching({ outcome: "won" }, oneQuestion)).toBe(true);
    expect(wantsCoaching({ outcome: "lost" }, oneGuess)).toBe(true);
    expect(wantsCoaching({ outcome: "won" }, [{ type: "nudge", text: "ask" }, ...oneQuestion])).toBe(true);
  });

  it("is false for error/forfeit AI games", () => {
    expect(wantsCoaching({ outcome: "error" }, oneQuestion)).toBe(false);
    expect(wantsCoaching({ outcome: "forfeit" }, oneQuestion)).toBe(false);
  });

  it("skips 0-turn human games (missing, empty, or nudge-only humanEvents)", () => {
    expect(wantsCoaching({ outcome: "won" }, undefined)).toBe(false);
    expect(wantsCoaching({ outcome: "won" }, [])).toBe(false);
    expect(wantsCoaching({ outcome: "lost" }, [{ type: "nudge", text: "try again" }])).toBe(false);
  });
});

describe("coachingRequest", () => {
  it("formats secret, category, outcomes, and both transcripts while skipping nudges", () => {
    const human = makeHuman({
      events: [
        { type: "nudge", text: "ignored" },
        q(1, "Is it in Europe?", "yes"),
        g(2, "Big Ben", false),
        g(3, "Eiffel Tower", true),
      ],
      turnsUsed: 3,
    });
    const ai = makeAiResult({
      events: [
        q(1, "Is it in Asia?", "no"),
        { type: "nudge", text: "also ignored" },
        q(2, "Is it in France?", "yes"),
        g(3, "Eiffel Tower", true),
      ],
    });

    const text = coachingRequest(human, ai);
    expect(text).toContain("Secret: Eiffel Tower (category: place)");
    expect(text).toContain("Your game: Won in 3 turns.");
    expect(text).toContain("1. Asked: Is it in Europe? Answer: Yes");
    expect(text).toContain("2. Guessed: Big Ben. Wrong.");
    expect(text).toContain("3. Guessed: Eiffel Tower. Correct.");
    expect(text).toContain("AI's game: Won in 3 turns.");
    expect(text).toContain("1. Asked: Is it in Asia? Answer: No");
    expect(text).not.toContain("ignored");
  });

  it("formats gave-up and ran-out-of-turns outcomes clearly", () => {
    const gaveUp = coachingRequest(
      makeHuman({ outcome: "forfeit", reason: "gave up", turnsUsed: 1, events: [q(1, "Is it old?", "no")] }),
      makeAiResult({ outcome: "lost", turnsUsed: 20 }),
    );
    expect(gaveUp).toContain("Your game: Gave up after 1 turn.");
    expect(gaveUp).toContain("AI's game: Ran out of turns (20 turns).");
  });
});

describe("cleanCoaching", () => {
  it("trims whitespace and enforces length and refusal guards", () => {
    expect(cleanCoaching("  Nice split on turn 1.\n\nWait a bit before guessing.  ")).toBe(
      "Nice split on turn 1.\n\nWait a bit before guessing.",
    );
    expect(cleanCoaching("")).toBeNull();
    expect(cleanCoaching("   \n\t  ")).toBeNull();
    expect(cleanCoaching(null)).toBeNull();
    expect(cleanCoaching(undefined)).toBeNull();
    expect(cleanCoaching("x".repeat(MAX_COACHING_CHARS))).toHaveLength(MAX_COACHING_CHARS);
    expect(cleanCoaching("x".repeat(MAX_COACHING_CHARS + 1))).toBeNull();

    for (const refusal of [
      "I'm sorry, I can't compare those games.",
      "Sorry, I cannot help with that.",
      "I can't do this.",
      "I cannot fulfill that request.",
      "I am unable to provide feedback.",
      "I'm unable to help.",
      "As an AI language model, I think...",
    ]) {
      expect(cleanCoaching(refusal), refusal).toBeNull();
    }
  });
});

describe("writeCoaching", () => {
  it("sends COACHING_SYSTEM and coachingRequest and returns cleaned text and usage", async () => {
    const seen: ChatRequest[] = [];
    const client: ChatClient = {
      async chat(req) {
        seen.push(structuredClone(req));
        return reply("  Your turn 1 Europe split worked fast.\n\nHolding off on Colosseum on turn 3 saves turns.  ", undefined, 0.004);
      },
    };
    const out = await writeCoaching(client, "google/gemini-4-hydrogen", makeHuman(), makeAiResult());
    expect(out.text).toBe("Your turn 1 Europe split worked fast.\n\nHolding off on Colosseum on turn 3 saves turns.");
    expect(out.usage).toMatchObject({ calls: 1, cost: 0.004 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.model).toBe("google/gemini-4-hydrogen");
    expect(seen[0]!.reasoningEffort).toBe("low");
    expect(seen[0]!.messages[0]).toEqual({ role: "system", content: COACHING_SYSTEM });
    expect(seen[0]!.messages[1]!.content).toContain("Secret: Eiffel Tower (category: place)");
    expect(COACHING_TIMEOUT_MS).toBe(20_000);
  });

  it("returns { text: null } on error or timeout without throwing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failing: ChatClient = {
        async chat() {
          throw new Error("502 upstream");
        },
      };
      expect(await writeCoaching(failing, "google/gemini-4-hydrogen", makeHuman(), makeAiResult())).toEqual({ text: null });

      const hanging: ChatClient = {
        async chat() {
          return new Promise(() => {});
        },
      };
      expect(await writeCoaching(hanging, "google/gemini-4-hydrogen", makeHuman(), makeAiResult(), undefined, 15)).toEqual({ text: null });

      const refusing: ChatClient = {
        async chat() {
          return reply("As an AI, I cannot judge.", undefined, 0.002);
        },
      };
      expect(await writeCoaching(refusing, "google/gemini-4-hydrogen", makeHuman(), makeAiResult())).toMatchObject({
        text: null,
        usage: { cost: 0.002 },
      });
    } finally {
      warn.mockRestore();
    }
  });
});
