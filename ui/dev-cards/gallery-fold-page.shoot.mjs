/**
 * Shoots the Fold Community page's gallery (gallery-fold-page.tsx): the full page at a desktop width and at 390 px on
 * a touch device, light and dark; the empty, not-connected, error and loading states; the page opened on one index;
 * a filter; the week's tokens; and a pause from a row's button, with what it wrote. It also checks what a screenshot
 * cannot: every control has a name, nothing scrolls sideways, and on a phone every button on the page's sections is
 * at least 44 px and every link 24 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-fold-page.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-fold-page.html?${query}`, { waitUntil: "networkidle" });
  await tab.waitForSelector("body[data-gallery-ready]");
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(400);
  return { tab, errors };
}

/** The whole page: the scroll container's height becomes the viewport's, so nothing below the fold is cut. */
async function shootWhole(tab, width, file) {
  const height = await tab.evaluate(() => {
    const scroller = document.querySelector(".page-backdrop");
    return Math.max(scroller?.scrollHeight ?? 0, document.body.scrollHeight);
  });
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 6000) });
  await tab.waitForTimeout(200);
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone 44 px targets on the page's sections. */
async function checks(tab, tag, phone) {
  const result = await tab.evaluate((isPhone) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();
    const controls = [...document.querySelectorAll('button, a[href], input, [role="button"], [role="radio"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.id : named(el)))
      .map((el) => el.outerHTML.slice(0, 120));
    // Buttons take a 44 px press on a phone; the links in a row's text take 24 px (WCAG 2.5.8); the segmented
    // control is the house's 34 px track, the same on every page.
    const floor = (el) => (el.tagName === "A" ? 23.5 : 43.5);
    const small = isPhone
      ? [...document.querySelectorAll('[data-fold-page] button:not([role="radio"]), [data-fold-page] a[href]')]
          .filter(visible)
          .filter((el) => el.getBoundingClientRect().height < floor(el))
          .map((el) => `${el.getAttribute("aria-label") ?? el.textContent?.trim()} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    return { unnamed, small, overflow };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const theme of ["light", "dark"]) {
    const { tab, errors } = await open(context, `state=full&theme=${theme}`);
    const tag = `full-${size}-${theme}`;
    await checks(tab, tag, touch);
    await shootWhole(tab, width, `${tag}.png`);
    if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
    await tab.close();
  }
  for (const state of ["empty", "unconfigured", "error", "loading"]) {
    const { tab, errors } = await open(context, `state=${state}`);
    const tag = `${state}-${size}`;
    await checks(tab, tag, touch);
    await tab.screenshot({ path: path.join(out, `${tag}.png`) });
    console.log("wrote", `${tag}.png`);
    if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
    await tab.close();
  }
  await context.close();
}

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

{
  // Opened on one index: the row is brought into view and marked.
  const { tab } = await open(context, "state=full&project=f-g1");
  await tab.waitForTimeout(600);
  await tab.screenshot({ path: path.join(out, "project-desktop.png") });
  console.log("wrote project-desktop.png");
  await tab.close();
}

{
  // A filter, then the week's tokens.
  const { tab } = await open(context, "state=full");
  const filter = tab.locator("[data-page-filter-input], #fold-project-search").first();
  await filter.fill("mai");
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "filter-desktop.png") });
  console.log("wrote filter-desktop.png");
  const week = tab.getByRole("radio", { name: "7 days" });
  if ((await week.count()) > 0) {
    await filter.fill("");
    await week.click();
    await tab.waitForTimeout(400);
    await tab.screenshot({ path: path.join(out, "week-desktop.png") });
    console.log("wrote week-desktop.png");
  }
  await tab.close();
}

{
  // A row's pause: the dialog, then one hour, which writes one pause for that index.
  const { tab } = await open(context, "state=full");
  const row = tab.locator('[data-runtime-id="rt-mai"]');
  await row.getByRole("button", { name: /^Pause/ }).click();
  await tab.getByRole("dialog").waitFor();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "pause-dialog-desktop.png") });
  console.log("wrote pause-dialog-desktop.png");
  await tab.getByRole("dialog").getByRole("button", { name: "Pause indexing" }).click();
  await tab.waitForTimeout(600);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "pause", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "fold.runtime.pause" && wrote[0].runtime_ids?.[0] === "rt-mai")) {
    failures.push(`pause wrote ${JSON.stringify(wrote)}`);
  }
  await tab.screenshot({ path: path.join(out, "after-pause-desktop.png") });
  console.log("wrote after-pause-desktop.png");
  await tab.close();
}

await context.close();
await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
