/**
 * Visual verification shooter for P2-3 (Honest Chat Model Picker Modal & New-Chat Composer).
 * Captures light + dark themes and desktop (1280x860) + narrow (390x844) widths via
 * `gallery-model-picker.html?honest=1` and asserts zero console/page errors.
 *
 * Usage (from `ui/` with vite running on `base`):
 *   SHOTS_AS_BASE64=1 node dev-cards/gallery-honest-picker.shoot.mjs http://127.0.0.1:3476 ./honest-shots
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3476";
const out = path.resolve(process.argv[3] ?? "honest-picker-shots");
mkdirSync(out, { recursive: true });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ["--no-sandbox", "--disable-gpu"],
});

async function shoot(page, name) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") {
    console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  }
}

async function openPage(label, urlPath, size, mobile) {
  const context = await browser.newContext({
    viewport: size,
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  // Fulfill fake-gallery avatar requests with a tiny inline SVG so no live gateway is needed
  // and real app console errors remain strictly zero.
  await page.route("**/__avatars__/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="16" fill="#6366f1"/></svg>',
    }),
  );
  // Freeze wall clock to 2026-12-04T02:00:00Z so the "Cooling until ..." badge is deterministic.
  await page.addInitScript(() => {
    const fixedNow = new Date("2026-12-04T02:00:00Z").getTime();
    const OrigDate = Date;
    class FrozenDate extends OrigDate {
      constructor(...args) {
        super(...(args.length === 0 ? [fixedNow] : args));
      }
      static now() {
        return fixedNow;
      }
    }
    globalThis.Date = FrozenDate;
  });
  page.on("pageerror", (e) => errors.push(`${label}: ${String(e).slice(0, 300)}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${label}: ${m.text().slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}${urlPath}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(1500);
    }
  }
  const trigger = page.locator("[data-composer-model-trigger]");
  await trigger.waitFor({ state: "visible", timeout: 60_000 });
  await sleep(500);
  return { context, page, trigger };
}

// 1. Desktop light: new-chat routeDecision chip + modal with honest badges, Google Antigravity, collapsed -> expanded Switched off (2).
{
  const { context, page, trigger } = await openPage(
    "desktop-light",
    "/dev-cards/gallery-model-picker.html?theme=light&honest=1",
    { width: 1280, height: 860 },
    false,
  );
  console.log(`desktop-light trigger: ${(await trigger.innerText()).replace(/\s+/g, " ")}`);
  await shoot(page, "p2-3-desktop-light-new-chat-chip");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Choose a model" });
  await dialog.waitFor();
  await sleep(500);
  await shoot(page, "p2-3-desktop-light-modal-collapsed");

  await dialog.locator("[data-switched-off-toggle]").click();
  await sleep(300);
  await dialog.locator("[data-switched-off-models]").waitFor({ state: "visible" });
  await shoot(page, "p2-3-desktop-light-switched-off-open");
  await context.close();
}

// 2. Desktop dark composer + modal: temporaryFallback preserving pin + repinNotice + modelRefused on idle Use.
{
  const { context, page, trigger } = await openPage(
    "desktop-dark-notices",
    "/dev-cards/gallery-model-picker.html?theme=dark&honest=1&live=1&refuse=1&tempfallback=1&repin=1",
    { width: 1280, height: 860 },
    false,
  );
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Choose a model" });
  await dialog.waitFor();
  await sleep(400);
  await dialog.locator('[data-model-row="anthropic/claude-sonnet-5"] [data-picker-item]').click();
  await sleep(200);
  await dialog.locator("[data-model-use]").click();
  await sleep(600);
  await page.locator("[data-model-refusal-notice]").first().waitFor({ state: "visible", timeout: 10_000 });
  // Dismiss the floating Sonner toast if visible so the composer trigger chip stays unobstructed in the shot.
  const toastClose = page.locator("[data-sonner-toast] button[data-close-button]").first();
  if (await toastClose.isVisible().catch(() => false)) {
    await toastClose.click().catch(() => {});
    await sleep(250);
  }
  console.log(`desktop-dark composer trigger after refusal: ${(await trigger.innerText()).replace(/\s+/g, " ")}`);
  await shoot(page, "p2-3-desktop-dark-composer-refusal-and-repin");

  await trigger.click();
  await dialog.waitFor();
  await sleep(400);
  await dialog.locator("[data-switched-off-toggle]").click();
  await sleep(300);
  await shoot(page, "p2-3-desktop-dark-modal-refusal-and-switched-off");
  await context.close();
}

// 3. Narrow mobile width (390x844, dark + light): full-height sheet & composer chip.
{
  const { context, page, trigger } = await openPage(
    "narrow-dark",
    "/dev-cards/gallery-model-picker.html?theme=dark&honest=1",
    { width: 390, height: 844 },
    true,
  );
  await trigger.tap();
  const dialog = page.getByRole("dialog", { name: "Choose a model" });
  await dialog.waitFor();
  await sleep(500);
  await dialog.locator("[data-switched-off-toggle]").tap();
  await sleep(300);
  await shoot(page, "p2-3-narrow-dark-sheet");
  await context.close();
}

await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify({ at: new Date().toISOString(), errors }, null, 2));
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
if (errors.length > 0) process.exit(1);
