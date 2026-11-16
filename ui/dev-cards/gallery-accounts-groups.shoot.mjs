/**
 * Screenshots of the Accounts page with a group followed by lone rows (`gallery-accounts-groups.html`), at desktop
 * width and at 390 px on a touch device, in light and dark, with the Claude group's Used for line opened in a second
 * shot. Logs what a person would notice: sideways scroll, page errors, and each group's header and rows. Run vite from
 * `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-accounts-groups.shoot.mjs http://127.0.0.1:3434 /path/to/out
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
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 1100, false],
  ["phone", 390, 1500, true],
];

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    await page.goto(`${base}/dev-cards/gallery-accounts-groups.html?theme=${theme}`, { waitUntil: "networkidle" });
    await page.waitForSelector("body[data-gallery-ready]");
    await page.locator('[data-routing-row="openai:g1"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(out, `${tag}.png`), fullPage: true });
    console.log(
      JSON.stringify({
        shot: tag,
        title: await page.locator("h1").first().textContent(),
        sideways: await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        groups: await page.locator("[data-account-group]").count(),
        links: await page.locator("[data-group-link]").count(),
        rows: await page.locator("[data-routing-row]").count(),
      }),
    );
    // The group's Used for line, opened: each account's own panel under it.
    await page.locator("[data-group-used-for] button").click();
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(out, `${tag}-group-open.png`), fullPage: true });
    console.log(JSON.stringify({ tag, errors }));
    await context.close();
  }
}
await browser.close();
await phoneBrowser.close();
