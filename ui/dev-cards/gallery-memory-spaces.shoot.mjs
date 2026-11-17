/**
 * Screenshots of the Memories page's one list of memory spaces (`gallery-project-lists.html?page=memories&accounts=on`) and
 * the Add an account dialog's spaces step (`gallery-memory-spaces-step.html`), light and dark, at a desktop width and at
 * 390 px on a touch device: the list as it opens, the kind filter on Fold, a connected memory's card, and the spaces step
 * as it opens, with a space ticked and with a refusal on a row. Each shot logs what a person would notice: sideways scroll,
 * page errors, the kind labels and tabs on screen, and touch targets under 44 px on the phone. Run vite from `ui/` on a free
 * port, then:
 *
 *   node dev-cards/gallery-memory-spaces.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

async function measure(page, touch, scope) {
  return page.evaluate(
    ([touch, scope]) => {
      // Only what this change drew: the page's older controls are not measured here.
      const roots = [...document.querySelectorAll(scope)];
      const small = [];
      if (touch) {
        for (const el of roots.flatMap((root) => [...root.querySelectorAll('button, a[href], input, [role="tab"], [role="combobox"], [role="checkbox"], [role="radio"]')])) {
          const box = el.getBoundingClientRect();
          if (box.width === 0 || box.height === 0) continue;
          // A tick or radio is one control inside a 44px label.
          const reach = el.closest("label")?.getBoundingClientRect();
          // A control may draw a 44px reach with a ::before, which its own box does not measure.
          const before = getComputedStyle(el, "::before");
          const beforeHeight = before.position === "absolute" ? box.height + Math.abs(parseFloat(before.top) || 0) + Math.abs(parseFloat(before.bottom) || 0) : 0;
          const h = Math.max(box.height, reach?.height ?? 0, beforeHeight);
          if (h < 43.5) small.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40)}: ${Math.round(box.width)}x${Math.round(h)}`);
        }
      }
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        kindChips: [...document.querySelectorAll("[data-space-kind]")].map((el) => el.getAttribute("data-space-kind")),
        kindTabs: [...document.querySelectorAll("[data-space-filters] [role=tab]")].map((el) => el.textContent?.trim()),
        cards: document.querySelectorAll("[data-connected-memory], main .grid > div").length,
        small,
      };
    },
    [touch, scope],
  );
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
  await page.waitForTimeout(450);
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    const shoot = async (label, scope = "[data-space-filters], [data-connected-memory], [data-connected-memory-card]", full = false) => {
      // The page scrolls inside itself, so a whole-page shot is the viewport made tall enough for it.
      if (full) await page.setViewportSize({ width, height: 2600 });
      await settle(page);
      await page.screenshot({ path: path.join(out, `${tag}-${label}.png`) });
      if (full) await page.setViewportSize({ width, height });
      const facts = await measure(page, touch, scope);
      if (facts.pageOverflow > 0 || facts.small.length > 0 || errors.length > 0) failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-${label}`, ...facts, errors: errors.splice(0) }));
    };
    try {
      await go(page, `${base}/dev-cards/gallery-project-lists.html?page=memories&accounts=on&theme=${theme}`);
      await page.getByText("Launch notes").first().waitFor();
      await shoot("list", undefined, true);

      await page.getByRole("tab", { name: /^Fold 2$/ }).click();
      await shoot("kind-fold", undefined, true);
      await page.getByRole("tab", { name: /^All \d/ }).click();

      // The tag menu: choosing kitchen leaves the two Memory Spaces carrying it.
      await page.getByRole("combobox", { name: "Tag" }).click();
      await shoot("tag-menu", "[data-space-filters]");
      await page.getByRole("option", { name: /kitchen/ }).click();
      await shoot("tag-kitchen", undefined, true);
      await page.getByRole("combobox", { name: "Tag" }).click();
      await page.getByRole("option", { name: "All tags" }).click();

      await page.getByRole("button", { name: "Open Launch notes" }).click();
      await page.locator("[data-connected-memory-card]").waitFor();
      await shoot("card", "[data-connected-memory-card]");
      await page.keyboard.press("Escape");

      await go(page, `${base}/dev-cards/gallery-memory-spaces-step.html?theme=${theme}`);
      await page.locator("[data-memory-spaces-step]").waitFor();
      await shoot("spaces-step", "[data-memory-spaces-step]");
      await page.getByRole("checkbox", { name: "Connect Launch notes" }).click();
      await shoot("spaces-step-ticked", "[data-memory-spaces-step]");
      await page.getByRole("checkbox", { name: "All projects" }).click();
      await page.getByRole("checkbox", { name: "Connect Style guide" }).click();
      await page.getByRole("checkbox", { name: "All projects" }).nth(1).click();
      await page.getByRole("button", { name: "Connect 2 and continue" }).click();
      await page.locator("[data-space-refused]").waitFor();
      await shoot("spaces-step-refused", "[data-memory-spaces-step]");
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
