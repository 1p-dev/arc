/**
 * Shots of Google Antigravity's account screens (gallery-antigravity-account.html), the real components.
 *   node dev-cards/gallery-antigravity-account.shoot.mjs http://127.0.0.1:3478 /tmp/shots
 * Prints `SHOT <name> <base64>` per shot when SHOTS_AS_BASE64=1. Runner only (RUN_ON_IMAGE=browser).
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const base = process.argv[2];
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });
const SANS = 'body, button, input, textarea, h1, h2, h3, p, span, li { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// [name, width, height, view, open Used for]
const SHOTS = [
  ["card", 1280, 900, "card", false],
  ["connect", 1280, 900, "connect", false],
  ["row", 1280, 900, "row", false],
  ["used-for", 1280, 900, "row", true],
  ["states", 1280, 900, "states", false],
  ["card-phone", 390, 844, "card", false],
  ["connect-phone", 390, 844, "connect", false],
  ["row-phone", 390, 844, "row", true],
  ["about", 1280, 900, "connect", false],
  ["about-phone", 390, 844, "connect", false],
];
let failures = 0;
for (const [name, width, height, view, usedFor] of SHOTS) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  try {
    await page.goto(`${base}/dev-cards/gallery-antigravity-account.html?view=${view}`, { waitUntil: "networkidle" });
    await page.addStyleTag({ content: SANS });
    await page.waitForSelector("body[data-gallery-ready]", { timeout: 20000 });
    if (view === "card") await page.waitForSelector('[data-provider-card="google-antigravity"]', { timeout: 20000 });
    if (view === "connect") await page.waitForSelector("[data-assistant-setup]", { timeout: 20000 });
    if (view === "row" || view === "states") await page.waitForSelector("[data-machine-sign-in-footer] [data-machine-usage]", { timeout: 20000 });
    if (usedFor) {
      await page.click("[data-only-harness] > button");
      await page.waitForSelector("[data-only-harness] [data-used-for-kind]", { timeout: 5000 });
    }
    await page.waitForTimeout(500);
    const file = path.join(out, `${name}.png`);
    const dialog = view === "card" || view === "connect";
    if (name.startsWith("about")) {
      // The opened card's About panel alone (Playwright scrolls the dialog to it).
      await page.locator("[data-connect-aside]").screenshot({ path: file });
    } else {
      await page.screenshot({ path: file, fullPage: !dialog });
    }
    const facts = await page.evaluate(() => ({ h: document.documentElement.scrollHeight, overflow: document.documentElement.scrollWidth - innerWidth, text: document.body.innerText.length }));
    console.log(JSON.stringify({ shot: name, ...facts, errors }));
    if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  } catch (error) {
    failures += 1;
    console.log(JSON.stringify({ shot: name, error: String(error), errors }));
    await page.screenshot({ path: path.join(out, `${name}-failed.png`), fullPage: true }).catch(() => {});
    if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name}-failed ${readFileSync(path.join(out, `${name}-failed.png`)).toString("base64")}`);
  }
  await context.close();
}
await browser.close();
process.exit(failures ? 1 : 0);
