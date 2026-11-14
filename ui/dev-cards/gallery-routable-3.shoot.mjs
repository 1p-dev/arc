/**
 * Shoots Agent Models' Default tab gallery (gallery-routable-3.tsx), light and dark, at a desktop width and at 360 px
 * on a touch device: the tab at rest, the effort control open, the kept-out key's group open with the question a
 * model that bills asks, a rule's chain refusing a blocked fallback, and the chat picker's marks. It also measures
 * what the frame promises: no sideways scroll, each model drawn once, and 44 px targets on a phone. Run vite from
 * `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-routable-3.shoot.mjs http://127.0.0.1:3436 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3436";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// A phone's coarse pointer and no hover, which the 44 px targets key on ([@media(pointer:coarse)]).
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1100, 900, false],
  ["phone", 360, 780, true],
];
let failed = false;

async function open(page, theme, only, extra = "") {
  await page.goto(`${base}/dev-cards/gallery-routable-3.html?theme=${theme}&only=${only}${extra}`, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;

    await open(page, theme, "default-tab");
    await page.screenshot({ path: path.join(out, `${tag}-1-default-tab.png`), fullPage: true });

    // Every group open: each model is drawn once on the tab, and nothing scrolls sideways.
    const closed = page.locator("[data-chat-group] > button[aria-expanded=false]");
    while ((await closed.count()) > 0) await closed.first().click();
    await page.waitForTimeout(150);
    const facts = await page.evaluate(() => {
      const names = [
        ...[...document.querySelectorAll("[data-routing-row]")].map((row) => row.querySelector("p")?.textContent ?? ""),
        ...[...document.querySelectorAll("[data-chat-model] label > span:first-child")].map((el) => el.textContent ?? ""),
      ];
      const twice = names.filter((n, i) => names.indexOf(n) !== i);
      const overflow = document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth;
      const small = [];
      const check = (el, what) => {
        const box = el.getBoundingClientRect();
        if (box.height > 0 && box.height < 44) small.push(`${what} ${Math.round(box.height)}px`);
      };
      for (const el of document.querySelectorAll("[data-chat-model]")) check(el, `model row ${el.getAttribute("data-chat-model")}`);
      for (const el of document.querySelectorAll("[data-chat-group] > button")) check(el, "group header");
      for (const el of document.querySelectorAll("[data-routing-row] [role=button][aria-label^=Reorder], [data-effort-button], [data-routing-row] button[aria-label^=Remove]")) check(el, el.getAttribute("aria-label") ?? "control");
      return { models: names.length, twice, overflow, small, coarse: matchMedia("(pointer: coarse)").matches };
    });
    await page.screenshot({ path: path.join(out, `${tag}-2-all-groups-open.png`), fullPage: true });

    await open(page, theme, "default-tab");
    await page.getByRole("button", { name: /^Effort for Claude Sonnet/ }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${tag}-3-effort.png`), fullPage: !touch });

    await open(page, theme, "default-tab");
    await page.locator('[data-chat-group="openai"] > button').click();
    await page.locator('[data-chat-group="openai"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(out, `${tag}-4-kept-out-key.png`), fullPage: true });
    await page.getByRole("switch", { name: /^GPT-5 nano/ }).click();
    await page.getByRole("alertdialog").waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${tag}-5-asks-once.png`) });

    await open(page, theme, "rule");
    await page.getByRole("button", { name: "Add model" }).first().click();
    await page.getByRole("button", { name: "Use Claude Opus" }).click();
    await page.locator("[data-chain-refusal]").waitFor();
    await page.screenshot({ path: path.join(out, `${tag}-6-rule-refusal.png`), fullPage: true });

    await open(page, theme, "chat-picker");
    await page.screenshot({ path: path.join(out, `${tag}-7-chat-picker.png`), fullPage: true });
    const pickerWords = await page.evaluate(() => ({
      manualOnly: document.body.innerText.includes("Manual only"),
      onlyWhenPicked: (document.body.innerText.match(/Only when picked/g) ?? []).length,
    }));

    await open(page, theme, "effort-tab");
    await page.getByRole("button", { name: /^Effort for Claude Opus/ }).waitFor();
    await page.screenshot({ path: path.join(out, `${tag}-8-effort-tab.png`), fullPage: true });
    const effortTab = await page.evaluate(() => ({
      dropdowns: document.querySelectorAll('[role=combobox][aria-label^="Effort default for"]').length,
      overflow: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
      small: [...document.querySelectorAll("[data-effort-button]")]
        .map((el) => Math.round(el.getBoundingClientRect().height))
        .filter((h) => h < 44),
    }));
    await page.getByRole("button", { name: /^Effort for Claude Opus/ }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${tag}-9-effort-tab-open.png`), fullPage: !touch });

    // The admin picker's rows hold the capability badges' buttons inside their own: older than this page, and left as it was.
    const known = (text) => text.includes("validateDOMNesting") && text.includes("ModelCapabilityBadges");
    const fresh = errors.filter((text) => !known(text));
    const bad =
      facts.twice.length > 0 ||
      facts.overflow > 0 ||
      (touch && facts.small.length > 0) ||
      fresh.length > 0 ||
      pickerWords.manualOnly ||
      pickerWords.onlyWhenPicked !== 2 ||
      effortTab.dropdowns > 0 ||
      effortTab.overflow > 0 ||
      (touch && effortTab.small.length > 0);
    if (bad) failed = true;
    console.log(JSON.stringify({ tag, ...facts, small: touch ? facts.small : undefined, pickerWords, effortTab, errors: fresh, known: errors.length - fresh.length }));
    await context.close();
  }
}
await browser.close();
await phoneBrowser.close();
process.exit(failed ? 1 : 0);
