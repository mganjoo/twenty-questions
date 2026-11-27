import { describe, expect, it } from "vitest";
import { parseReasoning } from "../web/src/reasoning";

describe("parseReasoning", () => {
  it("turns Gemini's bold headings into titled sections", () => {
    const text =
      "**Listing Notable Figures**\n\nI've compiled a brief list of deceased female Nobel laureates in Physics.\n\nI am also working on a list of living ones.**Narrowing Down**\n\nOnly one won twice.";
    expect(parseReasoning(text)).toEqual([
      {
        title: "Listing Notable Figures",
        paragraphs: ["I've compiled a brief list of deceased female Nobel laureates in Physics.", "I am also working on a list of living ones."],
      },
      { title: "Narrowing Down", paragraphs: ["Only one won twice."] },
    ]);
  });

  it("keeps bold words inside a sentence as plain text", () => {
    expect(parseReasoning("It is **probably** a whale.")).toEqual([{ paragraphs: ["It is probably a whale."] }]);
  });

  it("handles plain text with no markdown", () => {
    expect(parseReasoning("Just thinking\nout loud.")).toEqual([{ paragraphs: ["Just thinking out loud."] }]);
  });
});
