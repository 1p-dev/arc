/**
 * Shoots the long-chat-end gallery (gallery-long-chat-end.tsx) at 1280 x 800, light, once the chat has opened and its
 * older rows have come in, and measures the gap between the newest message and the composer. Run vite from `ui/` on a
 * free port first (`VITE_NO_HTTPS=1 npx vite --port 3291 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-long-chat-end.shoot.mjs http://127.0.0.1:3291 <out.png>
 *
 * Prints the measures as JSON. Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3291";
const out = path.resolve(process.argv[3] ?? "long-chat-end-1280-light.png");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: "light" });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
await page.goto(`${base}/dev-cards/gallery-long-chat-end.html`, { waitUntil: "load", timeout: 120_000 });
await page.waitForSelector(".chat-thread-reveal", { timeout: 120_000 });
// The older rows come in after the reveal; let every page land.
await page.waitForTimeout(3_000);
const measures = await page.evaluate(() => {
  const viewport = document.querySelector("[data-thread-spacer]").parentElement;
  const rows = [...viewport.querySelectorAll("[data-message-id]")].filter((row) => row.getBoundingClientRect().height > 0);
  const last = rows[rows.length - 1].getBoundingClientRect();
  const composer = document.querySelector("[data-thread-composer-area]").getBoundingClientRect();
  return {
    rows: rows.length,
    lastBottom: Math.round(last.bottom),
    composerTop: Math.round(composer.top),
    gap: Math.round(composer.top - last.bottom),
    spacer: document.querySelector("[data-thread-spacer]").getBoundingClientRect().height,
    atEnd: Math.round(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight),
  };
});
await page.screenshot({ path: out });
console.log(JSON.stringify({ out, ...measures, errors }, null, 2));
await browser.close();
