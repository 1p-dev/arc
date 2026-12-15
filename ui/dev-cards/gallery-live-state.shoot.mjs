/**
 * Shots of the live-state gallery (gallery-live-state.tsx) at 1280 and 390 wide, light and dark, and what the page
 * reads at each: the four kettles' buttons while Smeg's press is on its way and once it answered (fault 2), the fan's
 * bar on card 6 of the honeybee deck (fault 11), and where keyboard focus lands after a mark made with Enter (fault 6).
 * Build and serve the gallery first (from `ui/`):
 *
 *   GALLERY=gallery-live-state GALLERY_OUT=<build> npx vite build --config dev-cards/vite.gallery.config.ts
 *   GALLERY_OUT=<build> npx vite preview --config dev-cards/vite.gallery.config.ts --port 3493 --strictPort --host 127.0.0.1
 *   node ui/dev-cards/gallery-live-state.shoot.mjs http://127.0.0.1:3493 .local/cards-shots/live-state/<label> [widths] [themes]
 *
 * Writes `rows-sending-*`, `rows-answered-*`, `fan-*` (the fan on card 6, the whole viewport) and `fan-marked-*` (after
 * Enter on Knew it), and `measure.json`. Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3493";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/live-state/after");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, runs: {} };

/** Each row's name and its button as drawn: Done, busy, or a plain Shortlist; a leaving button is not counted. */
const readRows = (page, id) =>
  page.locator(`[data-section="${id}"]`).evaluate((s) =>
    [...s.querySelectorAll(".uc-row")].map((row) => {
      const button = [...row.querySelectorAll("button")].find((b) => b.getAttribute("aria-hidden") !== "true" && !b.hasAttribute("data-leaving"));
      return { name: row.querySelector(".uc-text")?.textContent ?? null, button: button ? `${button.textContent?.trim()}${button.getAttribute("aria-busy") === "true" ? " (busy)" : ""}` : null };
    }),
  );

/** The fan's bar: its words, whether the counts and the tally are drawn, and whether anything runs past the viewport. */
const readBar = (page) =>
  page.evaluate(() => {
    const bar = document.querySelector(".uc-overlay-bar");
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return st.display !== "none" && st.visibility !== "hidden" && r.width > 2 && r.height > 2 && !(st.clipPath && st.clipPath.startsWith("inset(50%"));
    };
    const counts = document.querySelector(".uc-overlay-counts");
    const tally = document.querySelector(".uc-overlay-tally");
    return {
      text: bar?.innerText.replace(/\s+/g, " ").trim() ?? null,
      countsShown: visible(counts),
      countsText: counts?.textContent ?? null,
      tallyShown: visible(tally),
      tallyText: tally ? tally.textContent : null,
      title: (() => {
        const t = document.querySelector(".uc-overlay-title");
        return t ? { width: Math.round(t.getBoundingClientRect().width), truncated: t.scrollWidth > t.clientWidth } : null;
      })(),
      overflow: bar ? Math.max(0, Math.round(bar.scrollWidth - bar.clientWidth)) : null,
      pastViewport: [...(bar?.querySelectorAll("*") ?? [])].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5).length,
    };
  });

const focusNow = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el?.tagName ?? null, label: el?.getAttribute("aria-label") ?? el?.textContent?.trim().slice(0, 40) ?? null, onBody: el === document.body };
  });

try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const key = `${width}-${theme}`;
      const context = await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 900 }, deviceScaleFactor: 1, colorScheme: theme });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
      await page.goto(`${BASE}/dev-cards/gallery-live-state.html?theme=${theme}`, { waitUntil: "load", timeout: 60000 });
      await page.waitForSelector("body[data-gallery-ready]", { timeout: 30000 });
      await sleep(900);
      const run = { errors };
      for (const id of ["rows-sending", "rows-answered"]) {
        run[id] = await readRows(page, id);
        await page.locator(`[data-section="${id}"]`).screenshot({ path: path.join(OUT, `${id}-${key}.png`) });
      }
      run.pageOverflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));

      // The fan: the deck opens on the first card not marked (card 6).
      await page.locator('[data-section="deck-mid"] .uc-deck').click();
      await page.waitForSelector('.uc-fan-card[data-turn="front"]', { timeout: 5000 });
      await sleep(1000);
      run.fan = await readBar(page);
      run.fanCard = await page.locator(".uc-fan-card[data-turn]").getAttribute("aria-label");
      await page.screenshot({ path: path.join(OUT, `fan-${key}.png`) });

      // A mark from the keyboard: Enter turns the card, Tab reaches Knew it, Enter marks it.
      await page.locator(".uc-fan-card[data-turn]").focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector('.uc-fan-card[data-turn="back"]', { timeout: 5000 });
      await sleep(400);
      for (let i = 0; i < 4; i += 1) {
        const at = await focusNow(page);
        if (at.label === "Knew it") break;
        await page.keyboard.press("Tab");
      }
      run.beforeMark = await focusNow(page);
      await page.keyboard.press("Enter");
      await sleep(700);
      run.afterMark = await focusNow(page);
      run.fanAfterMark = await readBar(page);
      await page.screenshot({ path: path.join(OUT, `fan-marked-${key}.png`) });
      result.runs[key] = run;
      await context.close();
    }
  }
} finally {
  await browser.close();
  writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
}
console.log(JSON.stringify(Object.fromEntries(Object.entries(result.runs).map(([k, r]) => [k, { errors: r.errors.length, sending: r["rows-sending"].map((x) => x.button), answered: r["rows-answered"].map((x) => x.button), fan: r.fan, card: r.fanCard, before: r.beforeMark?.label, after: r.afterMark }]))));
