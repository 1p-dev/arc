/**
 * Shots of the flashcards gallery (gallery-flashcards.tsx, DECISIONS 93) at 1280 and 390 wide, light and dark, and a
 * record of what each press does: the sections at rest, then the live deck worked through by clicks. Build the gallery
 * and serve it first (from `ui/`):
 *
 *   GALLERY=gallery-flashcards GALLERY_OUT=<build> npx vite build --config dev-cards/vite.gallery.config.ts
 *   GALLERY_OUT=<build> npx vite preview --config dev-cards/vite.gallery.config.ts --port 3491 --strictPort --host 127.0.0.1
 *   node ui/dev-cards/gallery-flashcards.shoot.mjs http://127.0.0.1:3491 .local/cards-shots/flashcards/<label> <before|after> [widths] [themes]
 *
 * Writes `<section>-<width>-<theme>.png` for every section, and from the live deck: `front-*` (the fan on the first
 * card), `back-*` (turned), `mid-*` (five marked, the sixth open). Then, `before`: `done-mid-*` (the fan bar's Done
 * pressed mid-deck, which ends the deck). `after`: `reset-fan-*` (Start over in the fan: the first card, front up, no
 * marks), `end-*` (every card marked: the fan closed, the result, go-again and Start over), `reset-end-*` (Start over
 * at the end), `answered-*` (the deck's answer sent), `reset-done-*` (Start over after the answer: reopened, unmarked).
 * `measure.json`: page errors, horizontal overflow, each section's footer and stage as read from the page, the presses
 * the mount received at each step, and the faces' padding and heading size. Chrome is the keyring-free launch the repo
 * requires (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3491";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/flashcards/after");
const MODE = process.argv[4] === "before" ? "before" : "after";
const WIDTHS = (process.argv[5] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[6] ?? "light,dark").split(",");
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const SECTIONS = ["deck", "deck-mid", "deck-all", "deck-answered", "deck-stored"];
/** The live deck's marks in order: the round dance, royal jelly and the two million flowers missed. */
const MISSES = new Set([1, 4, 7]);
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, mode: MODE, runs: {} };

const section = (page, id) => page.locator(`[data-section="${id}"]`);
const opened = '.uc-fan-card[data-turn]';

/** What a section shows: its footer's words and buttons, the deck's stage, and what its mount has been sent. */
const readSection = (page, id) =>
  section(page, id).evaluate((s) => ({
    foot: s.querySelector(".uc-foot-text > span")?.textContent ?? null,
    buttons: [...s.querySelectorAll(".uc-foot button")].map((b) => `${b.textContent?.trim()}${b.disabled ? " (disabled)" : ""}`),
    caption: s.querySelector(".uc-deck-caption")?.textContent ?? null,
    stage: s.querySelector(".uc-deck-stage") ? Math.round(s.querySelector(".uc-deck-stage").getBoundingClientRect().width) : null,
    state: s.querySelector("[data-mount-state]")?.getAttribute("data-mount-state"),
    revision: s.querySelector("[data-revision]")?.getAttribute("data-revision"),
    presses: JSON.parse(s.querySelector("[data-presses]")?.getAttribute("data-presses") ?? "[]"),
    // The top card is the last in the deck; what each card behind it shows of its words.
    topText: [...s.querySelectorAll(".uc-deck .uc-rcard")].at(-1)?.innerText.trim().slice(0, 80) ?? null,
    behindVisible: [...s.querySelectorAll(".uc-deck .uc-rcard")].slice(0, -1).filter((card) => [...card.querySelectorAll(".uc-text")].some((t) => getComputedStyle(t).visibility === "visible")).length,
    // The top face's padding and its heading's size and face.
    topFace: (() => {
      const top = [...s.querySelectorAll(".uc-deck .uc-rcard")].at(-1);
      const face = top?.querySelector(".uc-rcard-face");
      const heading = top?.querySelector('.uc-text[data-variant^="h"]');
      return face ? { padding: getComputedStyle(face).padding, heading: heading ? `${heading.getAttribute("data-variant")} ${getComputedStyle(heading).fontSize} ${getComputedStyle(heading).fontWeight} ${getComputedStyle(heading).fontFamily.split(",")[0]}` : null } : null;
    })(),
  }));

/** The fan as it stands: the bar's words and buttons, the opened card's name and side, its face's padding and heading. */
const readFan = (page) =>
  page.evaluate((sel) => {
    const card = document.querySelector(sel);
    const face = card?.querySelector(".uc-rcard-face");
    const heading = card?.querySelector('.uc-text[data-variant^="h"]');
    return {
      bar: document.querySelector(".uc-overlay-count")?.textContent ?? null,
      barButtons: [...document.querySelectorAll(".uc-overlay-tools button")].map((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) + (b.disabled ? " (disabled)" : "")),
      card: card?.getAttribute("aria-label") ?? null,
      side: card?.getAttribute("data-turn") ?? null,
      actions: [...(card?.querySelectorAll(".uc-rcard-actions button") ?? [])].map((b) => b.textContent),
      padding: face ? getComputedStyle(face).padding : null,
      heading: heading ? { variant: heading.getAttribute("data-variant"), size: getComputedStyle(heading).fontSize, family: getComputedStyle(heading).fontFamily.split(",")[0], lines: Math.round(heading.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(heading).lineHeight)) } : null,
      covered: [...document.querySelectorAll(".uc-fan-card[aria-hidden='true']")].length,
    };
  }, opened);

