/**
 * Screenshots of the Providers page's Used for gallery (routing experience, lane 5), light and dark, at a desktop
 * width and at 360 px on a touch device: the page as frame 1 draws it, the dialog that asks once before a use that
 * can bill, a key just added with its step closed early, and the last step itself (frame 2), before and after a
 * switch. Each shot logs what a person would notice: sideways scroll, page errors, and touch targets under 44 px.
 * Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-providers-used-for.shoot.mjs http://127.0.0.1:3434 /path/to/out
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
// A phone's coarse pointer and no hover, which the 44 px targets key on ([@media(pointer:coarse)]): a touch context
// alone leaves Chromium's primary pointer fine.
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1100, 900, false],
  ["phone", 360, 780, true],
];
const url = (theme, state) => `${base}/dev-cards/gallery-providers-used-for.html?theme=${theme}${state ? `&state=${state}` : ""}`;

async function ready(page) {
  await page.waitForSelector("body[data-gallery-ready]");
  await page.waitForSelector("[data-used-for]");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

/** What a person would notice: sideways scroll, and on a touch screen the controls in `scope` under 44 px. */
async function measure(page, scope, touch) {
  return page.evaluate(
    ({ scope, touch }) => {
      const root = document.querySelector(scope) ?? document.body;
      const small = [];
      if (touch) {
        for (const el of root.querySelectorAll('button, [role="switch"], a[href]')) {
          const box = el.getBoundingClientRect();
          if (box.width === 0) continue;
          // A switch reaches 44 px through its own hit area (a ::before standing past it).
          const before = getComputedStyle(el, "::before");
          const reach = before.content !== "none" && before.position === "absolute" ? box.height + 2 * Math.abs(parseFloat(before.top) || 0) : box.height;
          if (Math.min(reach, Math.max(box.width, 44)) < 44) small.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim()}: ${Math.round(reach)}px`);
        }
      }
      return { overflow: document.documentElement.scrollWidth - window.innerWidth, coarse: matchMedia("(pointer: coarse)").matches, small };
    },
    { scope, touch },
  );
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    const log = async (shot, scope) => console.log(JSON.stringify({ shot: `${tag}-${shot}`, ...(await measure(page, scope, touch)) }));

    // Frame 1: the page, the key's panel open by itself, the subscriptions one line each.
    await page.goto(url(theme), { waitUntil: "networkidle" });
    await ready(page);
    await page.screenshot({ path: path.join(out, `${tag}-1-page.png`), fullPage: true });
    await log("1-page", "[data-gallery-page]");

    // A use that can bill asks once before it is switched on.
    await page.locator('[data-used-for="openai:default"]').getByRole("switch", { name: /^Chat:/ }).click();
    await page.getByRole("alertdialog").waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${tag}-2-asks-once.png`) });
    await log("2-asks-once", '[role="alertdialog"]');
    await page.getByRole("button", { name: "Keep it for when I pick it" }).click();

    // Memory search switched off where an index is built on the key: the runtime holds it, and the panel asks.
    await page.locator('[data-used-for="openai:default"]').getByRole("switch", { name: /^Memory search:/ }).click();
    await page.locator("[data-rebuild-ask]").waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${tag}-7-memory-search-asks.png`) });
    await log("7-memory-search-asks", '[role="alertdialog"]');
    await page.getByRole("button", { name: "Keep it on" }).click();

    // A key just added whose step was closed before Done: nothing that bills is on, and its row offers the step.
    await page.goto(url(theme, "added"), { waitUntil: "networkidle" });
    await ready(page);
    await page.screenshot({ path: path.join(out, `${tag}-3-step-offered.png`), fullPage: true });
    await log("3-step-offered", "[data-gallery-page]");

    // Frame 2: the last step.
    await page.getByRole("button", { name: "Choose what it is used for" }).click();
    await page.getByRole("dialog").getByText("OpenAI API key is connected").waitFor();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${tag}-4-last-step.png`) });
    await log("4-last-step", '[role="dialog"]');
    await page.getByRole("dialog").getByRole("switch", { name: /^Chat:/ }).click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `${tag}-5-last-step-chat-on.png`) });
    await page.getByRole("dialog").getByRole("switch", { name: /^Chat:/ }).click();

    // Done: the page reads the runtime back, as frame 1.
    await page.getByRole("button", { name: "Done: 2 uses will bill per use" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${tag}-6-after-done.png`), fullPage: true });
    await log("6-after-done", "[data-gallery-page]");

    console.log(JSON.stringify({ tag, errors }));
    await context.close();
  }
}
await browser.close();
await phoneBrowser.close();
