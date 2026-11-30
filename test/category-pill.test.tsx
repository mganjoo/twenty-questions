import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CATEGORY_COLORS, CategoryPill, OLD_CATEGORY_COLOR, categoryColor, categoryLabel } from "../web/src/ui";

describe("old stored categories", () => {
  it("keep their stored name and go grey", () => {
    expect(categoryLabel("country")).toBe("country");
    expect(categoryLabel("buildings & monuments")).toBe("building or monument");
    expect(categoryColor("country")).toBe(OLD_CATEGORY_COLOR);
    expect(categoryColor("place")).toBe(CATEGORY_COLORS.place);
  });

  it("render as a pill without crashing", () => {
    const html = renderToStaticMarkup(createElement(CategoryPill, { category: "object or invention" }));
    expect(html).toContain("object or invention");
    expect(html).toContain(OLD_CATEGORY_COLOR);
  });
});