/** Turns the opened card and marks it; waits for the next card to open, or the fan to close after the last. */
async function mark(page, knew) {
  const was = await page.locator(opened).getAttribute("aria-label");
  await page.locator(opened).click({ position: { x: 24, y: 24 } });
  await page.waitForSelector('.uc-fan-card[data-turn="back"]', { timeout: 5000 });
  await sleep(150);
  await page.locator(`${opened} .uc-rcard-actions`).getByRole("button", { name: knew ? "Knew it" : "Not yet" }).click();
  await page.waitForFunction(
    ({ sel, was }) => {
      const card = document.querySelector(sel);
      return !document.querySelector(".uc-overlay") || (card && card.getAttribute("aria-label") !== was && card.getAttribute("data-turn") === "front");
    },
    { sel: opened, was },
    { timeout: 5000 },
  );
  await sleep(450);
}

async function galleryPage(width, theme) {
  const context = await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 900 }, deviceScaleFactor: 1, colorScheme: theme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await page.goto(`${BASE}/dev-cards/gallery-flashcards.html?theme=${theme}`, { waitUntil: "load", timeout: 60000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 30000 });
  await sleep(400);
  return { context, page, errors };
}

const shot = (page, name, key) => page.screenshot({ path: path.join(OUT, `${name}-${key}.png`) });
const shotSection = (page, id, name, key) => section(page, id).screenshot({ path: path.join(OUT, `${name}-${key}.png`) });
const closed = (page) => page.waitForSelector(".uc-overlay", { state: "detached", timeout: 5000 });

try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const key = `${width}-${theme}`;
      const run = (result.runs[key] = { errors: [], overflow: null, sections: {}, steps: {} });
      const { context, page, errors } = await galleryPage(width, theme);
      run.overflow = await page.evaluate(() => document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth);
      for (const id of SECTIONS) {
        await shotSection(page, id, id, key);
        run.sections[id] = await readSection(page, id);
      }

      // The live deck: open it, turn the first card, then mark five (two not yet).
      const deck = section(page, "deck");
      await deck.scrollIntoViewIfNeeded();
      await deck.getByRole("button", { name: /^Open / }).click();
      await page.waitForSelector(opened);
      await sleep(900);
      await shot(page, "front", key);
      run.steps.front = await readFan(page);
      await page.locator(opened).click({ position: { x: 24, y: 24 } });
      await page.waitForSelector('.uc-fan-card[data-turn="back"]');
      await sleep(600);
      await shot(page, "back", key);
      run.steps.back = await readFan(page);
      await page.locator(`${opened} .uc-rcard-actions`).getByRole("button", { name: "Knew it" }).click();
      await sleep(500);
      for (let i = 1; i < 5; i += 1) await mark(page, !MISSES.has(i));
      await shot(page, "mid", key);
      run.steps.mid = await readFan(page);

      if (MODE === "before") {
        // The confusion: the fan bar's Done, pressed mid-deck.
        await page.locator(".uc-overlay-tools").getByRole("button", { name: "Done" }).click();
        await closed(page).catch(() => undefined);
        await sleep(700);
        await shotSection(page, "deck", "done-mid", key);
        run.steps.doneMid = await readSection(page, "deck");
      } else {
        // Start over in the fan: no marks, the first card, front up.
        await page.locator(".uc-overlay-tools").getByRole("button", { name: "Start over" }).click();
        await sleep(600);
        await shot(page, "reset-fan", key);
        run.steps.resetFan = await readFan(page);
        // Every card marked: the fan closes on the result.
        for (let i = 0; i < 12; i += 1) await mark(page, !MISSES.has(i));
        await closed(page);
        await sleep(600);
        await shotSection(page, "deck", "end", key);
        run.steps.end = { ...(await readSection(page, "deck")), focus: await page.evaluate(() => document.activeElement?.textContent?.trim() ?? null) };
        // Start over at the end, then through again, and the answer sent.
        await deck.getByRole("button", { name: "Start over" }).click();
        await sleep(600);
        await shotSection(page, "deck", "reset-end", key);
        run.steps.resetEnd = await readSection(page, "deck");
        await deck.getByRole("button", { name: /^Open / }).click();
        await page.waitForSelector(opened);
        await sleep(900);
        for (let i = 0; i < 12; i += 1) await mark(page, !MISSES.has(i));
        await closed(page);
        await sleep(400);
        await deck.locator(".uc-foot").getByRole("button", { name: /^Go again|^Done/ }).click();
        await page.waitForFunction(() => document.querySelector('[data-section="deck"] [data-mount-state]')?.getAttribute("data-mount-state") === "answered", null, { timeout: 5000 });
        await sleep(700);
        await shotSection(page, "deck", "answered", key);
        run.steps.answered = await readSection(page, "deck");
        // Start over after the answer: the reopen, then no marks.
        await deck.locator(".uc-foot").getByRole("button", { name: "Start over" }).click();
        await page.waitForFunction(() => document.querySelector('[data-section="deck"] [data-mount-state]')?.getAttribute("data-mount-state") === "open", null, { timeout: 5000 });
        await sleep(700);
        await shotSection(page, "deck", "reset-done", key);
        run.steps.resetDone = await readSection(page, "deck");
      }
      run.errors = errors;
      await context.close();
    }
  }
} finally {
  await browser.close();
  writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
}
console.log(JSON.stringify(Object.fromEntries(Object.entries(result.runs).map(([k, v]) => [k, { errors: v.errors.length, overflow: v.overflow, steps: Object.keys(v.steps) }])), null, 1));
