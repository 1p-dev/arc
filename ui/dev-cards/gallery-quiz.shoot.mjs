/**
 * Shots of the quiz gallery (gallery-quiz.tsx, DECISIONS 88) at 1280 and 390 wide, light and dark, with the demo's
 * question card beside the gallery's, the flashcards' fan, turn and back reached by clicks, and the turn's frames on a
 * deck of twenty. Build the gallery and serve it first (from `ui/`):
 *
 *   GALLERY=gallery-quiz GALLERY_OUT=<build> npx vite build --config dev-cards/vite.gallery.config.ts
 *   GALLERY_OUT=<build> npx vite preview --config dev-cards/vite.gallery.config.ts --port 3471 --strictPort --host 127.0.0.1
 *   node ui/dev-cards/gallery-quiz.shoot.mjs http://127.0.0.1:3471 .local/cards-shots/quiz/gallery [widths] [themes]
 *
 * Writes `<section>-<width>-<theme>.png` for every section; `question-tapped-*` (a wrong tap on the open question, the
 * answer shown in the press's frame); `deck-open-*` (the fan on the first card not marked), `deck-back-*` (turned, with
 * Not yet and Knew it), `deck-edge-*` (a frame of the turn near edge-on, the page's animations slowed twentyfold);
 * `demo-question-*` and `pair-question-*` (the demo's question card beside the gallery's); and `measure.json` (page
 * errors, horizontal overflow, the reveal's and the deck's state as read from the page, and the turn's frames on
 * twenty cards: every frame's interval, and the frames missed). Chrome is the keyring-free launch the repo requires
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
const BASE = process.argv[2] ?? "http://127.0.0.1:3471";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/quiz/gallery");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const SECTIONS = ["question", "question-plain", "right", "wrong", "multi", "closed", "answered", "round", "score", "score-perfect", "deck", "deck-marked", "deck-all", "deck-10"];
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, runs: {} };

/** A gallery page at this width and theme, ready, its pictures loaded. */
async function galleryPage(width, theme, query = "") {
  const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: theme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await page.goto(`${BASE}/dev-cards/gallery-quiz.html?theme=${theme}${query}`, { waitUntil: "load", timeout: 60000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 30000 });
  // Pictures load lazily: each section is brought into view (its pictures with it), and nothing waits past 8 s.
  await page.evaluate(async () => {
    for (const s of document.querySelectorAll("[data-section]")) s.scrollIntoView();
    window.scrollTo(0, 0);
    const loaded = Promise.all([...document.images].map((img) => (img.complete ? null : new Promise((resolve) => ((img.onload = resolve), (img.onerror = resolve))))));
    await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 8000))]);
  });
  await sleep(300);
  return { context, page, errors };
}

const section = (page, id) => page.locator(`[data-section="${id}"]`);

