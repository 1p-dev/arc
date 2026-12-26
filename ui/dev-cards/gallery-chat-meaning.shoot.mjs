/**
 * Shoots the Search chats by meaning gallery (gallery-chat-meaning-page.tsx): every status of the page at a desktop
 * width and at 390 px on a touch device, light and dark (off, starting with no pace yet, embedding with the time
 * left, up to date with and without the last embedding's time, paused for a switched-off account, a model turned off for Memory search, a failed round and
 * a silent chat index, and the rebuild offer), the loading skeleton and the failed read; then the switch turned on
 * and the rebuild asked and confirmed, with what each wrote. It also checks what a screenshot cannot: every control
 * has a name, nothing scrolls sideways, and on a phone every button on the page is at least 44 px. Run vite from `ui/`
 * on a free port, then:
 *
 *   node dev-cards/gallery-chat-meaning.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

const STATES = ["off", "starting", "embedding", "done", "done-unknown", "paused-account", "paused-turned-off", "paused-ignored", "paused-off-and-ignored", "paused-failed", "paused-index", "rebuild"];
const ONCE = ["loading", "error"];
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
  await tab.goto(`${base}/dev-cards/gallery-chat-meaning-page.html?${query}`, { waitUntil: "networkidle" });
  await tab.waitForSelector("body[data-gallery-ready]");
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(400);
  return { tab, errors };
}

async function shoot(tab, file) {
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** The whole page: the scroll container's height becomes the viewport's, so nothing below the fold is cut. */
async function shootWhole(tab, width, file) {
  const height = await tab.evaluate(() => {
    const scroller = document.querySelector(".page-backdrop");
    return Math.max(scroller?.scrollHeight ?? 0, document.body.scrollHeight);
  });
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 6000) });
  await tab.waitForTimeout(200);
  await shoot(tab, file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone 44 px targets on the page's body. */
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
    const controls = [...document.querySelectorAll('button, a[href], [role="switch"], [role="progressbar"]')].filter(visible);
    const unnamed = controls.filter((el) => !named(el)).map((el) => el.outerHTML.slice(0, 120));
    // Buttons and links drawn as buttons take a 44 px press on a phone; a link inside a line of text is exempt
    // (WCAG 2.5.8). A switch counts its press area (its ::before), which the measure cannot see, so it is left out.
    const scope = document.querySelector("[data-chat-meaning-page]");
    const small =
      isPhone && scope
        ? [...scope.querySelectorAll("button:not([role='switch']), a[href]")]
            .filter(visible)
            .filter((el) => !(el.tagName === "A" && el.closest("p")))
            .filter((el) => el.getBoundingClientRect().height < 43.5)
            .map((el) => `${el.textContent?.trim()} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`)
        : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(
      document.documentElement.scrollWidth - window.innerWidth,
      scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
    );
    return { unnamed, small, overflow };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const state of STATES) {
    for (const theme of ["light", "dark"]) {
      const { tab, errors } = await open(context, `state=${state}&theme=${theme}`);
      const tag = `${state}-${size}-${theme}`;
      await checks(tab, tag, touch);
      await shootWhole(tab, width, `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  for (const state of ONCE) {
    const { tab, errors } = await open(context, `state=${state}`);
    const tag = `${state}-${size}`;
    await checks(tab, tag, touch);
    await shoot(tab, `${tag}.png`);
    if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
    await tab.close();
  }
  await context.close();
}

const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));
const expectWrites = async (tab, move, check) => {
  await tab.waitForTimeout(500);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move, wrote }));
  if (!check(wrote)) failures.push(`${move} wrote ${JSON.stringify(wrote)}`);
};

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  {
    // Off, then switched on: the progress block appears under the switch.
    const { tab } = await open(context, "state=off");
    await tab.getByRole("switch", { name: "Search chats by meaning" }).click();
    await expectWrites(tab, `switch-on-${size}`, (w) => w.length === 1 && w[0].method === "chatMeaning.set" && w[0].on === true);
    await tab.waitForSelector("[data-chat-meaning-progress]");
    await shootWhole(tab, width, `switched-on-${size}.png`);
    await tab.close();
  }
  {
    // The rebuild asks first, then rebuilds on the model it named.
    const { tab } = await open(context, "state=rebuild");
    await tab.getByRole("button", { name: "Rebuild on Gemini Embedding 2…" }).click();
    await tab.getByRole("alertdialog").waitFor();
    await tab.waitForTimeout(300);
    await shoot(tab, `rebuild-dialog-${size}.png`);
    await tab.getByRole("alertdialog").getByRole("button", { name: "Rebuild on Gemini Embedding 2" }).click();
    await expectWrites(tab, `rebuild-${size}`, (w) => w.length === 1 && w[0].method === "chatMeaning.rebuild" && w[0].to === "gemini/gemini-embedding-2");
    await tab.setViewportSize({ width, height });
    await shootWhole(tab, width, `after-rebuild-${size}.png`);
    await tab.close();
  }
  await context.close();
}

await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
