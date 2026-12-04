/**
 * Playwright visual verification shooter for Notifications Step 3 (N-11).
 * Captures desktop (1280px) and mobile (390px) screenshots across:
 *   - alerts-mai (full mai-shaped Modes page with 5 modes, unverified email banner, unavailable Phone)
 *   - alerts-channels (declaration-driven Channels & availability tab + clicking Test on Phone to capture failure state)
 *   - alerts-empty (empty fresh install with urgent_goes_nowhere warning)
 *   - contacts-mai (Manage > Contacts operator card with active mode strip, self-registered rows, per-row Test pass/fail)
 *   - inbox-mai (OperatorInbox active-mode pill on desktop Popover + mobile BellSheet)
 *
 * Run vite from `ui/` on a free port, then:
 *   node dev-cards/gallery-notifications-n11.shoot.mjs http://127.0.0.1:3435 /path/to/out
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3435";
const out = process.argv[3] ?? "shots-n11";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: [
    "--no-first-run",
    "--disable-gpu",
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  ],
});

const SHOTS = [
  { name: "alerts-mai-desktop", view: "alerts-mai", width: 1280, height: 1100, mobile: false, waitFor: '[data-testid="active-mode-banner"]' },
  { name: "alerts-mai-mobile", view: "alerts-mai", width: 390, height: 1000, mobile: true, waitFor: '[data-testid="active-mode-banner"]' },
  { name: "alerts-channels-desktop", view: "alerts-channels", width: 1280, height: 1100, mobile: false, waitFor: '[data-testid="channel-card-push"]', testPush: true },
  { name: "alerts-empty-desktop", view: "alerts-empty", width: 1280, height: 1000, mobile: false, waitFor: '[data-testid="urgent-goes-nowhere-warning"]' },
  { name: "contacts-mai-desktop", view: "contacts-mai", width: 1280, height: 1100, mobile: false, waitFor: '[data-testid="operator-card-active-mode"]', openEditor: true },
  { name: "contacts-mai-mobile", view: "contacts-mai", width: 390, height: 1000, mobile: true, waitFor: '[data-testid="operator-card-active-mode"]' },
  { name: "inbox-mai-desktop", view: "inbox-mai", width: 1280, height: 800, mobile: false, openBell: true },
  { name: "inbox-mai-mobile", view: "inbox-mai", width: 390, height: 844, mobile: true, openBell: true },
];

let totalErrors = 0;

for (const shot of SHOTS) {
  const context = await (shot.mobile ? phoneBrowser : browser).newContext({
    viewport: { width: shot.width, height: shot.height },
    hasTouch: shot.mobile,
    isMobile: shot.mobile,
    colorScheme: "light",
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => {
    const msg = `pageerror: ${String(error)}`;
    errors.push(msg);
    console.error(`[${shot.name}] ${msg}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      const msg = `console.error: ${message.text()}`;
      errors.push(msg);
      console.error(`[${shot.name}] ${msg}`);
    }
  });

  await page.goto(`${base}/dev-cards/gallery-notifications-n11.html?view=${shot.view}`, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  if (shot.waitFor) {
    await page.locator(shot.waitFor).first().waitFor({ timeout: 10_000 });
  }
  if (shot.testPush) {
    await page.locator('[data-testid="channel-card-push"] button', { hasText: "Test" }).click();
    await page.locator('[data-testid="channel-card-push"]', { hasText: "no_phone_registered" }).waitFor({ timeout: 5_000 });
  }
  if (shot.openEditor) {
    await page.locator('[data-operator-card="contact_op"]').click();
    await page.locator('[data-testid="self-registered-row-push"]').waitFor({ timeout: 5_000 });
    await page.locator('[data-channel-id="row_tg"] button', { hasText: "Test" }).click();
    await page.locator('[data-testid="channel-test-result-row_tg"]').waitFor({ timeout: 5_000 });
    await page.locator('[data-channel-id="row_email_2"] button', { hasText: "Test" }).click();
    await page.locator('[data-testid="channel-test-result-row_email_2"]').waitFor({ timeout: 5_000 });
  }
  if (shot.openBell) {
    await page.locator('button[aria-label*="Operator alerts"]').first().click();
    await page.locator('[data-testid="inbox-active-mode-pill"]').waitFor({ timeout: 5_000 });
  }

  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);

  const filePath = path.join(out, `${shot.name}.png`);
  await page.screenshot({ path: filePath, fullPage: !shot.openEditor && !shot.openBell });
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  totalErrors += errors.length;
  console.log(JSON.stringify({ shot: shot.name, filePath, sideways, errors }));
  await context.close();
}

await browser.close();
await phoneBrowser.close();

if (totalErrors > 0) {
  process.exitCode = 1;
}
