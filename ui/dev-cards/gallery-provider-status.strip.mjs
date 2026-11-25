/**
 * The provider status panel's tile strip in a real browser (`gallery-provider-status.html`, sets `late`, where the
 * paused account is the only warning and comes after the first tiles, and `full`), for Frank's 25 Nov 2026 asks: the
 * strip opens at its start whichever account is selected, the account with a warning still selected; the panel holds
 * two more tiles; and the scroll arrows lie over the strip rather than taking room. Starts its own vite (no HTTPS), so
 * it runs the same on a branch and on main:
 *
 *   cd ui && npx playwright install chromium && node dev-cards/gallery-provider-status.strip.mjs .local/provider-strip
 *
 * Per theme, at 1280 wide and at a phone's 390: opened, the strip's scroll position, the selected tile, the tiles shown
 * whole, the arrows shown and the strip's box; then after a press on the right arrow, the same (the strip's box must
 * not move). A shot of the panel's top each time. Prints one `MEASURE` line of JSON per theme; records facts, sets no
 * expectations.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.resolve(process.argv[2] ?? ".local/provider-strip");
const THEMES = (process.argv[3] ?? "light,dark").split(",");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SANS = '* { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';

process.env.VITE_NO_HTTPS = "1";
const server = await createServer({ root: UI, configFile: path.join(UI, "vite.config.ts"), logLevel: "error", server: { port: 0, host: "127.0.0.1", hmr: false } });
await server.listen();
const BASE = `http://127.0.0.1:${server.httpServer.address().port}/dev-cards/gallery-provider-status.html`;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];

/** Runs in the page: the strip's state as a person would see it. */
const read = () => {
  const list = document.querySelector('[role="tablist"][aria-label="Provider status"]');
  const panel = document.querySelector("[data-provider-status-panel]");
  const box = list.getBoundingClientRect();
  const tiles = [...list.querySelectorAll('[role="tab"]')];
  const whole = tiles.filter((tile) => {
    const r = tile.getBoundingClientRect();
    return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
  });
  const arrow = (label) => {
    const el = document.querySelector(`[aria-label="${label}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), overStrip: r.left >= box.left - 1 && r.right <= box.right + 1 };
  };
  const selected = tiles.find((tile) => tile.getAttribute("aria-selected") === "true");
  // The part of the strip no arrow's band covers, and any tile only partly in it: a value shown cut.
  const band = (label) => document.querySelector(`[aria-label="${label}"]`)?.parentElement?.getBoundingClientRect() ?? null;
  const leftBand = band("Scroll status tabs left");
  const rightBand = band("Scroll status tabs right");
  const openLeft = leftBand && leftBand.left <= box.left + 1 ? leftBand.right : box.left;
  const openRight = rightBand && rightBand.right >= box.right - 1 ? rightBand.left : box.right;
  const cut = tiles
    .filter((tile) => {
      const r = tile.getBoundingClientRect();
      const inside = r.right > openLeft + 0.5 && r.left < openRight - 0.5;
      const wholeInside = r.left >= openLeft - 0.5 && r.right <= openRight + 0.5;
      return inside && !wholeInside;
    })
    .map((tile) => tile.getAttribute("aria-label").split(",")[0]);
  return {
    panelWidth: Math.round(panel.getBoundingClientRect().width),
    strip: { left: Math.round(box.left), width: Math.round(box.width) },
    scrollLeft: Math.round(list.scrollLeft),
    tiles: tiles.length,
    whole: whole.map((tile) => tile.getAttribute("aria-label").split(",")[0]),
    firstTileAtStart: Math.round(tiles[0].getBoundingClientRect().left - box.left),
    selected: selected ? selected.getAttribute("aria-label").split(",").slice(0, 2).join(",") : null,
    selectedWhole: selected ? whole.includes(selected) : null,
    shownCut: cut,
    bands: { left: leftBand ? Math.round(leftBand.width) : 0, right: rightBand ? Math.round(rightBand.width) : 0 },
    left: arrow("Scroll status tabs left"),
    right: arrow("Scroll status tabs right"),
  };
};

for (const width of [1280, 390]) for (const set of ["late", "full"]) for (const theme of THEMES) {
  const page = await browser.newPage({ viewport: { width, height: 820 } });
  page.on("pageerror", (error) => errors.push(`${width}-${set}-${theme}: ${error.message}`));
  await page.goto(`${BASE}?set=${set}&theme=${theme}`);
  await page.addStyleTag({ content: SANS });
  await page.locator('[data-gallery-corner] button[aria-label^="Provider status"]').click();
  await page.locator('[role="tablist"][aria-label="Provider status"]').waitFor({ timeout: 60000 });
  await sleep(900);
  const clip = async () => {
    const r = await page.locator("[data-provider-status-panel]").boundingBox();
    return { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: r.width + 16, height: Math.min(r.height, 260) + 16 };
  };
  const measure = { width, set, theme, opened: await page.evaluate(read) };
  await page.screenshot({ path: `${OUT}/strip-${width}-${set}-opened-${theme}.png`, clip: await clip() });
  const right = page.locator('[aria-label="Scroll status tabs right"]');
  if ((await right.count()) && (await right.isEnabled())) {
    await right.click();
    await sleep(700);
    measure.afterRight = await page.evaluate(read);
    if ((await right.count()) && (await right.isEnabled())) {
      await right.click();
      await sleep(700);
      measure.afterRight2 = await page.evaluate(read);
    }
    measure.stripMoved = measure.afterRight.strip.left !== measure.opened.strip.left || measure.afterRight.strip.width !== measure.opened.strip.width;
    await page.screenshot({ path: `${OUT}/strip-${width}-${set}-right-${theme}.png`, clip: await clip() });
  }
  console.log(`MEASURE ${JSON.stringify(measure)}`);
  await page.close();
}

await browser.close();
await server.close();
console.log(errors.length ? `ERRORS ${JSON.stringify(errors)}` : "no page errors");
process.exit(errors.length ? 1 : 0);
