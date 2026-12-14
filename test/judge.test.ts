import { describe, expect, it, vi } from "vitest";
import { CATEGORY_DEFINITIONS, JevJudge, aliasMatch, checkQuestion, classifyCategory, classifyMany, evaluateHumanTurn, formatHumanHistory, normalizeGuessCandidate } from "../src/engine/judge";
import { TypeSafeJev, type JevClient, type JevQuestion } from "../src/engine/jev";
import { InfraError } from "../src/engine/chat";
import { CATEGORIES, emptyUsage, type GameEvent } from "../src/engine/types";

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

describe("normalizeGuessCandidate", () => {
  it("strips guess wrappers, trailing punctuation, and optional articles for alias matching", () => {
    expect(normalizeGuessCandidate("Alexander the Great?")).toEqual({
      display: "Alexander the Great",
      candidate: "Alexander the Great",
      fastPathEligible: true,
    });
    expect(normalizeGuessCandidate("Is it Alexander the Great?")).toEqual({
      display: "Alexander the Great",
      candidate: "Alexander the Great",
      fastPathEligible: true,
    });
    expect(normalizeGuessCandidate("Is this Alexander the Great.")).toEqual({
      display: "Alexander the Great",
      candidate: "Alexander the Great",
      fastPathEligible: true,
    });
    expect(normalizeGuessCandidate("Are you thinking of Alexander the Great?")).toEqual({
      display: "Alexander the Great",
      candidate: "Alexander the Great",
      fastPathEligible: true,
    });
    expect(normalizeGuessCandidate("Is it a tiger?")).toEqual({
      display: "a tiger",
      candidate: "tiger",
      fastPathEligible: true,
    });
    expect(normalizeGuessCandidate("Is it the Eiffel Tower?")).toEqual({
      display: "the Eiffel Tower",
      candidate: "Eiffel Tower",
      fastPathEligible: true,
    });
    expect(normalizeGuessCandidate("Is it To Kill a Mockingbird?")).toEqual({
      display: "To Kill a Mockingbird",
      candidate: "To Kill a Mockingbird",
      fastPathEligible: true,
    });
  });

  it("blocks fast-path alias matching for relational and non-identity questions", () => {
    expect(normalizeGuessCandidate("Is it in Paris?").fastPathEligible).toBe(false);
    expect(normalizeGuessCandidate("Was it painted by Da Vinci?").fastPathEligible).toBe(false);
    expect(normalizeGuessCandidate("Is it made of chocolate?").fastPathEligible).toBe(false);
    expect(normalizeGuessCandidate("Does it live in Africa?").fastPathEligible).toBe(false);
  });
});

