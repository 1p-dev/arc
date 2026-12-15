/**
 * Shots and measurements of the canon-4a gallery (gallery-canon-4a.tsx) beside the demo it is measured against
 * (private-repo/1p/plans/ui-cards/): the status card's bar and checklist (`.progress`, `.status-list`
 * against Stepper down the card), finished and part way; the plan's week tiles (`.tabs .tab` against Tabs with a
 * badge per tab); the form head's line (`.card-sub` against FormFlow's `.uc-form-sub`, "Step 1 of 3 · Account");
 * at 1280 and 390 wide, light and dark. Run vite from `ui/`
 * on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3421 --strictPort --host 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-canon-4a.shoot.mjs http://127.0.0.1:3421 .local/cards-shots/canon-4a [widths] [themes]
 *
 * Writes `measure.json` (every size, gap, weight and colour read from the computed styles and the boxes, demo and
 * gallery side by side), the demo's sections and the gallery's sections as PNGs, and pairs of the two. The demo
 * loads React, htm and Motion from CDNs; its status card runs on a timer, so it is read at rest ("Finished at") and
 * again part way (Replay, then "About 3 min left", its third phase running). Chrome is the keyring-free launch the
 * repo requires (DECISIONS 34).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] ?? "http://127.0.0.1:3421";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/canon-4a");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(OUT, { recursive: true });

/** Runs in the page: the box and the type of an element, and the box of a text run. */
const PROBE = () => {
  const round = (n) => Math.round(n * 100) / 100;
  const box = (r) => ({ x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height), bottom: round(r.bottom), right: round(r.right) });
  window.__box = (el) => (el ? box(el.getBoundingClientRect()) : null);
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
      boxShadow: cs.boxShadow,
      radius: cs.borderTopLeftRadius,
      padding: cs.padding,
      letterSpacing: cs.letterSpacing,
      textTransform: cs.textTransform,
    };
  };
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
      return { ...box(range.getBoundingClientRect()), fontSize: style.fontSize, fontWeight: style.fontWeight, color: style.color, lineHeight: style.lineHeight };
    }
    return null;
  };
  /** A status card's bar and checklist: the bar, the gaps round it, and each step's mark and words. */
  window.__status = (scope, sel) => {
    if (!scope) return null;
    const bar = scope.querySelector(sel.bar);
    const fill = bar?.querySelector(sel.fill);
    const list = scope.querySelector(sel.list);
    const items = list ? [...list.querySelectorAll(sel.item)] : [];
    const head = scope.querySelector(sel.head);
    const tiles = scope.querySelector(sel.tiles);
    const b = window.__probe(bar);
    const l = window.__box(list);
    const h = window.__box(head);
    const t = window.__box(tiles);
    return {
      bar: b,
      fill: fill ? { color: getComputedStyle(fill).backgroundColor, transform: getComputedStyle(fill).transform, w: round(fill.getBoundingClientRect().width) } : null,
      headToBar: h && b ? round(b.box.y - h.bottom) : null,
      barToList: b && l ? round(l.y - b.box.bottom) : null,
      barToTiles: b && t ? round(t.y - b.box.bottom) : null,
      tilesToList: t && l ? round(l.y - t.bottom) : null,
      listToTiles: t && l ? round(t.y - l.bottom) : null,
      pitch: items.length > 1 ? round(items[1].getBoundingClientRect().top - items[0].getBoundingClientRect().top) : null,
      items: items.map((item) => {
        const mark = item.querySelector(sel.mark);
        const m = window.__probe(mark);
        const words = window.__text(item, item.textContent.trim().replace(/, (done|to do|needs attention)$/, "").slice(0, 12));
        const svg = mark?.querySelector("svg");
        const dot = mark?.querySelector("i, .spinner, svg");
        return {
          state: item.getAttribute("data-state") ?? item.className,
          item: window.__probe(item),
          mark: m,
          glyph: svg ? { w: round(svg.getBoundingClientRect().width), color: getComputedStyle(svg).color } : null,
          inner: dot ? window.__box(dot) : null,
          words,
          markToWords: m && words ? round(words.x - m.box.right) : null,
          wordsMidMinusMarkMid: m && words ? round(words.y + words.h / 2 - (m.box.y + m.box.h / 2)) : null,
        };
      }),
    };
  };
};

/** Runs in the page: week tiles, each a tile with its title over its pill, and the row that holds them. */
const TILES = () => {
  const round = (n) => Math.round(n * 100) / 100;
  window.__tiles = (scope, sel) => {
    if (!scope) return null;
    const row = scope.querySelector(sel.row);
    const tiles = row ? [...row.querySelectorAll(sel.tile)] : [];
    return {
      row: window.__probe(row),
      track: sel.track ? window.__probe(scope.querySelector(sel.track)) : null,
      thumb: sel.thumb ? window.__probe(scope.querySelector(sel.thumb)) : null,
      tiles: tiles.map((tile) => {
        const title = tile.querySelector(sel.title);
        const pill = tile.querySelector(sel.pill);
        const t = window.__probe(tile);
        const words = title ? window.__text(title, title.textContent.slice(0, 9)) : null;
        const p = window.__probe(pill);
        const pillWords = pill ? window.__text(pill, pill.textContent.trim().slice(0, 5)) : null;
        return {
          selected: tile.getAttribute("aria-selected"),
          tile: t,
          title: window.__probe(title),
          words,
          pill: p,
          pillWords,
          padTop: t && words ? round(words.y - t.box.y) : null,
          padLeft: t && words ? round(words.x - t.box.x) : null,
          titleToPill: words && p ? round(p.box.y - words.bottom) : null,
          titleBoxToPill: title && p ? round(p.box.y - window.__box(title).bottom) : null,
          pillToBottom: t && p ? round(t.box.bottom - p.box.bottom) : null,
        };
      }),
    };
  };
};

