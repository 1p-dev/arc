/**
 * Screenshots of the Copy to Fold action (`gallery-memory-copy.html`): the Memory Space's page with the action in its header,
 * and the dialog as the plan, running, done, failed and interrupted, and the plan that picks up where a copy stopped, light and
 * dark, at a desktop width and at 390 px on a touch device. Each shot logs what a person would notice: sideways scroll, page
 * errors, whether the dialog's body scrolls and touch targets under 44 px on the phone. Run vite from `ui/` on a free port, then:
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
    const roots = [...document.querySelectorAll("[data-copy-dialog], [data-copy-action]")];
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
    const body = document.querySelector("[data-copy-step] > .overflow-y-auto");
    return {
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      step: document.querySelector("[data-copy-step]")?.getAttribute("data-copy-step") ?? null,
      bodyScrolls: body ? body.scrollHeight - body.clientHeight : null,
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
    const shoot = async (label, tall = false) => {
      // A phone's sheet is as tall as the window under the top row, so a whole step is the window made tall enough for it.
      if (tall && touch) await page.setViewportSize({ width, height: 1900 });
      await settle(page);
      await page.screenshot({ path: path.join(out, `${tag}-${label}.png`) });
      const facts = await measure(page, touch);
      if (tall && touch) await page.setViewportSize({ width, height });
      if (facts.pageOverflow > 0 || facts.small.length > 0 || errors.length > 0) failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-${label}`, ...facts, errors: errors.splice(0) }));
    };
    const open = async (scenario) => {
      await go(page, `${base}/dev-cards/gallery-memory-copy.html?copy=${scenario}&theme=${theme}`);
      await page.locator("[data-copy-action]").waitFor();
    };
    try {
      await open("plan");
      await shoot("page-action");

      await page.locator("[data-copy-action]").click();
      await page.locator("[data-copy-plan]").waitFor();
      await shoot("plan", true);
      // The plan can be taller than the dialog: the lower half too.
      const scrolls = await page.evaluate(() => {
        const body = document.querySelector("[data-copy-step] > .overflow-y-auto");
        if (!body || body.scrollHeight <= body.clientHeight + 4) return false;
        body.scrollTop = body.scrollHeight;
        return true;
      });
      if (scrolls) await shoot("plan-lower");
      await page.getByRole("radio", { name: /A space you already have/ }).click();
      await page.locator("[data-copy-existing]").waitFor();
      await shoot("plan-existing", true);

      for (const state of ["running", "done", "failed", "interrupted"]) {
        await open(state);
        await page.locator("[data-copy-action]").click();
        await page.locator(`[data-copy-step="${state}"]`).waitFor();
        await shoot(state, true);
        if (state === "interrupted") {
          await page.getByRole("button", { name: "Start again" }).click();
          await page.locator("[data-copy-plan]").waitFor();
          await shoot("plan-resume", true);
        }
      }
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