describe("evaluateHumanTurn", () => {
  const alex = {
    title: "Alexander the Great",
    redirects: ["Alexander III of Macedon"],
    category: "person" as const,
    themes: ["ancient Greece / Macedon", "king / military conqueror"],
  };
  const tiger = { title: "Tiger", redirects: [], category: "animal" as const, themes: ["largest big cat", "orange coat with black stripes"] };
  const eiffel = { title: "Eiffel Tower", redirects: ["Tour Eiffel"], category: "place" as const, themes: ["wrought-iron lattice tower", "Paris, France"] };
  const paris = { title: "Paris", redirects: [], category: "place" as const, themes: ["capital of France", "Seine River"] };

  it("fast-paths exact/redirect alias matches across natural guess phrasings without calling Jev", async () => {
    const { jev, calls } = fakeJev(() => ({}));
    expect(await evaluateHumanTurn(jev, alex, "King of Macedon.", [], "Alexander the Great?")).toEqual({
      kind: "guess",
      guess: "Alexander the Great",
      correct: true,
      method: "alias",
    });
    expect(await evaluateHumanTurn(jev, alex, "King of Macedon.", [], "Is it Alexander the Great?")).toEqual({
      kind: "guess",
      guess: "Alexander the Great",
      correct: true,
      method: "alias",
    });
    expect(await evaluateHumanTurn(jev, tiger, "Big cat.", [], "Is it a tiger?")).toEqual({
      kind: "guess",
      guess: "a tiger",
      correct: true,
      method: "alias",
    });
    expect(await evaluateHumanTurn(jev, eiffel, "Tower in Paris.", [], "Is it the Eiffel Tower?")).toEqual({
      kind: "guess",
      guess: "the Eiffel Tower",
      correct: true,
      method: "alias",
    });
    expect(calls).toHaveLength(0);
  });

  it("never fast-paths relational questions even when they contain the target name", async () => {
    const { jev, calls } = fakeJev(() => ({
      is_guess: { type: "noul", noul: 0.04 },
      same: { type: "noul", noul: 0.95 },
    }));
    const res = await evaluateHumanTurn(jev, paris, "Capital of France.", [], "Is it in Paris?");
    expect(calls).toHaveLength(1);
    expect(res.kind).toBe("question");

    const davinci = { title: "Leonardo da Vinci", redirects: ["Da Vinci"], category: "person" as const, themes: ["Italian Renaissance polymath", "Mona Lisa"] };
    const res2 = await evaluateHumanTurn(jev, davinci, "Italian polymath.", [], "Was it painted by Da Vinci?");
    expect(calls).toHaveLength(2);
    expect(res2.kind).toBe("question");
  });

  it("evaluates all four (is_guess, same) routing combinations in a single Jev call", async () => {
    const run = (isGuess: number, same: number, input = "Alexander", history: GameEvent[] = []) => {
      const { jev, calls } = fakeJev(() => ({
        is_guess: { type: "noul", noul: isGuess },
        same: { type: "noul", noul: same },
      }));
      return evaluateHumanTurn(jev, alex, "King of Macedon.", history, input).then((res) => ({ res, calls }));
    };

    // is_guess=true & same>=0.8 -> winning GuessEvent
    const win = await run(0.95, 0.88, "Is it Alexander?");
    expect(win.calls).toHaveLength(1);
    expect(win.res).toMatchObject({ kind: "guess", guess: "Alexander", correct: true, method: "jev", probability: 0.88 });

    // is_guess=true & same<0.8 -> wrong GuessEvent
    const wrong = await run(0.92, 0.65, "Alexander?");
    expect(wrong.calls).toHaveLength(1);
    expect(wrong.res).toMatchObject({ kind: "guess", guess: "Alexander", correct: false, method: "jev", probability: 0.65 });

    // is_guess=false & same>=0.8 -> MUST route as question, NEVER win
    const rel = await run(0.1, 0.99, "Is it in Paris?");
    expect(rel.calls).toHaveLength(1);
    expect(rel.res.kind).toBe("question");

    // is_guess=false & same<0.8 -> normal question
    const q = await run(0.05, 0.02, "Did they live in ancient Greece?");
    expect(q.calls).toHaveLength(1);
    expect(q.res.kind).toBe("question");
  });

  it("passes category, themes, and player-visible Q&A history (empty on Turn 1, full on later turns)", async () => {
    const { jev, calls } = fakeJev(() => ({
      is_guess: { type: "noul", noul: 0.95 },
      same: { type: "noul", noul: 0.9 },
    }));

    // Turn 1: empty history
    await evaluateHumanTurn(jev, alex, "King of Macedon.", [], "Alexander");
    expect(calls[0]).toMatchObject({
      category: "person",
      target: "Alexander the Great",
      themes: ["ancient Greece / Macedon", "king / military conqueror"],
      history: [],
      player_input: "Alexander",
      candidate_guess: "Alexander",
    });

    // Later turn: includes prior Q&A + wrong guesses, excludes private answerer reasoning
    const prior: GameEvent[] = [
      {
        type: "question",
        turn: 1,
        question: "Did they live in ancient Greece?",
        answer: "yes",
        reason: "Alexander the Great was born in Pella [L1].",
        rejectedReplies: [],
        commands: [{ command: "sed -n '1p' /article.md", output: "Alexander the Great" }],
        cited: [1],
        citedUnseen: [],
      },
      { type: "guess", turn: 2, guess: "Julius Caesar", correct: false, method: "jev", probability: 0.01 },
    ];
    expect(formatHumanHistory(prior)).toEqual([
      { turn: 1, question: "Did they live in ancient Greece?", answer: "Yes" },
      { turn: 2, guess: "Julius Caesar", result: "wrong" },
    ]);
    await evaluateHumanTurn(jev, alex, "King of Macedon.", prior, "Is it Alexander?");
    expect(calls[1]).toMatchObject({
      category: "person",
      target: "Alexander the Great",
      themes: ["ancient Greece / Macedon", "king / military conqueror"],
      history: [
        { turn: 1, question: "Did they live in ancient Greece?", answer: "Yes" },
        { turn: 2, guess: "Julius Caesar", result: "wrong" },
      ],
      player_input: "Is it Alexander?",
      candidate_guess: "Alexander",
    });
    expect(JSON.stringify((calls[1] as { history: unknown }).history)).not.toContain("Pella");
  });

  it("instructs Jev to forgive obvious typos, misspellings, and transcription mistakes", async () => {
    let seenQuestions: Record<string, JevQuestion> | undefined;
    const { jev } = fakeJev((q) => {
      seenQuestions = q;
      return { is_guess: { type: "noul", noul: 0.9 }, same: { type: "noul", noul: 0.9 } };
    });
    await evaluateHumanTurn(jev, alex, "King of Macedon.", [], "alexandr");
    const isGuessCriteria = (seenQuestions!.is_guess as { criteria: Record<string, string> }).criteria.true;
    const sameCriteria = (seenQuestions!.same as { criteria: Record<string, string> }).criteria.true;
    expect(isGuessCriteria).toMatch(/typos.*misspellings.*transcription mistakes/i);
    expect(sameCriteria).toMatch(/typos.*misspellings.*transcription mistakes/i);
  });
});

describe("TypeSafeJev attempts", () => {
  it.each([
    [undefined, 5],
    [2, 2],
  ])("tries %s attempts (%i fetches) then throws InfraError", async (attempts, fetches) => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn(async () => new Response("down", { status: 503 }));
      const jev = new TypeSafeJev("key", fetchFn as unknown as typeof fetch);
      const failed = expect(jev.decide({}, {}, attempts ? { attempts } : {})).rejects.toBeInstanceOf(InfraError);
      await vi.runAllTimersAsync();
      await failed;
      expect(fetchFn).toHaveBeenCalledTimes(fetches);
    } finally {
      vi.useRealTimers();
    }
  });
});
