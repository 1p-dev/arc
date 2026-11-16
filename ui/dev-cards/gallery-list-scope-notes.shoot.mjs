/**
 * Shoots the line above a kind page's list that says what the list does not decide (ListScopeNote, the production
 * sweep's phase 1), on the kind pages' gallery (gallery-kind-pages.tsx): Web Search and Transcription, at a desktop
 * width and at 390 px, light and dark, each cropped to the top of the page where the line sits. It fails when a page
 * has no line or scrolls sideways. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-list-scope-notes.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

const PAGES = ["web-search", "transcription"];
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const page of PAGES) {
    for (const theme of ["light", "dark"]) {
      const tab = await context.newPage();
      const errors = [];
      tab.on("pageerror", (error) => errors.push(String(error)));
      await tab.goto(`${base}/dev-cards/gallery-kind-pages.html?page=${page}&theme=${theme}`, { waitUntil: "networkidle" });
      const tag = `${page}-${size}-${theme}`;
      const line = tab.locator("[data-list-scope-note]").first();
      try {
        await line.waitFor({ state: "visible", timeout: 30_000 });
      } catch {
        failures.push(`${tag}: no line`);
      }
      const text = (await line.textContent().catch(() => "")) ?? "";
      console.log(`${tag}: ${text.trim()}`);
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) failures.push(`${tag}: scrolls sideways by ${overflow}px`);
      const box = await line.boundingBox();
      const bottom = Math.min(height, Math.ceil((box?.y ?? 0) + (box?.height ?? 0) + 260));
      await tab.screenshot({ path: path.join(out, `${tag}.png`), clip: { x: 0, y: 0, width, height: bottom } });
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  await context.close();
}

await browser.close();
for (const failure of failures) console.log(`FAIL ${failure}`);
console.log(failures.length === 0 ? "all checks passed" : `${failures.length} checks failed`);
process.exit(failures.length === 0 ? 0 : 1);
