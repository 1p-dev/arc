/**
 * Shots of a vendor-suspended account (gallery-vendor-suspension.html), light and dark, desktop and a 390 px phone:
 * the Accounts list, then the suspended account's window. Each shot logs what a person reads and fails the run when
 * the row does not say "Suspended by provider", the window offers Clear cooldown or Sign in again, the appeal link is
 * missing or not Google's https page, the page scrolls sideways, or the page logs an error.
 *   node dev-cards/gallery-vendor-suspension.shoot.mjs http://127.0.0.1:3478 /tmp/shots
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
// The runner's sans-serif is a monospace face: name a proportional one, sparing font-mono boxes.
const SANS =
  'body *:not(.font-mono):not(.font-mono *) { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const ID = "google-antigravity:via:cliproxy:a8";
const APPEAL = "https://antigravity.google.com/appeal";
const SIZES = [
  ["desktop", 1100, 900, false],
  ["phone", 390, 844, true],
];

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
  for (const [size, width, height, touch] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    const listName = `suspension-${theme}-${size}-list`;
    const windowName = `suspension-${theme}-${size}-window`;
    const listFile = path.join(out, `${listName}.png`);
    const windowFile = path.join(out, `${windowName}.png`);
    try {
      await page.goto(`${base}/dev-cards/gallery-vendor-suspension.html?theme=${theme}`, { waitUntil: "networkidle" });
      await page.addStyleTag({ content: SANS });
      await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
      await page.locator(`[data-routing-row="${ID}"]`).waitFor({ timeout: 20000 });
      await page.locator(`[data-routing-row="${ID}"] [data-suspended-by-provider]`).waitFor({ timeout: 20000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(400);
      await page.screenshot({ path: listFile, fullPage: true });
      const row = await page.evaluate((id) => {
        const el = document.querySelector(`[data-routing-row="${id}"]`);
        return {
          pill: el?.querySelector("[data-suspended-by-provider]")?.textContent ?? "",
          routerPill: Boolean(el?.querySelector("[data-router-disabled]")),
          overflow: document.documentElement.scrollWidth - innerWidth,
        };
      }, ID);
      emit(listName, listFile);

      await page.locator(`[data-routing-row="${ID}"] [role="button"][aria-label$=": details"]`).click({ position: { x: 6, y: 10 } });
      await page.locator("[data-provider-detail]").waitFor({ timeout: 20000 });
      await page.locator("[data-suspended-notice]").waitFor({ timeout: 20000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: windowFile, fullPage: false });
      const win = await page.evaluate(() => {
        const dialog = document.querySelector("[data-provider-detail]");
        const buttons = [...(dialog?.querySelectorAll("button") ?? [])].map((b) => b.textContent?.trim() ?? "");
        const link = dialog?.querySelector("[data-suspended-notice] a");
        return {
          notice: dialog?.querySelector("[data-suspended-notice]")?.textContent ?? "",
          appealHref: link?.getAttribute("href") ?? null,
          appealRel: link?.getAttribute("rel") ?? null,
          clearCooldown: buttons.some((t) => /Clear cooldown/.test(t)),
          signInAgain: buttons.some((t) => /Sign in again/.test(t)),
          pill: dialog?.querySelector("[data-suspended-by-provider]")?.textContent ?? "",
          font: getComputedStyle(dialog?.querySelector("[data-suspended-notice]") ?? document.body).fontFamily,
        };
      });
      emit(windowName, windowFile);
      const ok =
        row.pill.includes("Suspended by provider") &&
        !row.routerPill &&
        row.overflow <= 0 &&
        win.pill.includes("Suspended by provider") &&
        win.notice.includes("reconnecting will not help") &&
        win.notice.includes("Not appealing? Remove it in CLIProxyAPI") &&
        win.appealHref === APPEAL &&
        win.appealRel === "noopener noreferrer" &&
        !win.clearCooldown &&
        !win.signInAgain &&
        errors.length === 0;
      if (!ok) failures += 1;
      console.log(JSON.stringify({ shot: `${theme}-${size}`, ok, row, win, errors }));
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ shot: `${theme}-${size}`, error: String(error), errors }));
      await page.screenshot({ path: listFile, fullPage: true }).catch(() => {});
      emit(`${listName}-error`, listFile);
    }
    await context.close();
  }
}
await browser.close();
process.exit(failures ? 1 : 0);
