import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EndCard, ReportError, Turn, WatchHeader, reportTurnLabel } from "../web/src/convo";
import { turnViews, watchLabels } from "../web/src/lib/watch";
import type { GameResult, GuessEvent, QuestionEvent } from "../src/engine/types";

describe("RetryNote copy", () => {
  it("renders provider-neutral retry text for both guesser and answerer", () => {
    const guesserHtml = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 1, kind: "question", text: null, answer: null, pending: "question", retrying: true },
      }),
    );
    const answererHtml = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 1, kind: "question", text: "Is it alive?", answer: null, pending: "answer", retrying: true },
      }),
    );

    expect(guesserHtml).toContain("Model is busy, trying again…");
    expect(guesserHtml).not.toContain("OpenRouter");
    expect(answererHtml).toContain("Model is busy, trying again…");
    expect(answererHtml).not.toContain("OpenRouter");
  });
});

describe("ReportError", () => {
  it("renders standalone as a quiet footer trigger without paired game controls", () => {
    const standalone = renderToStaticMarkup(createElement(ReportError, { gameId: "g1", turns: [] }));
    expect(standalone).toContain("Report an error");
    expect(standalone).toContain('class="report-link"');
    expect(standalone).not.toContain("watch-actions");
    expect(standalone).not.toContain("Give up");
  });

  it("formats You-mode turns verbatim and AI-mode guesses as plain 'Is it …?' with No/Correct badges", () => {
    expect(reportTurnLabel({ turn: 4, kind: "guess", text: "Jane Austen", answer: "correct", verbatim: true })).toBe("4 · Jane Austen → ✓ Correct");
    expect(reportTurnLabel({ turn: 4, kind: "guess", text: "Is it Jane Austen?", answer: "correct", verbatim: true })).toBe("4 · Is it Jane Austen? → ✓ Correct");
    expect(reportTurnLabel({ turn: 2, kind: "question", text: "Cat", answer: "no", verbatim: true })).toBe("2 · Cat → No");
    expect(reportTurnLabel({ turn: 5, kind: "guess", text: "Paris", answer: "no" })).toBe("5 · Is it Paris? → No");
    expect(reportTurnLabel({ turn: 6, kind: "guess", text: "Eiffel Tower", answer: "correct" })).toBe("6 · Is it Eiffel Tower? → ✓ Correct");
  });
});

describe("Turn verbatim vs AI guess formatting", () => {
  it("renders You-mode winning guesses in plain bubbles verbatim without rewriting into 'Is it …?'", () => {
    const bareWin = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 4, kind: "guess", text: "Jane Austen", answer: "correct", verbatim: true },
      }),
    );
    expect(bareWin).toContain('<div class="q-bubble">Jane Austen</div>');
    expect(bareWin).not.toContain("q-bubble guess");
    expect(bareWin).toContain("✓ Correct");
    expect(bareWin).not.toContain("Is it ");

    const wrappedWin = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 5, kind: "guess", text: "Is it Alexander the Great?", answer: "correct", verbatim: true },
      }),
    );
    expect(wrappedWin).toContain('<div class="q-bubble">Is it Alexander the Great?</div>');
    expect(wrappedWin).not.toContain("<b>");
  });

  it("renders AI-mode guesses in plain bubbles without bolding, with No on wrong guesses and ✓ Correct on wins", () => {
    const wrongEvents: GuessEvent[] = [{ type: "guess", turn: 3, guess: "Big Ben", correct: false, method: "jev" }];
    const [wrongTurn] = turnViews(wrongEvents);
    const aiWrong = renderToStaticMarkup(createElement(Turn, { t: wrongTurn! }));
    expect(aiWrong).toContain('<div class="q-bubble">Is it Big Ben?</div>');
    expect(aiWrong).not.toContain("q-bubble guess");
    expect(aiWrong).not.toContain("<b>");
    expect(aiWrong).toContain('class="ans ans-no pop">No</div>');
    expect(aiWrong).not.toContain("Wrong");
    expect(aiWrong).not.toContain("✗");

    const winEvents: GuessEvent[] = [{ type: "guess", turn: 4, guess: "Eiffel Tower", correct: true, method: "alias" }];
    const [winTurn] = turnViews(winEvents);
    const aiWin = renderToStaticMarkup(createElement(Turn, { t: winTurn! }));
    expect(aiWin).toContain('<div class="q-bubble">Is it Eiffel Tower?</div>');
    expect(aiWin).not.toContain("q-bubble guess");
    expect(aiWin).not.toContain("<b>");
    expect(aiWin).toContain('class="ans ans-correct pop">✓ Correct</div>');
  });

  it("renders uniform purple strip cells and no wrong-guess counter in WatchHeader", () => {
    const q1: QuestionEvent = {
      type: "question",
      turn: 1,
      question: "Is it in Europe?",
      answer: "yes",
      reason: "",
      rejectedReplies: [],
      commands: [],
      cited: [],
      citedUnseen: [],
    };
    const g2: GuessEvent = { type: "guess", turn: 2, guess: "Big Ben", correct: false, method: "jev" };
    const g3: GuessEvent = { type: "guess", turn: 3, guess: "Eiffel Tower", correct: true, method: "alias" };
    const turns = turnViews([q1, g2, g3]);
    const headHtml = renderToStaticMarkup(
      createElement(WatchHeader, {
        guesser: { label: "Guesser" },
        answerer: { label: "Answerer" },
        turns,
        result: { outcome: "won", turnsUsed: 3 } as GameResult,
        secret: null,
      }),
    );
    expect(headHtml).toContain('class="cell c-used" data-cell="used">2</div>');
    expect(headHtml).toContain('class="cell c-hit" data-cell="hit">✓</div>');
    expect(headHtml).not.toContain("c-miss");
    expect(headHtml).not.toContain("✗");
    expect(headHtml).not.toContain("wrong");
    expect(headHtml).toContain("Got it in 3");

    const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
    expect(css).not.toContain(".q-bubble.guess");
    expect(css).not.toContain(".cell.c-miss");
    expect(css).not.toContain(".ans-wrong");
    expect(css).not.toContain(".wh-status .x");
  });
});

