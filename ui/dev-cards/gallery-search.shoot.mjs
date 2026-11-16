/**
 * Shots of the Search gallery (gallery-search.tsx), the app's real Layout around the real Search page over a stand-in
 * gateway, light and dark, at 1280 by 800:
 *
 * - `results-all`: the All tab, a chat folded into one result beside a job, a file and an agent; `results-chats` the Chats tab;
 * - `group-*`: the folded chat result close up (2x): at rest, with the pointer on its head and on an indented hit, with the
 *   keyboard on "N more from this chat", and expanded;
 * - `none-<tab>`: each tab (all, sessions, jobs, agents, files) for a query that matches nothing, which every one answers
 *   with "No results";
 * - `loading-first` (a tab with nothing yet to keep: a skeleton and "Searching...") and `loading-refresh` (the last
 *   results kept while the next query runs, "Searching..." beside them), both only after a 300 ms wait;
 * - `error`: a search the index could not answer, alone on the page.
 *
 * It also prints what it measured: how long after a search starts "Searching..." and the skeleton first show (not
 * before 300 ms), and where the focus goes when "N more from this chat" is pressed.
 *
 * From `ui/`, against a dev server of your own (a runner, or a port of your own with its own cache):
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3471 --strictPort --host 127.0.0.1 &
 *   node dev-cards/gallery-search.shoot.mjs http://127.0.0.1:3471 <out-dir>
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3471";
const out = path.resolve(process.argv[3] ?? "shots");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const errors = [];

async function open(route, { theme, delay = 0, scale = 1 }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: scale });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${route}: ${error.message}`));
  const url = `${base}/dev-cards/gallery-search.html?route=${encodeURIComponent(route)}&delay=${delay}&theme=${theme}`;
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 30_000 });
  return { context, page };
}

const shoot = (page, name, theme, clip) => page.screenshot({ path: path.join(out, `${name}-${theme}.png`), clip });

for (const theme of ["light", "dark"]) {
  // The results, and the folded chat result close up.
  let { context, page } = await open("/search?q=refund", { theme });
  await page.waitForTimeout(900);
  await shoot(page, "results-all", theme);
  await context.close();

  ({ context, page } = await open("/search?scope=sessions&q=refund", { theme }));
  await page.waitForTimeout(900);
  await shoot(page, "results-chats", theme);
  await context.close();

  ({ context, page } = await open("/search?q=refund", { theme, scale: 2 }));
  await page.waitForTimeout(900);
  const group = page.locator("[data-search-group]").first();
  const closeUp = async (name) => {
    const box = await group.boundingBox();
    await shoot(page, name, theme, { x: box.x - 24, y: box.y - 8, width: Math.min(box.width + 48, 900), height: box.height + 16 });
  };
  await closeUp("group-rest");
  await group.locator("button").first().hover();
  await page.waitForTimeout(250);
  await closeUp("group-hover-head");
  await group.locator("button").nth(1).hover();
  await page.waitForTimeout(250);
  await closeUp("group-hover-hit");
  await page.mouse.move(2, 2);
  const more = page.getByRole("button", { name: /more from this chat/ }).first();
  await more.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await page.waitForTimeout(250);
  await closeUp("group-focus-more");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  const focused = await page.evaluate(() => document.activeElement?.textContent?.slice(0, 50));
  console.log(`${theme}: after "more from this chat" the focus is on: ${focused}`);
  await closeUp("group-expanded");
  await context.close();

  // Every tab, for a query that matches nothing.
  for (const scope of ["all", "sessions", "jobs", "agents", "files"]) {
    const route = scope === "all" ? "/search?q=zzzz" : `/search?scope=${scope}&q=zzzz`;
    ({ context, page } = await open(route, { theme }));
    await page.waitForTimeout(700);
    const said = await page.getByText("No results for “zzzz”").count();
    console.log(`${theme}: ${scope} tab, no match: "No results" shown ${said} time(s)`);
    await shoot(page, `none-${scope}`, theme);
    await context.close();
  }

  // Waiting: a first load, and a refresh that keeps the last results.
  ({ context, page } = await open("/search?scope=jobs", { theme, delay: 2500 }));
  await page.evaluate(() => {
    window.__seen = { spinner: null, skeleton: null };
    const tick = () => {
      const at = performance.now();
      if (window.__seen.spinner === null && /Searching/.test(document.body.innerText)) window.__seen.spinner = at;
      if (window.__seen.skeleton === null && document.querySelector("main [aria-hidden=true].divide-y")) window.__seen.skeleton = at;
      requestAnimationFrame(tick);
    };
    tick();
  });
  await page.getByRole("searchbox").fill("refund");
  await page.waitForTimeout(1000);
  await shoot(page, "loading-first", theme);
  const seen = await page.evaluate(() => ({ asked: window.__gallerySearch.asked.map((a) => a.at), ...window.__seen }));
  console.log(`${theme}: first search: Searching... after ${Math.round(seen.spinner - seen.asked[0])} ms, skeleton after ${Math.round(seen.skeleton - seen.asked[0])} ms`);
  await context.close();

  ({ context, page } = await open("/search?scope=jobs&q=refund", { theme }));
  await page.waitForTimeout(700);
  await page.evaluate(() => { window.__gallerySearch.delayMs = 2500; });
  await page.getByRole("searchbox").fill("refunds");
  await page.waitForTimeout(900);
  await shoot(page, "loading-refresh", theme);
  await context.close();

  ({ context, page } = await open("/search?scope=jobs&q=offline", { theme }));
  await page.waitForTimeout(700);
  await shoot(page, "error", theme);
  await context.close();
}

await browser.close();
if (errors.length) {
  console.log(`ERRORS ${errors.length}`);
  for (const line of [...new Set(errors)].slice(0, 40)) console.log(`  ${line}`);
}
