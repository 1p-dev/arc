/**
 * Shots and measurements of the "nothing shifts" gallery (gallery-no-shift.tsx), light and dark, for the operator's UI
 * principles of 25 Nov 2026: how far the underline tabs move when another is selected, the expander's height frame by
 * frame as it opens (a jump at its end is the snap), and how much room the card tab's and a file tab's scroll bars
 * take. Starts its own vite (no HTTPS) with the chat's card mount stood in for, so it runs the same on a branch and on
 * main:
 *
 *   cd ui && npx playwright install chromium && node dev-cards/gallery-no-shift.shoot.mjs .local/no-shift
 *
 * Native scroll bars are kept (Playwright hides them by default) and a proportional face forced (the runner's sans is
 * monospace), so a bar's room and a bold tab's width show. Writes a PNG per piece and theme, and prints one `MEASURE`
 * line of JSON per theme.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.resolve(process.argv[2] ?? ".local/no-shift");
const THEMES = (process.argv[3] ?? "light,dark").split(",");
const STUB = path.join(UI, "dev-cards/gallery-no-shift.card-stub.tsx");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

process.env.VITE_NO_HTTPS = "1";
const server = await createServer({
  root: UI,
  configFile: path.join(UI, "vite.config.ts"),
  logLevel: "error",
  server: { port: 0, host: "127.0.0.1", strictPort: false, hmr: false },
  plugins: [
    {
      name: "no-shift-card-stub",
      enforce: "pre",
      resolveId(id, importer) {
        if (id.endsWith("ui-cards/chat/UiCardEntry") && importer?.includes("CardTabBody")) return STUB;
        return null;
      },
    },
  ],
});
await server.listen();
const { port } = server.httpServer.address();
const BASE = `http://127.0.0.1:${port}/dev-cards/gallery-no-shift.html`;

// Playwright's headless default hides scroll bars, which would hide the very room measured here; and the runner's
// sans-serif is a monospace face, where a bold glyph is as wide as a regular one: a proportional face is forced.
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"], ignoreDefaultArgs: ["--hide-scrollbars"] });
const SANS = 'body, button, input, textarea { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const errors = [];
const clip = async (page, selector) => {
  const box = await page.locator(selector).boundingBox();
  return { x: Math.max(0, box.x - 12), y: Math.max(0, box.y - 12), width: box.width + 24, height: box.height + 24 };
};

for (const theme of THEMES) {
  const page = await browser.newPage({ viewport: { width: 900, height: 1100 }, deviceScaleFactor: 2 });
  page.on("pageerror", (error) => errors.push(`${theme}: ${error.message}`));
  await page.goto(`${BASE}?theme=${theme}`);
  await page.waitForSelector("[data-card]", { timeout: 60000 });
  await page.addStyleTag({ content: SANS });
  await sleep(300);
  const measure = { theme, font: await page.$eval('[role="tab"]', (el) => getComputedStyle(el).fontFamily) };

  // Tabs: every tab's left and width, with the first selected and then the second.
  const tabs = () => page.$$eval('[data-section="tabs"] [role="tab"]', (els) => els.map((el) => ({ name: el.textContent, left: Math.round(el.getBoundingClientRect().left * 100) / 100, width: Math.round(el.getBoundingClientRect().width * 100) / 100, weight: getComputedStyle(el).fontWeight })));
  const before = await tabs();
  await page.screenshot({ path: `${OUT}/tabs-first-${theme}.png`, clip: await clip(page, '[data-section="tabs"]') });
  await page.getByRole("tab", { name: "Activity" }).click();
  await sleep(250);
  const after = await tabs();
  await page.screenshot({ path: `${OUT}/tabs-second-${theme}.png`, clip: await clip(page, '[data-section="tabs"]') });
  measure.tabs = { before, after, moved: Math.max(...before.map((tab, i) => Math.abs(tab.left - after[i].left))) };

  // Expander: its height and the line under it each frame while it opens, and the largest step at the end.
  measure.collapse = await page.evaluate(async () => {
    const box = document.querySelector("[data-collapse-box] > div");
    const below = document.querySelector("[data-below]");
    const frames = [];
    document.querySelector("[data-toggle]").click();
    const start = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        frames.push({ t: Math.round(performance.now() - start), h: Math.round(box.getBoundingClientRect().height * 100) / 100, style: box.style.height, below: Math.round(below.getBoundingClientRect().top) });
        if (performance.now() - start < 600) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    const autoAt = frames.findIndex((f) => f.style === "auto");
    const last = frames[frames.length - 1];
    const lastAnimated = autoAt > 0 ? frames[autoAt - 1] : null;
    return {
      finalHeight: last.h,
      lastAnimatedHeight: lastAnimated?.h ?? null,
      snapAtEnd: lastAnimated ? Math.round((frames[autoAt].h - lastAnimated.h) * 100) / 100 : null,
      frames: frames.filter((f, i) => i === 0 || f.h !== frames[i - 1].h || f.style !== frames[i - 1].style),
    };
  });
  await page.screenshot({ path: `${OUT}/collapse-open-${theme}.png`, clip: await clip(page, '[data-section="collapse"]') });

  // A Radix collapsible: its body's height each frame as it opens and as it closes, and the largest one-frame step.
  // Opening all at once is one step from 0 to the full height.
  const radixFrames = () =>
    page.evaluate(async () => {
      const wrap = document.querySelector("[data-radix-box]");
      const below = document.querySelector("[data-radix-below]");
      const frames = [];
      document.querySelector("[data-radix-toggle]").click();
      const start = performance.now();
      await new Promise((resolve) => {
        const tick = () => {
          frames.push({ t: Math.round(performance.now() - start), h: Math.round(wrap.getBoundingClientRect().height * 100) / 100, below: Math.round(below.getBoundingClientRect().top) });
          if (performance.now() - start < 500) requestAnimationFrame(tick);
          else resolve();
        };
        requestAnimationFrame(tick);
      });
      const steps = frames.slice(1).map((f, i) => Math.abs(f.h - frames[i].h));
      return { finalHeight: frames[frames.length - 1].h, largestStep: Math.round(Math.max(0, ...steps) * 100) / 100, framesMoving: steps.filter((d) => d > 0).length, frames: frames.filter((f, i) => i === 0 || f.h !== frames[i - 1].h) };
    });
  if (await page.locator("[data-radix-toggle]").count()) {
    measure.radixOpen = await radixFrames();
    await page.screenshot({ path: `${OUT}/radix-open-${theme}.png`, clip: await clip(page, '[data-section="radix"]') });
    measure.radixClose = await radixFrames();
  }

  // Card tab: the room its scroll bar takes (offsetWidth less clientWidth), and the card's width, then a shot while
  // scrolled so an overlay bar shows.
  measure.cardTab = await page.$eval("[data-card-tab]", (el) => ({ offsetWidth: el.offsetWidth, clientWidth: el.clientWidth, barRoom: el.offsetWidth - el.clientWidth, scrolls: el.scrollHeight > el.clientHeight, card: Math.round(document.querySelector("[data-card]").getBoundingClientRect().width * 100) / 100 }));
  await page.hover("[data-card-tab]");
  await page.mouse.wheel(0, 160);
  await sleep(200);
  await page.screenshot({ path: `${OUT}/card-tab-${theme}.png`, clip: await clip(page, '[data-section="card-tab"]') });

  // File tab: the same, for the viewer's own scroller (the one marked as the reading place's).
  if (await page.locator("[data-file-box] [data-anchor-scroller]").count()) {
    measure.fileTab = await page.$eval("[data-file-box] [data-anchor-scroller]", (el) => ({ offsetWidth: el.offsetWidth, clientWidth: el.clientWidth, barRoom: el.offsetWidth - el.clientWidth, scrolls: el.scrollHeight > el.clientHeight }));
    await page.hover("[data-file-box] [data-anchor-scroller]");
    await page.mouse.wheel(0, 160);
    await sleep(200);
    await page.screenshot({ path: `${OUT}/file-tab-${theme}.png`, clip: await clip(page, '[data-section="file-tab"]') });
  }

  console.log(`MEASURE ${JSON.stringify(measure)}`);
  await page.close();
}

await browser.close();
await server.close();
console.log(errors.length ? `ERRORS ${JSON.stringify(errors)}` : "no page errors");
process.exit(errors.length ? 1 : 0);
