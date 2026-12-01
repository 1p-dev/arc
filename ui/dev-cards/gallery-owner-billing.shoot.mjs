/**
 * Offline real-Chromium UI proof for A-1129-01 (`gallery-owner-billing.html`),
 * at desktop (1280px) and phone (390px) in light and dark themes.
 * Logs sideways scroll, page/console errors, owner-billing controls, and model
 * billing chips. Meant for a runner (`RUN_ON_IMAGE=browser`).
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
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 1200, false],
  ["phone", 390, 1600, true],
];

let totalErrors = 0;

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({
      viewport: { width, height },
      hasTouch: touch,
      isMobile: touch,
      colorScheme: theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    await page.goto(`${base}/dev-cards/gallery-owner-billing.html?theme=${theme}`, { waitUntil: "networkidle" });
    await page.waitForSelector("body[data-gallery-ready]");
    await page.locator('[data-owner-billing="openrouter:default"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${tag}.png`), fullPage: true });
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const controls = await page.locator("[data-owner-billing]").count();
    const mixedBadges = await page.locator('[data-billing="mixed"]').count();
    const inYourPlanChips = await page.locator('[data-billing="in_your_plan"]').count();
    console.log(JSON.stringify({ shot: tag, sideways, controls, mixedBadges, inYourPlanChips, errors }));
    totalErrors += errors.length + (sideways > 0 ? 1 : 0);
    await context.close();
  }
}

await browser.close();
await phoneBrowser.close();
if (totalErrors > 0) process.exit(1);
