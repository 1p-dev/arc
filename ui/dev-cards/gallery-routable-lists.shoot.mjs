/**
 * Screenshots of the routing list gallery, light and dark, at a desktop width and at 360 px on a touch device, at rest
 * and mid-drag. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-routable-lists.shoot.mjs http://127.0.0.1:3433 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3433";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const SIZES = [
  ["desktop", 1100, 900, false],
  ["phone", 360, 780, true],
];

async function ready(page) {
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    await page.goto(`${base}/dev-cards/gallery-routable-lists.html?theme=${theme}`, { waitUntil: "networkidle" });
    await ready(page);
    await page.screenshot({ path: path.join(out, `${tag}-1-all.png`), fullPage: true });

    // A drag in progress: the second row of the kind page, held over the lower list.
    await page.goto(`${base}/dev-cards/gallery-routable-lists.html?theme=${theme}&only=kind`, { waitUntil: "networkidle" });
    await ready(page);
    const grip = await page.getByLabel("Reorder Gemini image, or press for options").boundingBox();
    const lower = await page.getByRole("list", { name: "Only when you pick it", exact: true }).boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 20, grip.y + grip.height / 2 + 12, { steps: 3 });
    await page.mouse.move(grip.x + 20, lower.y + lower.height - 8, { steps: 10 });
    await page.screenshot({ path: path.join(out, `${tag}-2-drag.png`), fullPage: true });
    await page.mouse.up();

    // The empty lower list, with a drag over it.
    await page.goto(`${base}/dev-cards/gallery-routable-lists.html?theme=${theme}&only=empty-lower`, { waitUntil: "networkidle" });
    await ready(page);
    await page.screenshot({ path: path.join(out, `${tag}-3-empty-lower.png`), fullPage: true });
    const g2 = await page.getByLabel("Reorder gpt-image-2").boundingBox();
    const zone = await page.locator("[data-empty-list=notRoutable]").boundingBox();
    await page.mouse.move(g2.x + g2.width / 2, g2.y + g2.height / 2);
    await page.mouse.down();
    await page.mouse.move(g2.x + 20, g2.y + g2.height / 2 + 12, { steps: 3 });
    await page.mouse.move(zone.x + zone.width / 2, zone.y + zone.height / 2, { steps: 10 });
    await page.screenshot({ path: path.join(out, `${tag}-4-empty-lower-drag.png`), fullPage: true });
    await page.mouse.up();

    await page.goto(`${base}/dev-cards/gallery-routable-lists.html?theme=${theme}&only=fix`, { waitUntil: "networkidle" });
    await ready(page);
    await page.screenshot({ path: path.join(out, `${tag}-5-fix-and-test.png`), fullPage: true });

    await page.goto(`${base}/dev-cards/gallery-routable-lists.html?theme=${theme}&only=chain`, { waitUntil: "networkidle" });
    await ready(page);
    await page.screenshot({ path: path.join(out, `${tag}-6-chain.png`), fullPage: true });
    await page.getByRole("button", { name: /^Effort for Claude Sonnet 5.5/ }).click();
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(out, `${tag}-7-chain-effort.png`), fullPage: true });

    await page.goto(`${base}/dev-cards/gallery-routable-lists.html?theme=${theme}&only=dialog&dialog=open`, { waitUntil: "networkidle" });
    await ready(page);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${tag}-8-dialog.png`), fullPage: true });

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    console.log(JSON.stringify({ tag, overflow, errors }));
    await context.close();
  }
}
await browser.close();