try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const key = `${width}-${theme}`;
      const run = (result.runs[key] = { errors: [], overflow: null, reveal: {}, deck: {} });

      // Every section as it is drawn.
      const { context, page, errors } = await galleryPage(width, theme);
      run.overflow = await page.evaluate(() => document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth);
      for (const id of SECTIONS) {
        await section(page, id).screenshot({ path: path.join(OUT, `${id}-${key}.png`) });
      }
      run.reveal = await page.evaluate(() =>
        Object.fromEntries(
          [...document.querySelectorAll("[data-section]")].map((s) => [
            s.getAttribute("data-section"),
            {
              marks: [...s.querySelectorAll(".uc-choice")].map((option) => option.getAttribute("data-reveal")),
              note: s.querySelector(".uc-reveal-inner")?.textContent ?? null,
              caption: s.querySelector(".uc-deck-caption")?.textContent ?? null,
              stage: s.querySelector(".uc-deck-stage") ? Math.round(s.querySelector(".uc-deck-stage").getBoundingClientRect().width) : null,
              head: s.querySelector(".uc-head")?.textContent ?? null,
              frame: [...s.querySelectorAll(".uc-mount")].map((mount) => mount.classList.contains("uc-frame")),
            },
          ]),
        ),
      );

      // A wrong tap on the open question: the answer in the frame of the press.
      await section(page, "question").getByRole("radio", { name: /^Kotor/ }).click();
      await sleep(500);
      await section(page, "question").screenshot({ path: path.join(OUT, `question-tapped-${key}.png`) });
      run.reveal.tapped = await section(page, "question").evaluate((s) => [...s.querySelectorAll(".uc-choice")].map((option) => option.getAttribute("data-reveal")));

      // The flashcards: the fan on the first card not marked, then turned, then a frame of the turn back near edge-on.
      const deck = section(page, "deck-marked");
      await deck.getByRole("button", { name: /^Open / }).click();
      await page.waitForSelector(".uc-fan-card[data-turn]");
      await sleep(900);
      await page.screenshot({ path: path.join(OUT, `deck-open-${key}.png`) });
      run.deck.opened = await page.evaluate(() => document.querySelector(".uc-fan-card[data-turn]")?.getAttribute("aria-label"));
      await page.locator(".uc-fan-card[data-turn]").click({ position: { x: 20, y: 20 } });
      await page.waitForSelector('.uc-fan-card[data-turn="back"]');
      await sleep(600);
      await page.screenshot({ path: path.join(OUT, `deck-back-${key}.png`) });
      run.deck.back = await page.evaluate(() => ({
        buttons: [...document.querySelectorAll(".uc-fan-card[data-turn] .uc-rcard-actions button")].map((b) => b.textContent),
        bar: document.querySelector(".uc-overlay-count")?.textContent,
        restTransform: document.querySelector(".uc-rcard-turn")?.style.transform ?? null,
      }));
      const cdp = await context.newCDPSession(page);
      await cdp.send("Animation.enable");
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.05 });
      await page.locator(".uc-fan-card[data-turn]").click({ position: { x: 20, y: 20 } });
      // Frames of the slowed turn, the one nearest edge-on kept: its rotation read from the turning box's matrix.
      const edges = [];
      for (const at of [1200, 600, 400, 400, 400]) {
        await sleep(at);
        const file = path.join(OUT, `deck-edge-${key}-${edges.length}.png`);
        await page.screenshot({ path: file });
        const matrix = await page.evaluate(() => getComputedStyle(document.querySelector(".uc-rcard-turn")).transform);
        const m = /^matrix3d\(([^)]*)\)/.exec(matrix);
        edges.push({ file, matrix, degrees: m ? Math.round((Math.acos(Math.max(-1, Math.min(1, Number(m[1].split(",")[0])))) * 180) / Math.PI) : 0 });
      }
      const edge = edges.reduce((best, frame) => (Math.abs(frame.degrees - 90) < Math.abs(best.degrees - 90) ? frame : best));
      writeFileSync(path.join(OUT, `deck-edge-${key}.png`), readFileSync(edge.file));
      run.deck.edge = edges.map(({ degrees }) => degrees);
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
      await sleep(800);
      run.errors = errors;
      await context.close();

      // The demo's question card, then the pair: the demo's beside the gallery's open question.
      const demoContext = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
      const demo = await demoContext.newPage();
      try {
        await demo.goto(DEMO, { waitUntil: "networkidle", timeout: 45000 });
        await demo.waitForSelector("section.turn#choice", { timeout: 30000 });
        if (theme === "dark") await demo.evaluate(() => document.documentElement.classList.add("dark"));
        await sleep(400);
        await demo.locator("section.turn#choice").screenshot({ path: path.join(OUT, `demo-question-${key}.png`) });
      } catch (error) {
        run.demoError = String(error);
      }
      await demoContext.close();
      if (!run.demoError) {
        const pairContext = await browser.newContext({ viewport: { width: Math.max(width * 2 + 48, 800), height: 400 }, deviceScaleFactor: 1 });
        const pair = await pairContext.newPage();
        const img = (file) => `data:image/png;base64,${readFileSync(path.join(OUT, file)).toString("base64")}`;
        await pair.setContent(
          `<body style="margin:0;padding:16px;display:flex;gap:16px;align-items:flex-start;background:${theme === "dark" ? "#111" : "#fff"}"><img src="${img(`demo-question-${key}.png`)}"><img src="${img(`question-${key}.png`)}"></body>`,
        );
        await pair.screenshot({ path: path.join(OUT, `pair-question-${key}.png`), fullPage: true });
        await pairContext.close();
      }
    }
  }

  // The turn on a deck of twenty: every frame from the press until the face has settled, at 1280, light; three turns as
  // drawn, then three with the scrim's backdrop blur taken off, to tell the blur's cost from the turn's.
  for (const [label, css] of [["turn20", ""], ["turn20NoBlur", ".uc-overlay-scrim { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }"]]) {
  const { context, page } = await galleryPage(1280, "light", "&only=deck-20");
  if (css) await page.addStyleTag({ content: css });
  await section(page, "deck-20").getByRole("button", { name: /^Open / }).click();
  await page.waitForSelector(".uc-fan-card[data-turn]");
  await sleep(1200);
  const runs = [];
  for (let turn = 0; turn < 3; turn += 1) {
  const frames = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const card = document.querySelector(".uc-fan-card[data-turn]");
        const times = [];
        const began = performance.now();
        const tick = (now) => {
          times.push(now);
          if (now - began < 700) requestAnimationFrame(tick);
          else resolve(times);
        };
        requestAnimationFrame((now) => {
          times.push(now);
          card.click();
          requestAnimationFrame(tick);
        });
      }),
  );
  const intervals = frames.slice(1).map((t, i) => Math.round((t - frames[i]) * 10) / 10);
  const frame = 16.7;
  runs.push({ intervals, dropped: intervals.reduce((sum, ms) => sum + (ms > frame * 1.5 ? Math.round(ms / frame) - 1 : 0), 0) });
  await sleep(500);
  }
  result[label] = { runs, dropped: runs.map((r) => r.dropped) };
  await context.close();
  }
} finally {
  await browser.close();
  writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
}
console.log(JSON.stringify({ runs: Object.fromEntries(Object.entries(result.runs).map(([k, v]) => [k, { errors: v.errors.length, overflow: v.overflow, demoError: v.demoError ?? null, edge: v.deck?.edge }])), turn20: result.turn20?.dropped, turn20NoBlur: result.turn20NoBlur?.dropped }, null, 1));
