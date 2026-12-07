/**
 * Real-browser light + dark screenshots for Use in Arc (T-1206 steps 5 & 6).
 * Runs on a browser runner (RUN_ON_IMAGE=browser):
 *   node dev-cards/gallery-use-in-arc.shoot.mjs http://127.0.0.1:3478 /tmp/shots
 * Prints `SHOT <name> <base64>` per shot when SHOTS_AS_BASE64=1.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const base = process.argv[2] ?? "http://127.0.0.1:3478";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const SANS =
  'body *:not(.font-mono):not(.font-mono *) { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';

const CLAUDE_D1 = "anthropic:via:cliproxy:d1";
const AGY_D1 = "google-antigravity:via:cliproxy:a2";
const AGY_PAUSED = "google-antigravity:via:cliproxy:a3";
const AGY_PC = "google-antigravity:node-host.example.com";
const ROUTER_ID = "cliproxy:default";

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
let failures = 0;

function emit(name, file) {
  if (process.env.SHOTS_AS_BASE64 !== "1") return;
  try {
    console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  } catch {
    // Shot was not written.
  }
}

async function openPage(theme, view, width = 1120, height = 920) {
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme: theme,
    deviceScaleFactor: 2,
  });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) =>
    route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${base}/dev-cards/gallery-use-in-arc.html?theme=${theme}&view=${view}`, {
    waitUntil: "networkidle",
  });
  await page.addStyleTag({ content: SANS });
  await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
  return { context, page, errors };
}

async function shoot(page, name, fullPage = false) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file, fullPage });
  emit(name, file);
}

for (const theme of ["light", "dark"]) {
  // 1. Accounts & Pools + Account Detail modals (off-by-default + confirm, on+warning+training popup, paused, machine, router)
  {
    const { context, page, errors } = await openPage(theme, "accounts");
    try {
      await page.locator(`[data-routing-row="${AGY_D1}"]`).waitFor({ timeout: 20000 });
      await shoot(page, `uia-${theme}-accounts-list`, true);

      // Modal A: Off by default + overlap + Pause in router + Test disabled + Usage not read
      await page.locator(`[data-routing-row="${AGY_D1}"] [role="button"][aria-label$=": details"]`).click({ position: { x: 6, y: 10 } });
      await page.locator("[data-provider-detail]").waitFor({ timeout: 20000 });
      await page.waitForTimeout(300);
      await shoot(page, `uia-${theme}-modal-off-default`, false);

      // Confirm dialog when toggling Use in Arc on
      await page.locator("[data-use-in-arc-switch]").click();
      await page.locator("[data-use-in-arc-confirm]").waitFor({ timeout: 10000 });
      await page.waitForTimeout(250);
      await shoot(page, `uia-${theme}-modal-confirm-on`, false);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);

      // Modal B: On with warning-without-off-default + 4 capabilities + Trains on your data
      await page.locator(`[data-routing-row="${CLAUDE_D1}"] [role="button"][aria-label$=": details"]`).click({ position: { x: 6, y: 10 } });
      await page.locator("[data-provider-detail]").waitFor({ timeout: 20000 });
      await page.waitForTimeout(300);
      await shoot(page, `uia-${theme}-modal-on-warning`, false);

      // Training "How to turn it off" popup
      await page.locator("[data-training-how-to-btn]").click();
      await page.locator("[data-training-popup]").waitFor({ timeout: 10000 });
      await page.waitForTimeout(250);
      await shoot(page, `uia-${theme}-modal-training-popup`, false);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);

      // Modal C: Paused in CLIProxyAPI + Resume in router
      await page.locator(`[data-routing-row="${AGY_PAUSED}"] [role="button"][aria-label$=": details"]`).click({ position: { x: 6, y: 10 } });
      await page.locator("[data-paused-in-router-label]").waitFor({ timeout: 15000 });
      await page.waitForTimeout(250);
      await shoot(page, `uia-${theme}-modal-router-paused`, false);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);

      // Modal D: Machine sign-in read-only line
      await page.locator(`[data-routing-row="${AGY_PC}"] [role="button"][aria-label$=": details"]`).click({ position: { x: 6, y: 10 } });
      await page.locator("[data-use-in-arc-machine]").waitFor({ timeout: 15000 });
      await page.waitForTimeout(250);
      await shoot(page, `uia-${theme}-modal-machine`, false);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);

      // Modal E: Router connection window with linked off-accounts note
      await page.locator(`[data-router-settings="${ROUTER_ID}"]`).click();
      await page.locator("[data-router-off-accounts-note]").waitFor({ timeout: 15000 });
      await page.waitForTimeout(250);
      await shoot(page, `uia-${theme}-modal-router`, false);

      if (errors.length > 0) {
        failures += 1;
        console.log(JSON.stringify({ view: `accounts-${theme}`, ok: false, errors }));
      } else {
        console.log(JSON.stringify({ view: `accounts-${theme}`, ok: true }));
      }
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `accounts-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }

  // 2. Pool Settings Modal
  {
    const { context, page, errors } = await openPage(theme, "pool-modal");
    try {
      await page.locator("[data-pool-settings-modal]").waitFor({ timeout: 15000 });
      await shoot(page, `uia-${theme}-pool-modal`, false);
      console.log(JSON.stringify({ view: `pool-modal-${theme}`, ok: errors.length === 0, errors }));
      if (errors.length > 0) failures += 1;
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `pool-modal-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }

  // 3. Routing & Models (Default order, Also used automatically, What decides)
  {
    const { context, page, errors } = await openPage(theme, "routing");
    try {
      await page.locator("[data-not-used-in-arc]").first().waitFor({ timeout: 15000 });
      await shoot(page, `uia-${theme}-routing`, true);
      console.log(JSON.stringify({ view: `routing-${theme}`, ok: errors.length === 0, errors }));
      if (errors.length > 0) failures += 1;
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `routing-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }

  // 4. Picker empty all-off state
  {
    const { context, page, errors } = await openPage(theme, "picker-empty");
    try {
      await page.locator("[data-empty-all-off-in-arc]").waitFor({ timeout: 15000 });
      await shoot(page, `uia-${theme}-picker-empty`, false);
      console.log(JSON.stringify({ view: `picker-empty-${theme}`, ok: errors.length === 0, errors }));
      if (errors.length > 0) failures += 1;
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `picker-empty-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }

  // 5. Endpoint Harness preview
  {
    const { context, page, errors } = await openPage(theme, "harness");
    try {
      await page.locator(`[data-not-used-in-arc="${AGY_D1}"]`).waitFor({ timeout: 15000 });
      await shoot(page, `uia-${theme}-harness`, true);
      console.log(JSON.stringify({ view: `harness-${theme}`, ok: errors.length === 0, errors }));
      if (errors.length > 0) failures += 1;
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `harness-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }
}

await browser.close();
process.exit(failures ? 1 : 0);
