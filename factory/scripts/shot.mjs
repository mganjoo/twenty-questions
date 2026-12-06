// Screenshot a page of the local dev server with the system Chrome.
//   node factory/scripts/shot.mjs <url> <out.png> [--viewport <preset|WxH>] [--mobile] [--clip] [--wait <ms>] [--click <selector>]... [--type <selector>=<text>]...
//   node factory/scripts/shot.mjs <url> <outDir> --matrix [preset,preset,...]   (one <preset>.png per viewport; default QA set)
// Steps (--click/--type) run in order before the shot, so you can drive the UI to the state you want.
// Shots are full page unless --clip is given: --clip captures only the viewport, i.e. what fits above the fold.
// --mobile is an alias for --viewport iphone. Headless Chromium does not emulate iOS Safari's translucent floating
// URL bar (svh vs lvh bleed); the presets are real browser-chrome sizes, but check that on a device.
// For anything more involved, import { open } from this file in your own script.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";

export const VIEWPORTS = {
  "narrow-android": { width: 360, height: 732, deviceScaleFactor: 3, mobile: true },
  "duo-outer": { width: 382, height: 580, deviceScaleFactor: 3, mobile: true },
  "duo-outer-land": { width: 594, height: 368, deviceScaleFactor: 3, mobile: true },
  iphone: { width: 402, height: 681, deviceScaleFactor: 3, mobile: true },
  "duo-inner": { width: 669, height: 867, deviceScaleFactor: 3, mobile: true },
  tablet: { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
  desktop: { width: 1280, height: 720, deviceScaleFactor: 2, mobile: false },
};
export const DEFAULT_MATRIX = ["desktop", "iphone", "duo-outer", "duo-inner"];

export function resolveViewport(v) {
  if (VIEWPORTS[v]) return VIEWPORTS[v];
  const m = /^(\d+)x(\d+)$/.exec(v);
  if (!m) throw new Error(`unknown viewport "${v}" (presets: ${Object.keys(VIEWPORTS).join(", ")}, or WxH)`);
  return { width: Number(m[1]), height: Number(m[2]), deviceScaleFactor: 2, mobile: Number(m[1]) < 700 };
}

export async function open({ mobile = false, viewport } = {}) {
  const vp = resolveViewport(viewport ?? (mobile ? "iphone" : "desktop"));
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: vp.deviceScaleFactor,
    isMobile: vp.mobile,
    hasTouch: vp.mobile,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  return { browser, page, errors };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [url, out, ...rest] = process.argv.slice(2);
  if (!url || !out) {
    console.error("usage: node factory/scripts/shot.mjs <url> <out.png|outDir> [--viewport preset|WxH] [--mobile] [--clip] [--matrix [presets]] [--wait ms] [--click sel] [--type sel=text]");
    process.exit(1);
  }
  let wait = 800;
  let viewport = rest.includes("--mobile") ? "iphone" : "desktop";
  let matrix = null;
  const clip = rest.includes("--clip");
  const steps = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--wait") wait = Number(rest[++i]);
    else if (a === "--viewport") viewport = rest[++i];
    else if (a === "--matrix") matrix = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i].split(",") : DEFAULT_MATRIX;
    else if (a === "--click" || a === "--type") steps.push([a, rest[++i]]);
  }
  for (const name of matrix ?? [viewport]) {
    const { browser, page, errors } = await open({ viewport: name });
    await page.goto(url, { waitUntil: "networkidle" });
    for (const [kind, arg] of steps) {
      if (kind === "--click") await page.click(arg);
      else {
        const [sel, ...t] = arg.split("=");
        await page.fill(sel, t.join("="));
      }
    }
    await page.waitForTimeout(wait); // let animations settle
    const file = matrix ? join(out, `${name}.png`) : out;
    mkdirSync(dirname(file), { recursive: true });
    await page.screenshot({ path: file, fullPage: !clip });
    await browser.close();
    console.log(file);
    if (errors.length) console.log(`page errors:\n  ${errors.join("\n  ")}`);
  }
}
