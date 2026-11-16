/**
 * Shoots "Agents can ask to use models outside routing" on Agent Models' Default tab gallery (gallery-routable-3.tsx),
 * under the default order and "Also used automatically", at a desktop width and at 360 px on a touch device: the
 * switch off, then on. Logs sideways scroll, page errors and the switch's touch reach. Run vite from `ui/` on a free
 * port, then:
 *
 *   node dev-cards/gallery-agents-switch.shoot.mjs http://127.0.0.1:3436 /path/to/out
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
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1100, 900, false],
  ["phone", 360, 780, true],
];

for (const [name, width, height, touch] of SIZES) {
  const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await page.goto(`${base}/dev-cards/gallery-routable-3.html?only=default-tab`, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
  const section = page.locator("[data-agents-may-ask]");
  await section.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  // The switch with what is above it: the end of "Also used automatically".
  const box = await section.boundingBox();
  const clip = { x: 0, y: Math.max(0, box.y - 160), width, height: Math.min(box.height + 200, height) };
  await page.screenshot({ path: path.join(out, `agents-switch-${name}.png`), clip });
  await page.getByRole("switch", { name: "Agents can ask to use models outside routing" }).click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(out, `agents-switch-${name}-on.png`), clip });
  const reach = await page.evaluate(() => {
    const el = document.querySelector("[data-agents-may-ask] [role=switch]");
    const before = getComputedStyle(el, "::before");
    return el.getBoundingClientRect().height + 2 * Math.abs(parseFloat(before.top) || 0);
  });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  console.log(JSON.stringify({ shot: `agents-switch-${name}`, overflow, reach, errors }));
  await context.close();
}
await browser.close();
await phoneBrowser.close();
