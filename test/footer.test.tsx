import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GITHUB_REPO_URL, SiteFooter } from "../web/src/ui";

describe("SiteFooter", () => {
  it("renders author name and GitHub repo link opening in a new tab", () => {
    const html = renderToStaticMarkup(createElement(SiteFooter));

    expect(html).toContain("<footer");
    expect(html.replace(/<[^>]+>/g, "")).toContain("Built by Milind Ganjoo");
    expect(html).toContain(`href="${GITHUB_REPO_URL}"`);
    expect(html).toContain('href="https://github.com/mganjoo/twenty-questions"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("GitHub");
    expect(html).not.toContain("<svg");
  });

  it("is mounted inside .shell in main.tsx", () => {
    const main = readFileSync(new URL("../web/src/main.tsx", import.meta.url), "utf8");
    expect(main).toContain("<SiteFooter />");
    expect(main.indexOf("</AnimatePresence>")).toBeLessThan(main.indexOf("<SiteFooter />"));
  });
});
