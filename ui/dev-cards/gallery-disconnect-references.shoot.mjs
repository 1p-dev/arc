/**
 * Real-Chromium proof for T-d2857f130598 and T-763d03a052cd on `gallery-owner-billing.html`, at desktop (1280px) and
 * phone (390px), light and dark: the router's billing line set by an agent ("by an agent, confirmed"), and the dialog
 * the Accounts page opens when removing a provider's last account while things still name it. Logs the dialog's lines,
 * which removal calls the page sent, sideways scroll and page errors. Meant for a runner (`RUN_ON_IMAGE=browser`):
 *
 *   node dev-cards/gallery-disconnect-references.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

let failures = 0;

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
    const billing = page.locator('[data-owner-billing="openrouter:default"]');
    await billing.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    const billingLine = await billing.locator("[data-owner-billing-status]").innerText();
    await billing.screenshot({ path: path.join(out, `billing-by-agent-${tag}.png`) });

    // Remove the custom connection's only account: two presses, then the dialog.
    const row = page.locator('[data-routing-row="my-gateway:default"]');
    await row.getByRole("button", { name: /account actions$/ }).click();
    await page.getByRole("button", { name: /^Remove/ }).click();
    await page.getByRole("button", { name: /^Confirm remove/ }).click();
    const dialog = page.getByRole("alertdialog");
    await dialog.waitFor();
    await page.waitForTimeout(300);
    const counts = await dialog.locator("[data-disconnect-counts] li").allInnerTexts();
    const places = await dialog.locator("[data-disconnect-places] li").allInnerTexts();
    const box = await dialog.boundingBox();
    await page.screenshot({ path: path.join(out, `disconnect-dialog-${tag}.png`) });
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const facts = { shot: tag, billingLine, counts, places: places.length, dialogBox: box, sideways, errors };
    console.log(JSON.stringify(facts));
    if (
      errors.length > 0 ||
      sideways > 0 ||
      !billingLine.includes("by an agent, confirmed") ||
      counts.length !== 5 ||
      !box ||
      box.x < 0 ||
      box.x + box.width > width
    ) {
      failures += 1;
    }
    await context.close();
  }
}

await browser.close();
await phoneBrowser.close();
if (failures > 0) process.exit(1);
