/**
 * Shots and measurements of the components-3 gallery (gallery-components-3.tsx) beside the demo it is measured
 * against (private-repo/1p/plans/ui-cards/): the flight leg (`.leg` against Route) and the stays rating
 * (`.stars` against Rating), at 1280 and 390 wide, light and dark. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3317 --strictPort --host 127.0.0.1`), then, under the browser lock:
 *
 *   node ui/dev-cards/gallery-components-3.shoot.mjs http://127.0.0.1:3317 .local/cards-shots/components-3 [widths] [themes]
 *
 * Writes `measure.json` (every size, gap, weight and colour read from the computed styles and the text's own
 * boxes, demo and gallery side by side), the demo's sections and the gallery's sections as PNGs, and pairs of the
 * two. The demo loads React, htm and Motion from CDNs. Chrome is the keyring-free launch the repo requires
 * (DECISIONS 34).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] ?? "http://127.0.0.1:3317";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/components-3");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(OUT, { recursive: true });

/** Runs in the page: the box and the type of an element, and the boxes of the text runs inside it. */
const PROBE = () => {
  const round = (n) => Math.round(n * 100) / 100;
  const box = (r) => ({ x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height), bottom: round(r.bottom), right: round(r.right) });
  window.__probe = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      box: box(el.getBoundingClientRect()),
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight,
      color: cs.color,
      background: cs.backgroundColor,
      fill: cs.fill,
      gap: cs.columnGap,
      fontFamily: cs.fontFamily.split(",")[0],
      fontFeatures: cs.fontFeatureSettings,
      letterSpacing: cs.letterSpacing,
    };
  };
  /** The box of the text run that holds `text` under `root`, glyphs only. */
  window.__text = (root, text) => {
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      const style = getComputedStyle(node.parentElement);
      return { ...box(range.getBoundingClientRect()), fontSize: style.fontSize, fontWeight: style.fontWeight, color: style.color };
    }
    return null;
  };
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, demo: DEMO, runs: {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The leg's measurements: the start's text, the line (its duration, rule, dot and stops) and the end's text. */
async function legOf(page, root, sel) {
  return page.evaluate(
    ({ root, sel }) => {
      const scope = document.querySelector(root);
      const leg = scope?.querySelector(sel.leg);
      if (!leg) return null;
      const line = leg.querySelector(sel.line);
      const bar = leg.querySelector(sel.bar);
      const start = window.__text(leg, sel.start);
      const end = window.__text(leg, sel.end);
      const duration = window.__text(line, sel.duration);
      const stops = window.__text(line, sel.stops);
      const lineBox = window.__probe(line);
      const barBox = window.__probe(bar);
      const startBox = window.__probe(leg.querySelector(sel.startEl));
      return {
        start,
        end,
        startEl: startBox,
        line: lineBox,
        bar: barBox,
        duration,
        stops,
        gapStartToLine: lineBox && startBox ? Math.round((lineBox.box.x - startBox.box.right) * 100) / 100 : null,
        durationToBar: duration && barBox ? Math.round((barBox.box.y - duration.bottom) * 100) / 100 : null,
        barToStops: stops && barBox ? Math.round((stops.y - barBox.box.bottom) * 100) / 100 : null,
        barMidMinusStartMid: start && barBox ? Math.round((barBox.box.y + barBox.box.h / 2 - (start.y + start.h / 2)) * 100) / 100 : null,
      };
    },
    { root, sel },
  );
}

async function dotOf(page, root, sel) {
  return page.evaluate(({ root, sel }) => window.__probe(document.querySelector(root)?.querySelector(sel)), { root, sel });
}

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    const key = `${width}-${theme}`;
    const run = (result.runs[key] = {});

    // The demo.
    const demo = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme === "dark" ? "dark" : "light", reducedMotion: "reduce" });
    await demo.goto(DEMO, { waitUntil: "networkidle" });
    await demo.waitForSelector("section.turn#flights .flight", { timeout: 30000 });
    await demo.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await demo.evaluate(PROBE);
    await sleep(800);
    const demoSel = { leg: ".leg", line: ".dur", bar: ".bar", startEl: ".leg > span:first-child", start: "07:15", end: "10:05", duration: "1h 50m", stops: "Direct" };
    run.demo = {
      leg: await legOf(demo, "section.turn#flights .flights > .flight:nth-child(1)", demoSel),
      legOneStop: await legOf(demo, "section.turn#flights .flights > .flight:nth-child(2)", { ...demoSel, start: "09:40", end: "14:55", duration: "4h 15m", stops: "1 stop" }),
      dot: await dotOf(demo, "section.turn#flights .flights > .flight:nth-child(2)", ".bar i"),
    };
    // The stays rating (`.stars` beside the perk) and a place row's rating with its count, 8 px on.
    const starsOf = (root, valueText, countText) =>
      demo.evaluate(
        ({ root, valueText, countText }) => {
          const scope = document.querySelector(root);
          const stars = scope?.querySelector(".stars");
          if (!stars) return null;
          const svg = stars.querySelector("svg");
          const value = window.__text(stars, valueText);
          const count = countText ? window.__probe(stars.nextElementSibling) : null;
          const star = window.__probe(svg);
          return { stars: window.__probe(stars), star: { ...star, fill: svg ? getComputedStyle(svg).fill : null }, value, count, starToValue: star && value ? Math.round((value.x - star.box.right) * 100) / 100 : null, valueToCount: value && count ? Math.round((count.box.x - value.right) * 100) / 100 : null, font: window.__probe(stars) };
        },
        { root, valueText, countText },
      );
    run.demo.stays = await starsOf("section.turn#hotels .hotel:nth-child(1)", "4.6", null);
    run.demo.place = await starsOf("section.turn#places .row", "4.7", "(812)");
    for (const id of ["flights", "hotels", "places"]) {
      const section = demo.locator(`section.turn#${id}`);
      await section.scrollIntoViewIfNeeded();
      await sleep(300);
      await section.screenshot({ path: path.join(OUT, `demo-${id}-${key}.png`) });
    }
    await demo.close();

    // The gallery.
    const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme === "dark" ? "dark" : "light", reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
    page.on("response", (response) => response.status() >= 400 && errors.push(`${response.status()} ${response.url()}`));
    await page.goto(`${BASE}/dev-cards/gallery-components-3.html?theme=${theme}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
    await page.waitForSelector('[data-view="Route"]', { timeout: 30000 });
    await page.evaluate(PROBE);
    await sleep(600);
    const gallerySel = { leg: ".uc-route", line: ".uc-route-line", bar: ".uc-route-bar", startEl: '[data-end="from"] .uc-route-label' };
    run.gallery = {};
    // The legs section's routes, in order.
    const legs = page.locator('[data-section="legs"] [data-view="Route"]');
    const legAt = async (index, text) =>
      legs.nth(index).evaluate((leg, { sel, text }) => {
        const line = leg.querySelector(sel.line);
        const bar = leg.querySelector(sel.bar);
        const start = window.__text(leg, text.start);
        const end = window.__text(leg, text.end);
        const duration = window.__text(line, text.duration);
        const stops = window.__text(line, text.stops);
        const lineBox = window.__probe(line);
        const barBox = window.__probe(bar);
        const startBox = window.__probe(leg.querySelector(sel.startEl));
        return {
          start,
          end,
          startEl: startBox,
          line: lineBox,
          bar: barBox,
          duration,
          stops,
          dot: window.__probe(leg.querySelector(".uc-route-dot")),
          gapStartToLine: lineBox && startBox ? Math.round((lineBox.box.x - startBox.box.right) * 100) / 100 : null,
          durationToBar: duration && barBox ? Math.round((barBox.box.y - duration.bottom) * 100) / 100 : null,
          barToStops: stops && barBox ? Math.round((stops.y - barBox.box.bottom) * 100) / 100 : null,
          barMidMinusStartMid: start && barBox ? Math.round((barBox.box.y + barBox.box.h / 2 - (start.y + start.h / 2)) * 100) / 100 : null,
        };
      }, { sel: gallerySel, text });
    run.gallery.leg = await legAt(0, { start: "07:15", end: "10:05", duration: "1h 50m", stops: "Direct" });
    run.gallery.legOneStop = await legAt(1, { start: "09:40", end: "14:55", duration: "4h 15m", stops: "1 stop" });
    const ratingAt = (section, index, valueText, countText) =>
      page.locator(`[data-section="${section}"] [data-view="Rating"]`).nth(index).evaluate(
        (rating, { valueText, countText }) => {
          const svg = rating.querySelector("svg");
          const value = window.__text(rating, valueText);
          const count = countText ? window.__probe(rating.querySelector(".uc-rating-count")) : null;
          const star = window.__probe(svg);
          return { stars: window.__probe(rating), star: { ...star, fill: svg ? getComputedStyle(svg).fill : null }, value, count, starToValue: star && value ? Math.round((value.x - star.box.right) * 100) / 100 : null, valueToCount: value && count ? Math.round((count.box.x - value.right) * 100) / 100 : null, font: window.__probe(rating) };
        },
        { valueText, countText },
      );
    run.gallery.stays = await ratingAt("stays", 0, "4.6", null);
    // The place row's rating against "3.5 (0)": a value and its count, no word between.
    run.gallery.place = await ratingAt("ratings", 2, "3.5", "(0)");
    run.gallery.withWord = await ratingAt("ratings", 1, "4.6", "(1,204)");
    run.gallery.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    for (const section of await page.locator("[data-section]").evaluateAll((all) => all.map((el) => el.getAttribute("data-section")))) {
      const locator = page.locator(`[data-section="${section}"]`);
      await locator.scrollIntoViewIfNeeded();
      await sleep(200);
      await locator.screenshot({ path: path.join(OUT, `gallery-${section}-${key}.png`) });
    }
    run.errors = errors;
    await page.close();
  }
}

// Pairs: the demo's section beside the gallery's, at each width and theme.
const pairPage = await browser.newPage({ viewport: { width: 3000, height: 2400 }, deviceScaleFactor: 1 });
const uri = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;
for (const key of Object.keys(result.runs)) {
  for (const [demoId, galleryId] of [["flights", "flights"], ["hotels", "stays"]]) {
    const left = path.join(OUT, `demo-${demoId}-${key}.png`);
    const right = path.join(OUT, `gallery-${galleryId}-${key}.png`);
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#e9e9ee;font:600 13px Inter,system-ui,sans-serif;color:#333}.w{display:inline-flex;gap:16px;padding:16px;align-items:flex-start}.c{background:#fff;padding:10px;border-radius:8px}.c p{margin:0 0 8px}img{display:block;max-width:none}</style><div class="w"><div class="c"><p>demo · ${demoId} · ${key}</p><img src="${uri(left)}"></div><div class="c"><p>gallery · ${galleryId} · ${key}</p><img src="${uri(right)}"></div></div>`;
    await pairPage.setContent(html);
    await sleep(150);
    await pairPage.locator(".w").screenshot({ path: path.join(OUT, `pair-${galleryId}-${key}.png`) });
  }
}
await browser.close();
result.endedAt = new Date().toISOString();
writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
console.log(JSON.stringify(Object.fromEntries(Object.entries(result.runs).map(([key, run]) => [key, { errors: run.errors?.length ?? 0, scrollWidth: run.gallery?.scrollWidth }]))));
