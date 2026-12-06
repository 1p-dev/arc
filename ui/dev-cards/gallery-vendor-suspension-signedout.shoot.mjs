/**
 * Light and dark screenshots of the Account Detail window for an account that is both suspended
 * and flagged signed out (`gallery-vendor-suspension-signedout.html`). Verifies the window shows
 * the suspension notice and appeal link, and offers neither "Sign in again" nor "Clear cooldown".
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
const ID = "google-antigravity:via:cliproxy:a8";
const APPEAL = "https://antigravity.google.com/appeal";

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
  const windowName = `suspension-signedout-${theme}-window`;
  const windowFile = path.join(out, `${windowName}.png`);
  try {
    await page.goto(`${base}/dev-cards/gallery-vendor-suspension-signedout.html?theme=${theme}`, {
      waitUntil: "networkidle",
    });
    await page.addStyleTag({ content: SANS });
    await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
    await page.locator(`[data-routing-row="${ID}"] [data-suspended-by-provider]`).waitFor({ timeout: 20000 });
    await page.locator(`[data-routing-row="${ID}"] [role="button"][aria-label$=": details"]`).click({ position: { x: 6, y: 10 } });
    await page.locator("[data-provider-detail]").waitFor({ timeout: 20000 });
    await page.locator("[data-suspended-notice]").waitFor({ timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: windowFile, fullPage: false });
    emit(windowName, windowFile);

    const win = await page.evaluate(() => {
      const dialog = document.querySelector("[data-provider-detail]");
      const buttons = [...(dialog?.querySelectorAll("button") ?? [])].map((b) => b.textContent?.trim() ?? "");
      const link = dialog?.querySelector("[data-suspended-notice] a");
      return {
        pill: dialog?.querySelector("[data-suspended-by-provider]")?.textContent ?? "",
        notice: dialog?.querySelector("[data-suspended-notice]")?.textContent ?? "",
        appealHref: link?.getAttribute("href") ?? null,
        signInAgain: buttons.some((t) => /Sign in again/.test(t)),
        clearCooldown: buttons.some((t) => /Clear cooldown/.test(t)),
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });

    const ok =
      win.pill.includes("Suspended by provider") &&
      win.appealHref === APPEAL &&
      !win.signInAgain &&
      !win.clearCooldown &&
      win.overflow <= 0 &&
      errors.length === 0;
    if (!ok) failures += 1;
    console.log(JSON.stringify({ shot: theme, ok, win, errors }));
  } catch (error) {
    failures += 1;
    console.log(JSON.stringify({ shot: theme, error: String(error), errors }));
  }
  await context.close();
}

await browser.close();
process.exit(failures ? 1 : 0);
