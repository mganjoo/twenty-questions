import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReportError, Turn } from "../web/src/convo";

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
});
