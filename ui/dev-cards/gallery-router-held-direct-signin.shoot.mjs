/**
 * Shots of the real Accounts page (`gallery-router-held-direct-signin.html`), light and dark:
 * the Accounts page showing the Routers card with a router account held by a direct sign-in,
 * plus the router Settings modal showing the same held-account status.
 *   node dev-cards/gallery-router-held-direct-signin.shoot.mjs http://127.0.0.1:3478 /tmp/shots
 * Prints `SHOT <name> <base64>` per shot when SHOTS_AS_BASE64=1. Runner only (RUN_ON_IMAGE=browser).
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

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
let failures = 0;

function emit(name, file) {
  if (process.env.SHOTS_AS_BASE64 !== "1") return;
  try {
    console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  } catch {
    // No shot was taken.
  }
}

for (const theme of ["light", "dark"]) {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 900 },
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
  const listName = `router-held-${theme}-list`;
  const settingsName = `router-held-${theme}-settings`;
  const listFile = path.join(out, `${listName}.png`);
  const settingsFile = path.join(out, `${settingsName}.png`);
  try {
    await page.goto(`${base}/dev-cards/gallery-router-held-direct-signin.html?theme=${theme}`, {
      waitUntil: "networkidle",
    });
    await page.addStyleTag({ content: SANS });
    await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
    await page.locator('[data-router-held-accounts="cliproxy"]').waitFor({ timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: listFile, fullPage: true });
    emit(listName, listFile);

    const cardCheck = await page.evaluate(() => ({
      cardText: document.querySelector('[data-router-connection-card="cliproxy:default"]')?.textContent ?? "",
      heldText: document.querySelector('[data-router-held-accounts="cliproxy"]')?.textContent ?? "",
      overflow: document.documentElement.scrollWidth - innerWidth,
    }));

    await page.locator('[data-router-settings="cliproxy:default"]').click();
    await page.locator("[data-provider-detail]").waitFor({ timeout: 20000 });
    await page.locator("[data-router-panel-held-accounts]").waitFor({ timeout: 20000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: settingsFile, fullPage: false });
    emit(settingsName, settingsFile);

    const modalCheck = await page.evaluate(() => ({
      panelHeldText: document.querySelector("[data-router-panel-held-accounts]")?.textContent ?? "",
    }));

    const ok =
      cardCheck.heldText.includes("Claude · dev@example.com") &&
      cardCheck.heldText.includes("Held by a direct sign-in; the router's login is unused") &&
      !cardCheck.cardText.includes("anthropic:via:cliproxy") &&
      !cardCheck.cardText.includes("ref-claude-a5") &&
      cardCheck.overflow <= 0 &&
      modalCheck.panelHeldText.includes("Held by a direct sign-in; the router's login is unused") &&
      errors.length === 0;
    if (!ok) failures += 1;
    console.log(JSON.stringify({ shot: theme, ok, cardCheck, modalCheck, errors }));
  } catch (error) {
    failures += 1;
    console.log(JSON.stringify({ shot: theme, error: String(error), errors }));
  }
  await context.close();
}

await browser.close();
process.exit(failures ? 1 : 0);
