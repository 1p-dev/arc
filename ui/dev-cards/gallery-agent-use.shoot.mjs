/**
 * Shots of the "Let my agents use it" switch on Accounts (gallery-agent-use.html), light and dark, at a desktop width
 * and at 390 px on a phone. Each shot logs every row's status line and fails the run when a row does not say what it
 * should, or when a session key or an agent's why shows anywhere on the page.
 *   node dev-cards/gallery-agent-use.shoot.mjs http://127.0.0.1:3478 /tmp/shots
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
// The runner's sans-serif is a monospace face: name a proportional one, as gallery-team-view does.
const SANS = 'body, button, input, textarea, h1, h2, h3, p, span, li, a { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const EXPECTED = {
  "google-antigravity:node-1": "On since 27 Nov 2026, by Mai.",
  "google-antigravity:node-2": "Off by default",
  "anthropic:max": "On by default",
};
const SIZES = [
  ["desktop", 1100, 900, false],
  ["phone", 390, 844, true],
];

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
let failures = 0;
for (const theme of ["light", "dark"]) {
  for (const [size, width, height, touch] of SIZES) {
    const name = `agent-use-${theme}-${size}`;
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    const file = path.join(out, `${name}.png`);
    try {
      await page.goto(`${base}/dev-cards/gallery-agent-use.html?theme=${theme}`, { waitUntil: "networkidle" });
      await page.addStyleTag({ content: SANS });
      await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
      for (const id of Object.keys(EXPECTED)) await page.waitForSelector(`[data-agent-use="${id}"]`, { timeout: 20000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(500);
      await page.screenshot({ path: file, fullPage: true });
      const facts = await page.evaluate(() => ({
        lines: Object.fromEntries(
          [...document.querySelectorAll("[data-agent-use]")].map((el) => [el.getAttribute("data-agent-use"), el.querySelector("[data-agent-use-status]")?.textContent ?? ""]),
        ),
        leaks: ["agent:main", "Frank's decision"].filter((text) => document.body.innerText.includes(text)),
        overflow: document.documentElement.scrollWidth - innerWidth,
        font: getComputedStyle(document.querySelector("[data-agent-use-status]") ?? document.body).fontFamily,
      }));
      const wrong = Object.entries(EXPECTED).filter(([id, line]) => facts.lines[id] !== line).map(([id]) => id);
      const ok = wrong.length === 0 && facts.leaks.length === 0 && facts.overflow <= 0 && errors.length === 0;
      if (!ok) failures += 1;
      console.log(JSON.stringify({ shot: name, ok, wrong, ...facts, errors }));
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ shot: name, error: String(error), errors }));
      await page.screenshot({ path: file, fullPage: true }).catch(() => {});
    }
    if (process.env.SHOTS_AS_BASE64 === "1") {
      try {
        console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
      } catch {
        // No shot was taken.
      }
    }
    await context.close();
  }
}
await browser.close();
process.exit(failures ? 1 : 0);
