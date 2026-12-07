/**
 * Real-Chromium proof that the composer's voice controls draw squircles like their neighbours (Frank, 7 Dec 2026 16:07:
 * "the voice button on the chat input - the rounded borders are not squirkles.. they're round"). Shoots, light and dark:
 * the full composer of the real chat page (`gallery-chat-settings.html`) at Frank's laptop window (946×530) and a phone
 * (390×844), with a close crop of its action row; and every voice state (`gallery-composer-voice.html`). Reads each
 * control's computed corner shape and fails when a mic, its arrow, the listening pill, its buttons or the notices are not squircles,
 * when a dot or the loop badge is not round, or on a page error. A failed load fails the states page; on the borrowed
 * chat page it is listed (by status and path) but not failed, as that gallery's own stand-ins answer some with 500s on
 * main too. Meant for a runner (`RUN_ON_IMAGE=browser`):
 *
 *   node dev-cards/gallery-composer-voice.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * `EXPECT=0` records without failing (for a before run on main's controls).
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
const expectPass = process.env.EXPECT !== "0";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// The runner has no Inter and its `sans-serif` is a monospace face; a proportional face is closer to what Frank sees.
const SANS = 'body, button { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const fail = (tag, why) => {
  failures += 1;
  console.log(`FAIL ${tag}: ${why}`);
};

/** In the page: each matching element's corner shape, as "squircle", "round" or the raw computed value. */
function readShapes(selector) {
  return [...document.querySelectorAll(selector)].map((el) => {
    const style = getComputedStyle(el);
    const raw = style.getPropertyValue("corner-top-left-shape") || style.getPropertyValue("corner-shape");
    const shape = /squircle|superellipse\(2\)/u.test(raw) ? "squircle" : /round|superellipse\(1\)/u.test(raw) ? "round" : raw;
    return {
      id: el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.tagName.toLowerCase(),
      shape,
      raw,
      radius: style.borderTopLeftRadius,
    };
  });
}

async function openPage(context, url, ready) {
  const page = await context.newPage();
  const errors = [];
  const failedLoads = new Set();
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  // A resource that fails to load is logged once by its response below (with its address), not by its console line.
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) errors.push(message.text().slice(0, 300));
  });
  page.on("response", (response) => {
    if (response.status() >= 400) failedLoads.add(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.waitForSelector(ready, { timeout: 60_000 });
  await page.addStyleTag({ content: SANS });
  await page.addScriptTag({ content: `window.__readShapes = ${readShapes.toString()};` });
  await sleep(600);
  return { page, errors, failedLoads };
}

for (const theme of ["light", "dark"]) {
  // The full composer on the real chat page.
  for (const [name, width, height, touch] of [
    ["laptop", 946, 530, false],
    ["phone", 390, 844, true],
  ]) {
    const tag = `composer-${name}-${theme}`;
    const context = await browser.newContext({
      viewport: { width, height },
      hasTouch: touch,
      isMobile: touch,
      colorScheme: theme,
      deviceScaleFactor: 2,
    });
    const { page, errors, failedLoads } = await openPage(
      context,
      `${base}/dev-cards/gallery-chat-settings.html?theme=${theme}`,
      '[data-testid="composer-mic-button"]',
    );
    const facts = await page.evaluate(() => ({
      supported: CSS.supports("corner-shape", "squircle"),
      actions: window.__readShapes("[data-composer-actions] button, [data-testid=composer-mic-split]"),
    }));
    await page.screenshot({ path: `${out}/${tag}.png` });
    // At rest the mic has no fill, so its corners show only under the pointer: hover it for the close crop.
    await page.locator('[data-composer-actions] [data-testid="composer-mic-button"]').hover({ timeout: 3000 }).catch(() => {});
    await sleep(300);
    const row = await page.locator("[data-composer-actions]").boundingBox();
    if (row) {
      const x = Math.max(0, row.x - 12);
      const y = Math.max(0, row.y - 10);
      await page.screenshot({
        path: `${out}/${tag}-row.png`,
        clip: { x, y, width: Math.min(width - x, row.width + 24), height: Math.min(height - y, row.height + 20) },
      });
    }
    console.log(JSON.stringify({ shot: tag, ...facts, errors, failedLoads: [...failedLoads].slice(0, 12) }));
    if (!facts.supported) fail(tag, "this Chromium has no corner-shape: the shot cannot show the difference");
    if (!facts.actions.some((a) => /^composer-mic/u.test(a.id))) fail(tag, "no mic in the composer");
    for (const a of facts.actions) if (a.shape !== "squircle") fail(tag, `${a.id} is ${a.shape}, not a squircle`);
    if (errors.length > 0) fail(tag, `page errors ${errors.length}`);
    await context.close();
  }

  // Every voice state beside a squircle neighbour, at 3× so the corners read.
  const tag = `states-${theme}`;
  const context = await browser.newContext({ viewport: { width: 640, height: 540 }, colorScheme: theme, deviceScaleFactor: 3 });
  const { page, errors, failedLoads } = await openPage(
    context,
    `${base}/dev-cards/gallery-composer-voice.html?theme=${theme}`,
    "body[data-gallery-ready] [data-testid=dictation-vu-pill]",
  );
  const facts = await page.evaluate(() => ({
    controls: window.__readShapes(
      "[data-testid=composer-mic-split], [data-testid=composer-mic-button], [data-testid=composer-mic-options-trigger], [data-testid=dictation-vu-pill], [data-testid=dictation-vu-pill] button, [data-testid=dictation-loop-paused], [data-testid=dictation-max-duration-notice], [data-neighbour]",
    ),
    dots: window.__readShapes(
      // The phone mic's loop badge is a span; the desktop split's loop mark is a bare icon with no shape of its own.
      "[data-testid=dictation-live-dot], span[data-testid=composer-mic-loop-mark], [data-testid=dictation-sending-countdown] > span[aria-hidden]",
    ),
  }));
  await page.screenshot({ path: `${out}/${tag}.png`, fullPage: true });
  console.log(JSON.stringify({ shot: tag, ...facts, errors, failedLoads: [...failedLoads] }));
  for (const id of ["dictation-loop-paused", "dictation-max-duration-notice"]) {
    if (!facts.controls.some((c) => c.id === id)) fail(tag, `no ${id} shown`);
  }
  if (failedLoads.size > 0) fail(tag, `failed loads ${[...failedLoads].join(", ")}`);
  for (const c of facts.controls) if (c.shape !== "squircle") fail(tag, `${c.id} is ${c.shape}, not a squircle`);
  if (facts.dots.length < 3) fail(tag, `only ${facts.dots.length} dots and badges found`);
  for (const d of facts.dots) if (d.shape !== "round") fail(tag, `dot ${d.id} is ${d.shape}, not round`);
  if (errors.length > 0) fail(tag, `page errors ${errors.length}`);
  await context.close();
}

await browser.close();
console.log(`SHOOT-FAILURES ${failures}`);
if (failures > 0 && expectPass) process.exit(1);
