/**
 * Visual verification shooter for P3-2 (Accounts & Pools + Two-Mode Harnesses & LLM Endpoints).
 * Captures real Chrome Playwright screenshots (light + dark, desktop 1280x860 + mobile 390x844)
 * and asserts strictly zero console/page errors.
 *
 * Usage:
 *   node dev-cards/gallery-p3-2.shoot.mjs http://127.0.0.1:3477 ./p3-2-shots
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3477";
const out = path.resolve(process.argv[3] ?? "p3-2-shots");
mkdirSync(out, { recursive: true });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ["--no-sandbox", "--disable-gpu"],
});

async function openShot(label, urlPath, viewport, mobile, waitSelector) {
  const context = await browser.newContext({
    viewport,
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.route("**/__avatars__/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="16" fill="#6366f1"/></svg>',
    }),
  );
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
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      await page.goto(`${base}${urlPath}`, { waitUntil: "load", timeout: 45_000 });
      break;
    } catch (err) {
      if (attempt === 24) throw err;
      await sleep(1000);
    }
  }
  await page.locator(waitSelector).first().waitFor({ state: "visible", timeout: 30_000 });
  await sleep(450);
  return { context, page };
}

async function capture(page, name, fullPage = false) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file, fullPage });
  console.log(`CAPTURED ${file}`);
  if (process.env.SHOTS_AS_BASE64 === "1") {
    console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  }
}

// 1. Accounts & Pools — single Default Pool (light desktop 1280x860): zero pool clutter + Routers block
{
  const { context, page } = await openShot(
    "accounts-default-light",
    "/dev-cards/gallery-p3-2.html?screen=accounts&pools=single&theme=light",
    { width: 1280, height: 860 },
    false,
    "[data-router-connection-card]",
  );
  await capture(page, "p3-2-accounts-default-light", true);
  await context.close();
}

// 2. Accounts & Pools — multi-pool tabs + filter bar + Routers block (dark desktop 1280x860)
{
  const { context, page } = await openShot(
    "accounts-multipool-dark",
    "/dev-cards/gallery-p3-2.html?screen=accounts&pools=multi&theme=dark",
    { width: 1280, height: 860 },
    false,
    "[data-pool-header-strip]",
  );
  await capture(page, "p3-2-accounts-multipool-dark", true);
  await context.close();
}

// 3. Accounts & Pools — Pool Settings modal open on Studio (light desktop 1280x860)
{
  const { context, page } = await openShot(
    "accounts-pool-settings-modal",
    "/dev-cards/gallery-p3-2.html?screen=accounts&pools=multi&theme=light",
    { width: 1280, height: 860 },
    false,
    "[data-pool-tab='studio']",
  );
  await page.locator("[data-pool-tab='studio']").click();
  await sleep(250);
  await page.locator("[data-pool-settings-trigger]").click();
  await page.locator("[data-pool-settings-modal]").waitFor({ state: "visible" });
  await sleep(350);
  await capture(page, "p3-2-accounts-pool-settings-modal-light", false);
  await context.close();
}

// 4. Accounts & Pools — mobile narrow width (390x844 dark)
{
  const { context, page } = await openShot(
    "accounts-mobile-dark",
    "/dev-cards/gallery-p3-2.html?screen=accounts&pools=multi&theme=dark",
    { width: 390, height: 844 },
    true,
    "[data-pool-header-strip]",
  );
  await capture(page, "p3-2-accounts-mobile-dark", false);
  await context.close();
}

// 5. Harnesses — Mode 1 Endpoint-routed (light desktop 1280x860)
{
  const { context, page } = await openShot(
    "harnesses-endpoint-light",
    "/dev-cards/gallery-p3-2.html?screen=harnesses&pools=multi&theme=light",
    { width: 1280, height: 860 },
    false,
    "[data-harness-pool-binding]",
  );
  await capture(page, "p3-2-harnesses-endpoint-light", false);
  await context.close();
}

// 6. Harnesses — Mode 2 Machine-signed-in Antigravity (dark desktop 1280x860)
{
  const { context, page } = await openShot(
    "harnesses-antigravity-dark",
    "/dev-cards/gallery-p3-2.html?screen=antigravity&pools=multi&theme=dark",
    { width: 1280, height: 860 },
    false,
    "[data-harness-machines]",
  );
  await capture(page, "p3-2-harnesses-antigravity-dark", true);
  await context.close();
}

// 7. Harnesses — Tab 2 LLM Endpoints (light desktop 1280x860)
{
  const { context, page } = await openShot(
    "harnesses-endpoints-tab-light",
    "/dev-cards/gallery-p3-2.html?screen=endpoints&theme=light",
    { width: 1280, height: 860 },
    false,
    "[data-endpoints-page]",
  );
  await capture(page, "p3-2-harnesses-endpoints-tab-light", true);
  await context.close();
}

// 8. Harnesses — mobile narrow width (390x844 light)
{
  const { context, page } = await openShot(
    "harnesses-mobile-light",
    "/dev-cards/gallery-p3-2.html?screen=harnesses&pools=multi&theme=light",
    { width: 390, height: 844 },
    true,
    "[data-harness-pool-binding]",
  );
  await capture(page, "p3-2-harnesses-mobile-light", false);
  await context.close();
}

await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify({ at: new Date().toISOString(), errors }, null, 2));
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
if (errors.length > 0) process.exit(1);
