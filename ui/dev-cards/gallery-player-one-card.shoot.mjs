/**
 * Screenshots of the Player One usage card in the header provider status panel (`gallery-provider-status.html`),
 * light and dark, covering three recorded `cpa-key-billing` v1.4.15 states: active multi-dimension plan,
 * blocked window with `retry_at`, and unbound key ("No plan").
 *
 *   node dev-cards/gallery-player-one-card.shoot.mjs http://127.0.0.1:3438 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3438";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

const CASES = [
  ["player-one-active", "player-one", /Player One/],
  ["player-one-two-keys", "player-one-two-keys", /Work key/],
  ["player-one-blocked", "player-one-blocked", /Player One/],
  ["player-one-no-plan", "player-one-no-plan", /Player One/],
];

async function shootCase(label, set, tabPattern, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 820 },
    colorScheme: theme,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));

  await page.goto(`${base}/dev-cards/gallery-provider-status.html?set=${set}&theme=${theme}`, {
    waitUntil: "networkidle",
  });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.locator('[data-gallery-corner] button[aria-label^="Provider status"]').click();
  await page.locator("[data-provider-status-panel]").waitFor();
  await page.getByRole("tab", { name: tabPattern }).first().click();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);

  const box = await page.locator("[data-provider-status-panel]").boundingBox();
  const clip = box
    ? {
        x: Math.max(0, box.x - 32),
        y: 0,
        width: Math.min(box.width + 64, 1280 - Math.max(0, box.x - 32)),
        height: Math.min(820, box.y + box.height + 32),
      }
    : undefined;
  const file = `${label}-${theme}.png`;
  await page.screenshot({ path: path.join(out, file), ...(clip ? { clip } : {}) });
  const summary = await page.evaluate(() => {
    const panel = document.querySelector("[data-provider-status-panel]");
    return {
      tiles: Array.from(panel?.querySelectorAll('[role="tab"]') ?? []).map((tab) => tab.getAttribute("aria-label")),
      text: panel?.querySelector("[data-account-detail]")?.textContent?.replace(/\s+/g, " ").trim() ?? null,
    };
  });
  console.log(JSON.stringify({ shot: file, ...summary, errors }));
  await context.close();
}

for (const theme of ["light", "dark"]) {
  for (const [label, set, tabPattern] of CASES) {
    await shootCase(label, set, tabPattern, theme);
  }
}

await browser.close();
