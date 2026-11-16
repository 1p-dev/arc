/**
 * Shoots the chat model chip's states (the production sweep, phase 1: the chip says what chose the model) on the
 * model picker gallery (gallery-model-picker.tsx, `?chosen=`), light and dark, each cropped to the composer's control
 * row. It fails when the chip's words are not the state's, or the page scrolls sideways. Run vite from `ui/` on a
 * free port, then:
 *
 *   node dev-cards/gallery-model-chip.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const STATES = {
  you: "Your pick",
  agent: "Agent's pick",
  auto: "Auto (route: coding)",
  plan: "On your plan",
  fallback: "After a fallback",
  rule: "Rule: Coding",
  "agent-models": "Agent's models",
  "default-order": "Default order",
};
// The states whose tooltip sentence is shot too.
const HOVER = new Set(["auto", "fallback"]);
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });

for (const [state, words] of Object.entries(STATES)) {
  for (const theme of ["light", "dark"]) {
    const tab = await context.newPage();
    const errors = [];
    tab.on("pageerror", (error) => errors.push(String(error)));
    const tag = `${state}-${theme}`;
    try {
      // "load", not "networkidle": the dev server's own socket can keep the network busy.
      await tab.goto(`${base}/dev-cards/gallery-model-picker.html?chosen=${state}&theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
    } catch (error) {
      failures.push(`${tag}: did not load (${String(error).split("\n")[0]})`);
      await tab.close();
      continue;
    }
    const actor = tab.locator("[data-composer-model-actor]").first();
    try {
      await actor.waitFor({ state: "visible", timeout: 30_000 });
    } catch {
      failures.push(`${tag}: no words on the chip`);
    }
    const text = ((await actor.textContent().catch(() => "")) ?? "").trim();
    const label = ((await tab.locator("[data-composer-model-label]").first().textContent().catch(() => "")) ?? "").trim();
    console.log(`${tag}: ${label} · ${text}`);
    if (text !== words) failures.push(`${tag}: chip says "${text}", wanted "${words}"`);
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 1) failures.push(`${tag}: scrolls sideways by ${overflow}px`);
    const trigger = tab.locator("[data-composer-model-trigger]").first();
    if (HOVER.has(state)) {
      await trigger.hover();
      await tab.waitForTimeout(1200);
    }
    const box = await trigger.boundingBox();
    if (box) {
      const x = Math.max(0, Math.floor(box.x - 40));
      const y = Math.max(0, Math.floor(box.y - (HOVER.has(state) ? 150 : 60)));
      await tab.screenshot({ path: path.join(out, `${tag}.png`), clip: { x, y, width: Math.min(1280 - x, 640), height: Math.min(900 - y, HOVER.has(state) ? 230 : 120) } });
    }
    if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
    await tab.close();
  }
}

await context.close();
await browser.close();
for (const failure of failures) console.log(`FAIL ${failure}`);
console.log(failures.length === 0 ? "all checks passed" : `${failures.length} checks failed`);
process.exit(failures.length === 0 ? 0 : 1);