describe("WatchHeader & EndCard model labels", () => {
  it("renders Guesser / You and Answerer / real model in Me mode, even for auto games", () => {
    const labels = watchLabels({ guesser: "human", answerer: "anthropic/claude-haiku-5.5", isHuman: true, answererAuto: true });
    const html = renderToStaticMarkup(
      createElement(WatchHeader, { guesser: labels.guesser, answerer: labels.answerer, turns: [], result: null, secret: null }),
    );
    expect(html).toContain('<div class="wh-role">Guesser</div><div class="wh-model">You</div>');
    expect(html).toContain('<div class="wh-role">Answerer</div><div class="wh-model">Claude Haiku 5.5</div>');
    expect(html).not.toContain("Auto");
  });

  it("renders role + real model names and '<Model> looks back' in AI mode, even for auto games", () => {
    const labels = watchLabels({
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-opus-5.5",
      guesserAuto: true,
      answererAuto: true,
    });
    const headHtml = renderToStaticMarkup(
      createElement(WatchHeader, { guesser: labels.guesser, answerer: labels.answerer, turns: [], result: null, secret: null }),
    );
    expect(headHtml).toContain('<div class="wh-role">Guesser</div><div class="wh-model">Gemini 4 Hydrogen</div>');
    expect(headHtml).toContain('<div class="wh-role">Answerer</div><div class="wh-model">Claude Opus 5.5</div>');
    expect(headHtml).not.toContain("Auto");

    const endHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
        recap: { heading: labels.recapHeading, text: "Geography narrowed it down." },
      }),
    );
    expect(endHtml).toContain("Gemini 4 Hydrogen looks back");
    expect(endHtml).not.toContain("Auto");
  });

  it("falls back to single-line labels without Auto for legacy in-flight 'auto' start events", () => {
    const meLabels = watchLabels({ guesser: "human", answerer: "auto", isHuman: true });
    const meHtml = renderToStaticMarkup(
      createElement(WatchHeader, { guesser: meLabels.guesser, answerer: meLabels.answerer, turns: [], result: null, secret: null }),
    );
    expect(meHtml).toContain('<div class="wh-model">You</div>');
    expect(meHtml).toContain('<div class="wh-model">AI</div>');
    expect(meHtml).not.toContain("wh-role");
    expect(meHtml).not.toContain("Auto");

    const aiLabels = watchLabels({ guesser: "auto", answerer: "auto" });
    const aiHtml = renderToStaticMarkup(
      createElement(WatchHeader, { guesser: aiLabels.guesser, answerer: aiLabels.answerer, turns: [], result: null, secret: null }),
    );
    expect(aiHtml).toContain('<div class="wh-model">Guesser</div>');
    expect(aiHtml).toContain('<div class="wh-model">Answerer</div>');
    expect(aiHtml).not.toContain("wh-role");
    expect(aiHtml).not.toContain("Auto");

    const endHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
        recap: { heading: aiLabels.recapHeading, text: "Geography narrowed it down." },
      }),
    );
    expect(endHtml).toContain("Guesser looks back");
    expect(endHtml).not.toContain("Auto");
  });
});

describe("Boxed header counter & unframed thought icon", () => {
  it("shows prominent plural and singular questions left counts in WatchHeader", () => {
    const fiveDone = Array.from({ length: 5 }, (_, i) => ({
      turn: i + 1,
      kind: "question" as const,
      text: `Q${i + 1}?`,
      answer: "yes" as const,
    }));
    const html15 = renderToStaticMarkup(
      createElement(WatchHeader, {
        guesser: { label: "You" },
        answerer: { label: "AI" },
        turns: fiveDone,
        result: null,
        secret: null,
      }),
    );
    expect(html15.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toContain("15 questions left");

    const nineteenDone = Array.from({ length: 19 }, (_, i) => ({
      turn: i + 1,
      kind: "question" as const,
      text: `Q${i + 1}?`,
      answer: "no" as const,
    }));
    const html1 = renderToStaticMarkup(
      createElement(WatchHeader, {
        guesser: { label: "You" },
        answerer: { label: "AI" },
        turns: nineteenDone,
        result: null,
        secret: null,
      }),
    );
    expect(html1.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toContain("1 question left");
  });

  it("renders an unframed outline thought bubble SVG (no emoji cloud) and never renders evidence without note", () => {
    const html = renderToStaticMarkup(
      createElement(Turn, {
        t: {
          turn: 1,
          kind: "question",
          text: "Is it in Europe?",
          answer: "yes",
          thinking: "**Location**\nEurope narrows it down.",
        },
      }),
    );
    expect(html).toContain('aria-label="Guesser&#x27;s thinking"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("<svg");
    expect(html).toContain("think-icon");
    expect(html).not.toContain("💭");
    expect(html).not.toContain("info-btn");
    expect(html).not.toContain("From the article");
  });
});
