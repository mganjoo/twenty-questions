import { describe, expect, it } from "vitest";
import { play } from "../src/engine/game";
import type { Guesser, GuesserAction } from "../src/engine/guesser";
import { AnswerFormatError, type Answerer, type AnswerResult } from "../src/engine/answerer";
import type { Judge, Verdict } from "../src/engine/judge";
import { InfraError, ModelError } from "../src/engine/openrouter";
import type { Answer } from "../src/engine/rules";

const target = { id: "t", title: "Ibn Battuta", category: "person" as const };

class FakeGuesser implements Guesser {
  readonly inputs: string[] = [];
  constructor(private readonly actions: Array<GuesserAction | Error>) {}
  async next(input: string) {
    this.inputs.push(input);
    const a = this.actions.shift() ?? { kind: "question", text: "Is it big?" };
    if (a instanceof Error) throw a;
    return a;
  }
}

class FakeAnswerer implements Answerer {
  readonly wrongGuesses: string[] = [];
  constructor(private readonly answers: Array<Answer | Error> = []) {}
  async answer(): Promise<AnswerResult> {
    const a = this.answers.shift() ?? "no";
    if (a instanceof Error) throw a;
    return { answer: a, reason: "", rejectedReplies: [], commands: [], cited: [], citedUnseen: [] };
  }
  noteWrongGuess(g: string) {
    this.wrongGuesses.push(g);
  }
}

const judge = (correct: (g: string) => boolean | Error): Judge => ({
  async judge(g: string): Promise<Verdict> {
    const c = correct(g);
    if (c instanceof Error) throw c;
    return { correct: c, method: "alias" };
  },
});

const run = (guesser: Guesser, answerer: Answerer = new FakeAnswerer(), j = judge((g) => g === "Ibn Battuta"), revealCategory = true) =>
  play({ id: "g1", target, guesser, answerer, judge: j, guesserModel: "a/guesser", answererModel: "a/answerer", revealCategory });

const q = (text: string): GuesserAction => ({ kind: "question", text });
const g = (text: string): GuesserAction => ({ kind: "guess", text });

describe("play", () => {
  it("wins on a correct guess and counts every turn", async () => {
    const r = await run(new FakeGuesser([q("Person?"), q("Explorer?"), g("Ibn Battuta")]), new FakeAnswerer(["yes", "yes"]));
    expect(r.outcome).toBe("won");
    expect(r.turnsUsed).toBe(3);
    expect(r.events.map((e) => e.type)).toEqual(["question", "question", "guess"]);
  });

  it("loses after 20 turns", async () => {
    const r = await run(new FakeGuesser([]));
    expect(r.outcome).toBe("lost");
    expect(r.turnsUsed).toBe(20);
  });

  it("charges a turn for a wrong guess and tells the answerer about it", async () => {
    const answerer = new FakeAnswerer();
    const guesser = new FakeGuesser([g("Marco Polo"), g("Ibn Battuta")]);
    const r = await run(guesser, answerer);
    expect(r.turnsUsed).toBe(2);
    expect(answerer.wrongGuesses).toEqual(["Marco Polo"]);
    expect(guesser.inputs[1]).toBe("No, that's not it. (19 turns left.)");
  });

  it("charges a turn for an invalid question and only shows the answer word", async () => {
    const guesser = new FakeGuesser([q("Which century?")]);
    const r = await run(guesser, new FakeAnswerer(["invalid_question"]));
    expect(r.events[0]).toMatchObject({ turn: 1, answer: "invalid_question" });
    expect(guesser.inputs[1]).toBe("Invalid question. (19 turns left.)");
  });

  it("warns on the last turn", async () => {
    const guesser = new FakeGuesser([]);
    await run(guesser);
    expect(guesser.inputs[19]).toContain("last chance");
  });

  it("only reveals the category when asked to", async () => {
    const shown = new FakeGuesser([g("Ibn Battuta")]);
    const hidden = new FakeGuesser([g("Ibn Battuta")]);
    await run(shown);
    await run(hidden, undefined, undefined, false);
    expect(shown.inputs[0]).toContain("person");
    expect(hidden.inputs[0]).not.toContain("person");
  });

  it("charges a model failure to the side that caused it", async () => {
    const byGuesser = await run(new FakeGuesser([q("x"), new ModelError("refused")]));
    expect(byGuesser).toMatchObject({ outcome: "forfeit", forfeitBy: "guesser", turnsUsed: 1 });

    const byAnswerer = await run(new FakeGuesser([q("x")]), new FakeAnswerer([new AnswerFormatError("bad format")]));
    expect(byAnswerer).toMatchObject({ outcome: "forfeit", forfeitBy: "answerer", reason: "bad format" });
  });

  it("never charges infrastructure or judge failures to a player", async () => {
    const infra = await run(new FakeGuesser([new InfraError("503s")]));
    expect(infra.outcome).toBe("error");
    const judgeDown = await run(new FakeGuesser([g("Marco Polo")]), undefined, judge(() => new ModelError("jev 400")));
    expect(judgeDown.outcome).toBe("error");
    expect(judgeDown.forfeitBy).toBeUndefined();
  });

  it("persists guesserEffort on GameResult only when provided", async () => {
    const bare = await run(new FakeGuesser([g("Ibn Battuta")]));
    expect("guesserEffort" in bare).toBe(false);

    const withEffort = await play({
      id: "g2",
      target,
      guesser: new FakeGuesser([g("Ibn Battuta")]),
      answerer: new FakeAnswerer(),
      judge: judge((x) => x === "Ibn Battuta"),
      guesserModel: "a/guesser",
      guesserEffort: "high",
      answererModel: "a/answerer",
      revealCategory: true,
    });
    expect(withEffort.guesserEffort).toBe("high");
  });
});
