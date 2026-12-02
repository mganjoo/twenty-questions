// Screenshot a page of the local dev server with the system Chrome.
//   node factory/scripts/shot.mjs <url> <out.png> [--mobile] [--wait <ms>] [--click <selector>]... [--type <selector>=<text>]...
// Steps (--click/--type) run in order before the shot, so you can drive the UI to the state you want.
// For anything more involved, import { open } from this file in your own script.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { chromium } from "playwright-core";

export async function open({ mobile = false } = {}) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage(
    mobile
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
      : { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 },
  );
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  return { browser, page, errors };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [url, out, ...rest] = process.argv.slice(2);
  if (!url || !out) {
    console.error("usage: node factory/scripts/shot.mjs <url> <out.png> [--mobile] [--wait ms] [--click sel] [--type sel=text]");
    process.exit(1);
  }
  const { browser, page, errors } = await open({ mobile: rest.includes("--mobile") });
  let wait = 800;
  await page.goto(url, { waitUntil: "networkidle" });
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--wait") wait = Number(rest[++i]);
    else if (a === "--click") await page.click(rest[++i]);
    else if (a === "--type") {
      const [sel, ...t] = rest[++i].split("=");
      await page.fill(sel, t.join("="));
    }
  }
  await page.waitForTimeout(wait); // let animations settle
  mkdirSync(dirname(out), { recursive: true });
  await page.screenshot({ path: out, fullPage: true });
  await browser.close();
  console.log(out);
  if (errors.length) console.log(`page errors:\n  ${errors.join("\n  ")}`);
}