const DEMO_TILES = { row: ".tabs", tile: ".tab", title: ".overline", pill: ".badge" };
const GALLERY_TILES = { row: ".uc-track-row", tile: ".uc-track-item", title: ".uc-track-label", pill: ".uc-badge", track: ".uc-track", thumb: ".uc-track-thumb" };

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, demo: DEMO, runs: {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEMO_STATUS = { head: ".card-head", bar: ".progress", fill: "i", list: ".status-list", item: "li", mark: ".ico", tiles: ".stats" };
const GALLERY_STATUS = { head: ".uc-row", bar: ".uc-stepbar", fill: "i", list: ".uc-steplist", item: ".uc-steplist-item", mark: ".uc-steplist-mark", tiles: ".uc-grid" };

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    const key = `${width}-${theme}`;
    const run = (result.runs[key] = { demo: {}, gallery: {} });

    // The demo, its status card at rest and part way.
    const demo = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme === "dark" ? "dark" : "light", reducedMotion: "reduce" });
    await demo.goto(DEMO, { waitUntil: "networkidle" });
    await demo.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await demo.evaluate(PROBE);
    const status = demo.locator("section.turn#status");
    await status.scrollIntoViewIfNeeded();
    await demo.waitForFunction(() => document.querySelector("section.turn#status")?.textContent?.includes("Finished at"), null, { timeout: 30000 });
    await sleep(900);
    run.demo.status = await demo.evaluate((sel) => window.__status(document.querySelector("section.turn#status"), sel), DEMO_STATUS);
    await status.screenshot({ path: path.join(OUT, `demo-status-${key}.png`) });
    await status.locator(".meta button", { hasText: "Replay" }).click();
    await demo.waitForFunction(() => document.querySelector("section.turn#status")?.textContent?.includes("About 3 min left"), null, { timeout: 30000 });
    await sleep(150);
    run.demo.running = await demo.evaluate((sel) => window.__status(document.querySelector("section.turn#status"), sel), DEMO_STATUS);
    await status.screenshot({ path: path.join(OUT, `demo-status-running-${key}.png`) });
    await demo.evaluate(TILES);
    const plan = demo.locator("section.turn#plan");
    await plan.scrollIntoViewIfNeeded();
    await sleep(400);
    run.demo.plan = await demo.evaluate((sel) => window.__tiles(document.querySelector("section.turn#plan"), sel), DEMO_TILES);
    await plan.screenshot({ path: path.join(OUT, `demo-plan-${key}.png`) });
    const form = demo.locator("section.turn#form");
    await form.scrollIntoViewIfNeeded();
    await sleep(400);
    run.demo.form = await demo.evaluate(() => {
      const scope = document.querySelector("section.turn#form");
      const title = scope?.querySelector(".card-title");
      const sub = scope?.querySelector(".card-sub");
      const t = window.__probe(title);
      const s = window.__probe(sub);
      return { text: sub?.textContent ?? null, title: t, sub: s, titleToSub: t && s ? Math.round((s.box.y - t.box.bottom) * 100) / 100 : null };
    });
    await form.screenshot({ path: path.join(OUT, `demo-form-${key}.png`) });
    await demo.close();

    // The gallery.
    const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme === "dark" ? "dark" : "light", reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
    page.on("response", (response) => response.status() >= 400 && errors.push(`${response.status()} ${response.url()}`));
    await page.goto(`${BASE}/dev-cards/gallery-canon-4a.html?theme=${theme}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
    await page.waitForSelector(".uc-steplist", { timeout: 30000 });
    await page.evaluate(PROBE);
    await sleep(600);
    run.gallery.status = await page.evaluate((sel) => window.__status(document.querySelector('[data-section="status"] [data-ui-cards="mount"]'), sel), GALLERY_STATUS);
    run.gallery.running = await page.evaluate((sel) => window.__status(document.querySelector('[data-section="status-running"] [data-ui-cards="mount"]'), sel), GALLERY_STATUS);
    await page.evaluate(TILES);
    for (const section of ["schedule", "plan-review", "tabs"]) {
      run.gallery[section] = await page.evaluate(({ section, sel }) => window.__tiles(document.querySelector(`[data-section="${section}"] [data-ui-cards="mount"]`), sel), { section, sel: GALLERY_TILES });
    }
    for (const section of ["form", "form-demo"]) {
      run.gallery[section] = await page.evaluate((section) => {
        const scope = document.querySelector(`[data-section="${section}"] [data-ui-cards="mount"]`);
        const title = scope?.querySelector(".uc-form-title");
        const sub = scope?.querySelector(".uc-form-sub");
        const t = window.__probe(title);
        const s = window.__probe(sub);
        return { text: sub?.textContent ?? null, title: t, sub: s, titleToSub: t && s ? Math.round((s.box.y - t.box.bottom) * 100) / 100 : null };
      }, section);
    }
    run.gallery.diagnostics = await page.locator('[data-ui-cards="diagnostics"], [role="alert"]').count();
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
const PAIRS = [
  ["status", "status"],
  ["status-running", "status-running"],
  ["plan", "schedule"],
  ["plan", "plan-review"],
  ["form", "form"],
  ["form", "form-demo"],
];
const pairPage = await browser.newPage({ viewport: { width: 3000, height: 2400 }, deviceScaleFactor: 1 });
const uri = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;
for (const key of Object.keys(result.runs)) {
  for (const [demoId, galleryId] of PAIRS) {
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
console.log(JSON.stringify(Object.fromEntries(Object.entries(result.runs).map(([key, run]) => [key, { errors: run.errors?.length ?? 0, diagnostics: run.gallery?.diagnostics, scrollWidth: run.gallery?.scrollWidth }]))));
