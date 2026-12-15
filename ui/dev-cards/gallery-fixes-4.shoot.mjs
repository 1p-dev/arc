/**
 * Shots and measurements of the fixes-4 gallery (gallery-fixes-4.tsx) at 1280 and 390 wide. Run vite from `ui/` on a
 * free port first (`VITE_NO_HTTPS=1 npx vite --port 3397 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-fixes-4.shoot.mjs http://127.0.0.1:3397 .local/cards-shots/fixes-4/after
 *
 * Per width: `follow` (the Valletta wake turn: the card's row's first line and the scroll position before and after the
 * card grows, every frame kept), `strip` (each picture's variant and drawn size), `tabs` (the track against the card,
 * the row's scroll, page overflow, and the last tab chosen: whether it is in view), `form` (the primary's label on each
 * form, and on the last step of the two-step one). Writes `<section>-<width>.png` and result.json. Chrome is the
 * keyring-free launch (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const valued = new Set(["--widths", "--only", "--theme"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = positional[0] ?? "http://127.0.0.1:3397";
const out = path.resolve(positional[1] ?? ".");
const widths = arg("--widths", "1280,390").split(",").map(Number);
const only = arg("--only", "follow,strip,tabs,form").split(",");
const theme = arg("--theme", "light");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });

async function open(page, section) {
  await page.goto(`${base}/dev-cards/gallery-fixes-4.html?only=${section}&theme=${theme}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 30000 });
}

/** Waits until every picture in the page has loaded or failed, for at most `ms`. */
async function settlePictures(page, ms = 8000) {
  await page.waitForFunction(() => [...document.images].every((img) => img.complete), null, { timeout: ms }).catch(() => undefined);
  await sleep(400);
}

const result = { base, theme, at: new Date().toISOString() };
for (const width of widths) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: theme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const at = (result[width] = { errors });

  if (only.includes("follow")) {
    await open(page, "follow");
    await page.waitForFunction(() => (window.__frames ?? []).some((f) => f.cardHeight > 500), null, { timeout: 30000 });
    await sleep(1200);
    const frames = await page.evaluate(() => window.__frames);
    const grownAt = frames.findIndex((f) => f.cardHeight > 500);
    const before = frames[Math.max(0, grownAt - 1)];
    const end = frames[frames.length - 1];
    at.follow = { before, grown: frames[grownAt], end, lane: await page.evaluate(() => document.querySelector(".g-top h1")?.textContent ?? "") };
    writeFileSync(path.join(out, `follow-${width}-frames.json`), JSON.stringify(frames));
    await page.locator('[data-section="follow"]').screenshot({ path: path.join(out, `follow-${width}.png`) });
  }

  if (only.includes("strip")) {
    await open(page, "strip");
    await page.waitForSelector('[data-section="strip"] .uc-figure', { timeout: 30000 });
    await settlePictures(page);
    at.strip = await page.evaluate(() =>
      [...document.querySelectorAll('[data-section="strip"] .uc-figure')].map((figure) => {
        const box = figure.getBoundingClientRect();
        return { variant: figure.getAttribute("data-variant"), w: Math.round(box.width), h: Math.round(box.height) };
      }),
    );
    await page.locator('[data-section="strip"]').screenshot({ path: path.join(out, `strip-${width}.png`) });
  }

  if (only.includes("tabs")) {
    await open(page, "tabs");
    await page.waitForSelector('[data-section="tabs"] .uc-tabs [role="tab"]', { timeout: 30000 });
    await settlePictures(page);
    const measure = () =>
      page.evaluate(() => {
        const r = (el) => {
          const b = el.getBoundingClientRect();
          return { x: Math.round(b.x * 10) / 10, right: Math.round(b.right * 10) / 10, w: Math.round(b.width * 10) / 10 };
        };
        const section = document.querySelector('[data-section="tabs"]');
        const mount = section.querySelector('[data-ui-cards="mount"]');
        const track = section.querySelector(".uc-tabs > .uc-track");
        const row = track.querySelector(".uc-track-row");
        const tabs = [...row.querySelectorAll('[role="tab"]')];
        const chosen = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
        return {
          mount: r(mount),
          track: r(track),
          row: { ...r(row), scrollWidth: row.scrollWidth, clientWidth: row.clientWidth, scrollLeft: Math.round(row.scrollLeft), overflowX: getComputedStyle(row).overflowX },
          fades: { left: track.hasAttribute("data-fade-left"), right: track.hasAttribute("data-fade-right") },
          chosen: chosen ? { text: chosen.textContent, ...r(chosen) } : null,
          tabs: tabs.map((tab) => ({ text: tab.textContent, ...r(tab) })),
          page: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
        };
      });
    at.tabs = { first: await measure() };
    await page.locator('[data-section="tabs"]').screenshot({ path: path.join(out, `tabs-${width}.png`) });
    // The last tab, chosen by the keyboard from the first (pointer clicks on a tab out of view would scroll it anyway).
    await page.locator('[data-section="tabs"] [role="tab"]').first().focus();
    await page.keyboard.press("End");
    await sleep(700);
    at.tabs.last = await measure();
    await page.locator('[data-section="tabs"] .uc-tabs > .uc-track').screenshot({ path: path.join(out, `tabs-${width}-last-track.png`) });
    await page.locator('[data-section="tabs"]').screenshot({ path: path.join(out, `tabs-${width}-last.png`) });
  }

  if (only.includes("form")) {
    await open(page, "form");
    await page.waitForSelector('[data-section="form-steps"] .uc-form', { timeout: 30000 });
    await sleep(500);
    const primary = (section) => page.evaluate((s) => document.querySelector(`[data-section="${s}"] .uc-form-foot .uc-foot-actions button`)?.textContent?.trim() ?? null, section);
    at.form = { asSent: await primary("form"), noLabel: await primary("form-default"), stepsFirst: await primary("form-steps") };
    for (const section of ["form", "form-default", "form-steps"]) await page.locator(`[data-section="${section}"]`).screenshot({ path: path.join(out, `${section}-${width}.png`) });
    await page.locator('[data-section="form-steps"] .uc-form-foot .uc-foot-actions button').click();
    await sleep(700);
    at.form.stepsLast = await primary("form-steps");
    await page.locator('[data-section="form-steps"]').screenshot({ path: path.join(out, `form-steps-${width}-last.png`) });
  }

  await context.close();
}
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, (key, value) => (key === "tabs" && Array.isArray(value) ? value.length : value), 2));
