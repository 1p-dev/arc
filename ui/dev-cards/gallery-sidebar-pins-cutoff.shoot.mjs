/**
 * Captures clean 1280x800 light & dark screenshots of `gallery-sidebar-pins-cutoff.html`.
 *
 * Usage:
 *   node dev-cards/gallery-sidebar-pins-cutoff.shoot.mjs <base-url> <out-dir> <prefix> [fixture-json]
 *
 * Never injects fonts or CSS into the page; checks that body text renders in a
 * proportional sans-serif face, zero console errors, zero broken images, and
 * prints the visible Pinned and Today rows for verification.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3481";
const out = process.argv[3] ?? "/tmp/t1215-pins-shots";
const prefix = process.argv[4] ?? "after";
const fixtureFile = process.argv[5];
const fixture = fixtureFile ? JSON.parse(readFileSync(fixtureFile, "utf8")) : null;

mkdirSync(out, { recursive: true });

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  path.join(os.homedir(), ".cache/ms-playwright/chromium-1228/chrome-linux64/chrome"),
].filter(Boolean);
const executablePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));

const browser = await chromium.launch({
  executablePath,
  args: ["--no-first-run", "--disable-gpu", "--password-store=basic", "--use-mock-keychain"],
});

let failures = 0;

try {
  for (const theme of ["light", "dark"]) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: theme,
      deviceScaleFactor: 2,
    });
    if (fixture) {
      await context.addInitScript((data) => {
        window.__pinsCutoffFixture = data;
      }, fixture);
    }
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${String(e)}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
    });

    await page.goto(`${base}/dev-cards/gallery-sidebar-pins-cutoff.html?theme=${theme}`, {
      waitUntil: "load",
      timeout: 30_000,
    });
    await page.waitForSelector("[data-sidebar-chat-body]", { timeout: 15_000 });
    await page.waitForSelector("[data-sidebar-chat-pin]", { timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(500);

    const summary = await page.evaluate(() => {
      const aside = document.querySelector("aside[data-sidebar-navigation-scope]");
      const rows = [...(aside?.querySelectorAll("[data-sidebar-chat-body] [data-sidebar-navigation-row]") ?? [])];
      const headers = [...(aside?.querySelectorAll("[data-sidebar-chat-body] [data-push-header]") ?? [])].map(
        (h) => (h.textContent ?? "").trim().replace(/\s+/g, " "),
      );
      const chatRows = rows.map((row) => ({
        text: (row.textContent ?? "").trim(),
        pinned: Boolean(row.querySelector("[data-sidebar-chat-pin]")),
        isRecentRow: row.hasAttribute("data-sidebar-chat-row"),
      }));
      const imgs = [...document.querySelectorAll("img")];
      const brokenImages = imgs
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.src);
      const bodyFont = getComputedStyle(document.body).fontFamily;
      const switcherText = (document.querySelector("[data-sidebar-agent-chip]")?.textContent ?? "All agents").trim();
      const titleRowText = (document.querySelector("[data-sidebar-title-row]")?.textContent ?? "").trim();
      return {
        titleRowText,
        switcherText,
        headers,
        chatRows,
        brokenImages,
        bodyFont,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });

    const file = path.join(out, `${prefix}-${theme}.png`);
    await page.screenshot({ path: file, fullPage: false, caret: "hide", animations: "disabled" });

    const ok =
      errors.length === 0 &&
      summary.brokenImages.length === 0 &&
      summary.overflow <= 0 &&
      !/monospace/i.test(summary.bodyFont);
    if (!ok) failures += 1;
    console.log(JSON.stringify({ shot: `${prefix}-${theme}`, file, ok, errors, summary }, null, 2));
    await context.close();
  }
} finally {
  await browser.close();
}

process.exit(failures ? 1 : 0);
