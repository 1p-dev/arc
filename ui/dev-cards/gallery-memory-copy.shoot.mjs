/**
 * Screenshots of Copy to Fold on a Memory Space's page (`gallery-memory-copy.html`): the page's header with the Copy to
 * button and the pill saying how the latest copy stands (none, running, done, done with files missing, failed,
 * interrupted), and where the button lands (a chat with main, given the request and the memory-migration skill), light
 * and dark, at a desktop width and at 390 px on a touch device. Each shot logs what a person would notice: sideways
 * scroll, page errors, the pill's words and touch targets under 44 px on the phone. Run vite from `ui/` on a free port,
 * then:
 *
 *   node dev-cards/gallery-memory-copy.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// A phone's coarse pointer and no hover, which the 44 px targets key on ([@media(pointer:coarse)]).
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
let failures = 0;

async function measure(page, touch) {
  return page.evaluate((touch) => {
    const roots = [...document.querySelectorAll("[data-copy-action]")];
    const small = [];
    if (touch) {
      for (const el of roots.flatMap((root) => [root, ...root.querySelectorAll('button, a[href], input, [role="radio"], [role="checkbox"]')])) {
        if (!el.matches('button, a[href], input, [role="radio"], [role="checkbox"]')) continue;
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        // A tick or radio is one control inside a 44px label.
        const reach = el.closest("label")?.getBoundingClientRect();
        // A control may draw a 44px reach with a ::before or an inner span, which its own box does not measure.
        const before = getComputedStyle(el, "::before");
        const beforeHeight = before.position === "absolute" ? box.height + Math.abs(parseFloat(before.top) || 0) + Math.abs(parseFloat(before.bottom) || 0) : 0;
        const reachSpan = el.querySelector("[data-shell-touch-reach]")?.getBoundingClientRect();
        const h = Math.max(box.height, reach?.height ?? 0, beforeHeight, reachSpan?.height ?? 0);
        if (h < 43.5) small.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40)}: ${Math.round(box.width)}x${Math.round(h)}`);
      }
    }
    return {
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      pill: document.querySelector("[data-copy-status]")?.textContent ?? null,
      small,
    };
  }, touch);
}

/** The first load of a gallery page can make vite optimise dependencies and reload: one more try. */
async function go(page, url) {
  try {
    await page.goto(url, { waitUntil: "networkidle" });
  } catch {
    await page.waitForTimeout(1500);
    await page.goto(url, { waitUntil: "networkidle" });
  }
}

async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `copy-${name}-${theme}`;
    const shoot = async (label) => {
      await settle(page);
      await page.screenshot({ path: path.join(out, `${tag}-${label}.png`) });
      const facts = await measure(page, touch);
      if (facts.pageOverflow > 0 || facts.small.length > 0 || errors.length > 0) failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-${label}`, ...facts, errors: errors.splice(0) }));
    };
    const open = async (scenario) => {
      await go(page, `${base}/dev-cards/gallery-memory-copy.html?copy=${scenario}&theme=${theme}`);
      await page.locator("[data-copy-action]").waitFor();
    };
    try {
      for (const state of ["none", "running", "done", "partial", "failed", "interrupted"]) {
        await open(state);
        if (state !== "none") await page.locator("[data-copy-status]").waitFor();
        await shoot(`page-${state}`);
      }
      await page.locator("[data-copy-action]").click();
      await page.locator("[data-opened-chat]").waitFor();
      await shoot("opened-chat");
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-failed`, error: String(error), errors }));
      await page.screenshot({ path: path.join(out, `${tag}-failed.png`) }).catch(() => {});
    }
    await context.close();
  }
}
await browser.close();
await phoneBrowser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures > 0 ? 1 : 0);
