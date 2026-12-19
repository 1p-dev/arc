/**
 * Local Playwright screenshot script for T-1215 unplaced router accounts mockups.
 * Captures clean before/after at 1280x800 (light + dark), phone 390 light,
 * placing flow (picker open + just after Add), and Pool settings checklist
 * with the "Not in any pool" mark. Does not inject fonts or CSS into the page.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3479";
const out = process.argv[3] ?? "/tmp/t1215-unplaced-shots";
mkdirSync(out, { recursive: true });

const UNPLACED_1 = "anthropic:via:cliproxy:a8";

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: [
    "--no-first-run",
    "--disable-gpu",
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  ],
});

const failures = [];

async function open(context, query, waitForMultiPool = true) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await page.goto(`${base}/dev-cards/gallery-unplaced-router-accounts.html?${query}`, {
    waitUntil: "domcontentloaded",
    timeout: 20000,
  });
  await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
  if (waitForMultiPool) {
    await page.locator('[data-pool-tab="g1"]').waitFor({ timeout: 20000 });
  } else {
    await page.getByText("Studio Claude").waitFor({ timeout: 20000 });
  }
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  return { page, errors };
}

async function checkMetrics(page, label, isPhone) {
  const result = await page.evaluate((phone) => {
    const bodyFont = getComputedStyle(document.body).fontFamily;
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(
      document.documentElement.scrollWidth - window.innerWidth,
      scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
    );
    const unpooledRoot = document.querySelector("[data-unpooled-accounts]");
    const smallTargets = [];
    if (phone && unpooledRoot) {
      for (const el of unpooledRoot.querySelectorAll('button, [role="button"]')) {
        const rect = el.getBoundingClientRect();
        if (rect.height > 0 && rect.height < 43.5) {
          smallTargets.push(`${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 32)}:${Math.round(rect.height)}px`);
        }
      }
    }
    return { bodyFont, overflow, smallTargets };
  }, isPhone);
  console.log(JSON.stringify({ label, ...result }));
  if (result.overflow > 1) failures.push(`${label}: horizontal overflow ${result.overflow}px`);
  if (result.smallTargets.length > 0) failures.push(`${label}: small touch targets ${result.smallTargets.join(", ")}`);
}

async function shoot(page, filename) {
  const file = path.join(out, filename);
  await page.screenshot({ path: file });
  console.log("wrote", filename);
}

// 1. Desktop 1280x800: before and after in light + dark
for (const theme of ["light", "dark"]) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: theme,
    deviceScaleFactor: 2,
  });

  // Before (same install, unplaced accounts not shown on Accounts & Pools)
  {
    const { page, errors } = await open(context, `mode=before&theme=${theme}&layout=desktop`);
    await checkMetrics(page, `before-${theme}`, false);
    await shoot(page, `before-${theme}.png`);
    if (errors.length > 0) failures.push(`before-${theme}: ${errors.join(" | ")}`);
    await page.close();
  }

  // After (unplaced router accounts shown plainly with notice + pool picker + Add)
  {
    const { page, errors } = await open(context, `mode=after&theme=${theme}&layout=desktop`);
    await page.locator("[data-unpooled-accounts]").waitFor({ timeout: 10000 });
    await checkMetrics(page, `after-${theme}`, false);
    await shoot(page, `after-${theme}.png`);

    if (theme === "light") {
      // Picker open on first unplaced account
      await page.locator(`[data-unpooled-pool-picker="${UNPLACED_1}"]`).click();
      await page.locator('[data-pool-option="g1"]').waitFor({ timeout: 10000 });
      await page.waitForTimeout(250);
      await shoot(page, "after-picker-open-light.png");

      // Pick G1 and click Add -> shows G1 count updated, 1 remaining, toast confirmation
      await page.locator('[data-pool-option="g1"]').click();
      await page.waitForTimeout(150);
      await page.locator(`[data-unpooled-add="${UNPLACED_1}"]`).click();
      await page.locator(`[data-unpooled-row="${UNPLACED_1}"]`).waitFor({ state: "detached", timeout: 10000 });
      await page.waitForTimeout(350);
      await shoot(page, "after-placed-light.png");
    }

    if (errors.length > 0) failures.push(`after-${theme}: ${errors.join(" | ")}`);
    await page.close();
  }

  // Pool Add account popover with "Not in any pool" mark (open G1 Add account)
  {
    const { page, errors } = await open(context, `mode=after&theme=${theme}&layout=desktop`);
    await page.locator('[data-pool-tab="g1"]').click();
    await page.waitForTimeout(150);
    await page.locator("[data-pool-add-account]").click();
    await page.locator("[data-pool-add-account-popover]").waitFor({ timeout: 10000 });
    await page.locator(`[data-pool-account-unpooled="${UNPLACED_1}"]`).waitFor({ timeout: 10000 });
    await page.waitForTimeout(300);
    await shoot(page, `pool-add-account-${theme}.png`);
    if (errors.length > 0) failures.push(`pool-add-account-${theme}: ${errors.join(" | ")}`);
    await page.close();
  }

  // Single-pool install: verify zero unpooled notice renders
  if (theme === "light") {
    const { page, errors } = await open(context, `mode=single&theme=${theme}&layout=desktop`, false);
    const unpooledCount = await page.locator("[data-unpooled-accounts]").count();
    if (unpooledCount !== 0) failures.push(`single-pool: expected 0 unpooled sections, saw ${unpooledCount}`);
    if (errors.length > 0) failures.push(`single-pool: ${errors.join(" | ")}`);
    await page.close();
  }

  await context.close();
}

// 2. Phone width 390 light (full scrollable height so both unplaced rows and pool list show cleanly)
{
  const context = await phoneBrowser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "light",
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const { page, errors } = await open(context, "mode=after&theme=light&layout=phone");
  await page.locator("[data-unpooled-accounts]").waitFor({ timeout: 10000 });
  await checkMetrics(page, "after-phone-light", true);
  await page.setViewportSize({ width: 390, height: 1280 });
  await page.waitForTimeout(200);
  await shoot(page, "after-phone-light.png");
  if (errors.length > 0) failures.push(`after-phone-light: ${errors.join(" | ")}`);
  await page.close();
  await context.close();
}

await browser.close();
await phoneBrowser.close();

if (failures.length > 0) {
  console.error("FAILURES:\n" + failures.join("\n"));
  process.exit(1);
}
console.log("ALL SHOTS OK");
