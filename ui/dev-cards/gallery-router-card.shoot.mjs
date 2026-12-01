/**
 * Screenshots of a CLIProxyAPI router's tile and its accounts in the header provider status panel
 * (`gallery-provider-status.html?set=router`), light and dark: the tile reading each plan at its best account, and
 * the accounts behind the router by plan (router plan v2, B-5a). Fixture: made-up accounts.
 *
 *   node dev-cards/gallery-router-card.shoot.mjs http://127.0.0.1:3438 /path/to/out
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
  ["router-claude-code", "router", /^Claude Code, via CLIProxyAPI/],
  ["router-grok", "router", /^Grok, via CLIProxyAPI/],
  ["router-codex", "router", /^Codex, via CLIProxyAPI/],
  ["router-antigravity", "router", /^Antigravity, via CLIProxyAPI/],
  ["router-stale-signed-out-codex", "router-stale-states", /^Codex, via CLIProxyAPI/],
  ["router-mixed-unavailable-grok", "router-stale-states", /^Grok, via CLIProxyAPI/],
];

async function shootCase(label, set, tabPattern, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1400 },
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
        height: Math.min(1400, box.y + box.height + 32),
      }
    : undefined;
  const file = `${label}-${theme}.png`;
  await page.screenshot({ path: path.join(out, file), ...(clip ? { clip } : {}) });
  const summary = await page.evaluate(() => {
    const panel = document.querySelector("[data-provider-status-panel]");
    return {
      tiles: Array.from(panel?.querySelectorAll('[role="tab"]') ?? []).map((tab) => tab.getAttribute("aria-label")),
      text: panel?.querySelector("[data-account-detail]")?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      plans: Array.from(panel?.querySelectorAll("[data-router-plan]") ?? []).map((el) => el.getAttribute("data-router-plan")),
      accounts: panel?.querySelectorAll("[data-router-account]").length ?? 0,
      overflowX: panel ? panel.scrollWidth - panel.clientWidth : null,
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
