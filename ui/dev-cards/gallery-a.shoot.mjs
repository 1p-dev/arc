/**
 * Screenshots of the components-a gallery, light and dark, desktop and 320 px,
 * at rest and after a few interactions. Run vite from `ui/` on a free port
 * first (`VITE_NO_HTTPS=1 npx vite --port 3271 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-a.shoot.mjs http://127.0.0.1:3271 .local/cards-shots/components-a
 *
 * Chrome is the keyring-free launch the repo requires (DECISIONS 34):
 * `--password-store=basic --no-first-run --disable-gpu --use-mock-keychain`.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3271";
const out = process.argv[3] ?? ".local/cards-shots/components-a";
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

const SIZES = [
  ["desktop", 1024, 900],
  ["phone", 320, 640],
];

async function settle(page) {
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

async function interact(page) {
  for (const button of await page.getByRole("button", { name: "Fare rules" }).all()) await button.click();
  await page.getByRole("button", { name: "What each plan includes" }).click();
  await page.locator('[data-section="Segmented"] [role="radio"]', { hasText: "Live" }).first().click();
  await page.locator('[data-section="Composed"] [role="radio"]', { hasText: "Pro" }).first().click();
  await page.locator('[data-section="ChoicePicker"] [role="radio"]', { hasText: "Other" }).first().click();
  await page.locator('[data-demo="busy"]').click();
  await page.locator('[data-section="Tabs, Disclosure"] [role="tab"]', { hasText: "Next week" }).click();
  await page.waitForTimeout(700);
}

const shots = [];
for (const theme of ["light", "dark"]) {
  for (const [name, width, height] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.goto(`${base}/dev-cards/gallery-a.html?theme=${theme}`, { waitUntil: "networkidle" });
    await settle(page);
    const overflow = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, viewport: window.innerWidth }));
    const rest = path.join(out, `${name}-${theme}.png`);
    await page.screenshot({ path: rest, fullPage: true });
    shots.push(rest);
    await interact(page);
    const after = path.join(out, `${name}-${theme}-interact.png`);
    await page.screenshot({ path: after, fullPage: true });
    shots.push(after);
    if (name === "desktop") {
      for (const section of ["Button", "Segmented", "ChoicePicker", "Composed"]) {
        const file = path.join(out, `${section.toLowerCase()}-${theme}@2x.png`);
        await page.locator(`[data-section="${section}"]`).screenshot({ path: file, scale: "device" });
      }
      const zoom = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 2 });
      const zoomPage = await zoom.newPage();
      await zoomPage.goto(`${base}/dev-cards/gallery-a.html?theme=${theme}`, { waitUntil: "networkidle" });
      await settle(zoomPage);
      for (const section of ["Button", "Segmented", "Composed"]) {
        const file = path.join(out, `${section.toLowerCase()}-${theme}@2x.png`);
        await zoomPage.locator(`[data-section="${section}"]`).screenshot({ path: file });
        shots.push(file);
      }
      await zoom.close();
    }
    console.log(JSON.stringify({ theme, name, overflow, errors }));
    await context.close();
  }
}
await browser.close();
console.log(shots.join("\n"));
