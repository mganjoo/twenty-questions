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
  it("renders standalone and paired inline with a lead action (e.g. Give up)", () => {
    const standalone = renderToStaticMarkup(createElement(ReportError, { gameId: "g1", turns: [] }));
    expect(standalone).toContain("Report an error");
    expect(standalone).not.toContain("watch-actions");

    const paired = renderToStaticMarkup(
      createElement(ReportError, {
        gameId: "g1",
        turns: [],
        trail: createElement("button", { type: "button", className: "give-up-link" }, "Give up"),
      }),
    );
    expect(paired).toContain("watch-actions");
    expect(paired).toContain("Give up");
    expect(paired).toContain("Report an error");
    expect(paired.indexOf("Report an error")).toBeLessThan(paired.indexOf("Give up"));

    const confirming = renderToStaticMarkup(
      createElement(ReportError, {
        gameId: "g1",
        turns: [],
        trail: createElement("div", { className: "give-up-confirm" }, "Reveal the secret?"),
        hideTrigger: true,
      }),
    );
    expect(confirming).toContain("Reveal the secret?");
    expect(confirming).not.toContain("Report an error");
  });
});
