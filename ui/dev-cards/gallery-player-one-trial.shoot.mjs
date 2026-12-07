/**
 * Screenshots for Two Player One extensions (T-1207 step 6), before and after, on a runner (RUN_ON_IMAGE=browser):
 *   node dev-cards/gallery-player-one-trial.shoot.mjs http://127.0.0.1:3436 /tmp/shots prefix
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3436";
const out = process.argv[3] ?? "shots";
const prefix = process.argv[4] ?? "shot";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: [
    "--no-first-run",
    "--disable-gpu",
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  ],
});

const url = (query) => `${base}/dev-cards/gallery-player-one-trial.html?${query}`;

async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
}

async function runView({ name, query, width, height, touch, theme = "light", act }) {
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
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  try {
    await page.goto(url(`theme=${theme}&${query}`), { waitUntil: "networkidle" });
    await page.waitForSelector("body[data-gallery-ready]");
    if (act) await act(page);
    await settle(page);
    const file = path.join(out, `${prefix}-${name}.png`);
    await page.screenshot({ path: file });
    const summary = await page.evaluate(() => ({
      title: document.querySelector('[role="dialog"] h2')?.textContent?.trim() ?? null,
      cards: [...document.querySelectorAll("[data-provider-card]")].map((el) => el.getAttribute("data-provider-card")),
      plansState: document.querySelector("[data-player-one-plans]")?.getAttribute("data-player-one-plans") ?? null,
      hasApiChip: Boolean(document.querySelector('[role="dialog"] [data-account-kind="api"]')),
      hasPayPerUse: document.querySelector('[role="dialog"]')?.textContent?.includes("Pay per use") ?? false,
      showsCredSection: document.querySelector('[role="dialog"]')?.textContent?.includes("Credential") ?? false,
      hasManaged: document.querySelector('[role="dialog"]')?.textContent?.includes("Player One manages this connection") ?? false,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }));
    console.log(JSON.stringify({ shot: `${prefix}-${name}`, ...summary, errors }));
  } finally {
    await context.close();
  }
}

try {
  // 1. Add an account chooser: Player One Provider listed, Player One Trial hidden.
  await runView({
    name: "chooser-desktop",
    query: "view=chooser",
    width: 1280,
    height: 860,
    touch: false,
    act: async (page) => {
      await page.getByRole("button", { name: "Add an account" }).first().click();
      await page.locator('[data-provider-card="player-one-provider"]').waitFor();
    },
  });

  // 2. Trial account window (desktop light, desktop dark, phone light).
  await runView({
    name: "trial-window-desktop",
    query: "view=trial-window",
    width: 1280,
    height: 860,
    touch: false,
    act: async (page) => {
      await page.locator('[data-routing-row="player-one-trial:plan-free-trial"]').first().click();
      await page.locator("[data-provider-detail]").waitFor();
    },
  });
  await runView({
    name: "trial-window-dark-desktop",
    query: "view=trial-window",
    width: 1280,
    height: 860,
    touch: false,
    theme: "dark",
    act: async (page) => {
      await page.locator('[data-routing-row="player-one-trial:plan-free-trial"]').first().click();
      await page.locator("[data-provider-detail]").waitFor();
    },
  });
  await runView({
    name: "trial-window-phone",
    query: "view=trial-window",
    width: 390,
    height: 844,
    touch: true,
    act: async (page) => {
      await page.locator('[data-routing-row="player-one-trial:plan-free-trial"]').first().click();
      await page.locator("[data-provider-detail]").waitFor();
    },
  });

  // 3. Trial reconnect: opens plans card with no key form.
  await runView({
    name: "trial-reconnect-desktop",
    query: "view=trial-reconnect&plans=found",
    width: 1280,
    height: 860,
    touch: false,
    act: async (page) => {
      await page.locator("[data-add-account-dialog]").waitFor();
    },
  });

  // 4. Player One Provider account window (unchanged, keeps key / API chip / billing).
  await runView({
    name: "provider-window-desktop",
    query: "view=provider-window",
    width: 1280,
    height: 860,
    touch: false,
    act: async (page) => {
      await page.locator('[data-routing-row="player-one-provider:default"]').first().click();
      await page.locator("[data-provider-detail]").waitFor();
    },
  });

  // 5. Player One Provider connect card (no-source -> Connect with a key stays).
  await runView({
    name: "provider-card-nosource-desktop",
    query: "view=provider-card&plans=no-source",
    width: 1280,
    height: 860,
    touch: false,
    act: async (page) => {
      await page.locator('[data-player-one-plans="no-source"]').waitFor();
    },
  });
} finally {
  await browser.close();
  await phoneBrowser.close();
}
