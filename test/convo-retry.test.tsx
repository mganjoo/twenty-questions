import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EndCard, ReportError, Turn, WatchHeader, reportTurnLabel } from "../web/src/convo";
import { watchLabels } from "../web/src/lib/watch";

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

  it("formats You-mode turns verbatim and keeps AI-mode guesses wrapped as 'Is it …?'", () => {
    expect(reportTurnLabel({ turn: 4, kind: "guess", text: "Jane Austen", answer: "correct", verbatim: true })).toBe("4 · Jane Austen → ✓ Correct");
    expect(reportTurnLabel({ turn: 4, kind: "guess", text: "Is it Jane Austen?", answer: "correct", verbatim: true })).toBe("4 · Is it Jane Austen? → ✓ Correct");
    expect(reportTurnLabel({ turn: 2, kind: "question", text: "Cat", answer: "no", verbatim: true })).toBe("2 · Cat → No");
    expect(reportTurnLabel({ turn: 5, kind: "guess", text: "Paris", answer: "wrong" })).toBe("5 · Is it Paris? → ✗ Wrong");
    expect(reportTurnLabel({ turn: 6, kind: "guess", text: "Eiffel Tower", answer: "correct" })).toBe("6 · Is it Eiffel Tower? → ✓ Correct");
  });
});

describe("Turn verbatim vs AI guess formatting", () => {
  it("renders You-mode winning guesses verbatim without rewriting into 'Is it …?'", () => {
    const bareWin = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 4, kind: "guess", text: "Jane Austen", answer: "correct", verbatim: true },
      }),
    );
    expect(bareWin).toContain('<div class="q-bubble guess ">Jane Austen</div>');
    expect(bareWin).toContain("✓ Correct");
    expect(bareWin).not.toContain("Is it ");

    const wrappedWin = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 5, kind: "guess", text: "Is it Alexander the Great?", answer: "correct", verbatim: true },
      }),
    );
    expect(wrappedWin).toContain('<div class="q-bubble guess ">Is it Alexander the Great?</div>');
    expect(wrappedWin).not.toContain("Is it <b>");
  });

  it("keeps AI-mode guesses wrapped in 'Is it <b>…</b>?' and preserves wrong/correct badges", () => {
    const aiWrong = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 3, kind: "guess", text: "Big Ben", answer: "wrong" },
      }),
    );
    expect(aiWrong).toContain('<div class="q-bubble guess ">Is it <b>Big Ben</b>?</div>');
    expect(aiWrong).toContain("✗ Wrong");

    const aiWin = renderToStaticMarkup(
      createElement(Turn, {
        t: { turn: 4, kind: "guess", text: "Eiffel Tower", answer: "correct" },
      }),
    );
    expect(aiWin).toContain('<div class="q-bubble guess ">Is it <b>Eiffel Tower</b>?</div>');
    expect(aiWin).toContain("✓ Correct");
  });
});

describe("WatchHeader & EndCard model masking", () => {
  it("renders single-line You / AI in masked Me mode with zero Auto or role clutter", () => {
    const labels = watchLabels({ guesser: "human", answerer: "anthropic/claude-haiku-5.5", isHuman: true, answererAuto: true });
    const html = renderToStaticMarkup(
      createElement(WatchHeader, { guesser: labels.guesser, answerer: labels.answerer, turns: [], result: null, secret: null }),
    );
    expect(html).toContain('<div class="wh-model">You</div>');
    expect(html).toContain('<div class="wh-model">AI</div>');
    expect(html).not.toContain("wh-role");
    expect(html).not.toContain("Auto");
    expect(html).not.toContain("Haiku");
  });

  it("renders single-line Guesser / Answerer and 'Guesser looks back' in masked AI mode", () => {
    const labels = watchLabels({
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-haiku-5.5",
      guesserAuto: true,
      answererAuto: true,
    });
    const headHtml = renderToStaticMarkup(
      createElement(WatchHeader, { guesser: labels.guesser, answerer: labels.answerer, turns: [], result: null, secret: null }),
    );
    expect(headHtml).toContain('<div class="wh-model">Guesser</div>');
    expect(headHtml).toContain('<div class="wh-model">Answerer</div>');
    expect(headHtml).not.toContain("wh-role");
    expect(headHtml).not.toContain("Auto");
    expect(headHtml).not.toContain("Gemini");
    expect(headHtml).not.toContain("Haiku");

    const endHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
        recap: { heading: labels.recapHeading, text: "Geography narrowed it down." },
      }),
    );
    expect(endHtml).toContain("Guesser looks back");
    expect(endHtml).not.toContain("Gemini");
    expect(endHtml).not.toContain("Auto");
  });

  it("preserves role + concrete model names when unmasked (benchmark replay)", () => {
    const labels = watchLabels({
      guesser: "google/gemini-4-hydrogen",
      answerer: "anthropic/claude-haiku-5.5",
      hideModels: false,
    });
    const headHtml = renderToStaticMarkup(
      createElement(WatchHeader, { guesser: labels.guesser, answerer: labels.answerer, turns: [], result: null, secret: null }),
    );
    expect(headHtml).toContain('<div class="wh-role">Guesser</div><div class="wh-model">Gemini 4 Hydrogen</div>');
    expect(headHtml).toContain('<div class="wh-role">Answerer</div><div class="wh-model">Claude Haiku 5.5</div>');

    const endHtml = renderToStaticMarkup(
      createElement(EndCard, {
        win: true,
        text: "Got it in 4",
        title: "Eiffel Tower",
        recap: { heading: labels.recapHeading, text: "Geography narrowed it down." },
      }),
    );
    expect(endHtml).toContain("Gemini 4 Hydrogen looks back");
  });
});
