import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// iOS Safari inflates text inside wide boxes unless text-size-adjust is pinned.
// Guard the html rule so a future CSS edit doesn't silently drop it.
describe("styles.css text-size-adjust", () => {
  const css = readFileSync(resolve(__dirname, "../web/src/styles.css"), "utf8");
  const htmlRule = css.match(/^html\s*\{([^}]*)\}/m)?.[1] ?? "";

  it("pins -webkit-text-size-adjust to 100% on html", () => {
    expect(htmlRule).toMatch(/-webkit-text-size-adjust:\s*100%\s*;/);
  });

  it("pins text-size-adjust to 100% on html", () => {
    expect(htmlRule).toMatch(/(^|[^-])text-size-adjust:\s*100%\s*;/);
  });
});
