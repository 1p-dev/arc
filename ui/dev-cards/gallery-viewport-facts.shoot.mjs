/**
 * Shots of the Viewport card gallery (gallery-viewport-facts.tsx) in Chromium with the phone's safe areas set through
 * `Emulation.setSafeAreaInsetsOverride`, each named `<phone>-<theme>-<app>-<state>.png`:
 *
 * - `iphone-pro-max`, 430 by 932 with a 59px top and a 34px bottom inset (Frank's iPhone), light and dark, as a tab
 *   and with the installed app's class; `narrowest`, 320 by 568 with a 20px top inset, light, as a tab;
 * - `view`: the screen as it opens; `edges`: with Mark the edges on; `card`: the whole card.
 *
 * Each case also reads into `result.json` what the card prints and checks it against what the browser was told: the
 * insets, the window's height, 100dvh, the fixed box, nothing wider than the screen, and the status-bar switch moving
 * the page's tag. It exits 1 when a check fails. Console errors and uncaught exceptions are listed at the end.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3437 --strictPort --host 127.0.0.1`),
 * then:
 *
 *   node dev-cards/gallery-viewport-facts.shoot.mjs http://127.0.0.1:3437 <out-dir>
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const CHROME = "/home/operator/.local/opt/google-chrome/opt/google/chrome/chrome";
const ARGS = ["--password-store=basic", "--use-mock-keychain"];

const PHONES = {
  "iphone-pro-max": { width: 430, height: 932, top: 59, bottom: 34 },
  narrowest: { width: 320, height: 568, top: 20, bottom: 0 },
};
/** [phone, theme, app] */
const CASES = [
  ["iphone-pro-max", "light", "tab"],
  ["iphone-pro-max", "dark", "tab"],
  ["iphone-pro-max", "light", "installed"],
  ["iphone-pro-max", "dark", "installed"],
  ["narrowest", "light", "tab"],
];

/** Runs in the page: the card's rows as label to value, and whether anything is wider than the screen. */
function read() {
  const rows = {};
  for (const row of document.querySelectorAll("[data-viewport-facts] dl > div")) {
    rows[row.querySelector("dt").textContent.trim()] = row.querySelector("dd").textContent.trim();
  }
  const card = document.querySelector("[data-viewport-facts]");
  return {
    rows,
    tag: document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.getAttribute("content") ?? null,
    sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth || card.scrollWidth > card.clientWidth,
  };
}

const [base, outDir] = process.argv.slice(2);
if (!base || !outDir) {
  console.error("usage: node dev-cards/gallery-viewport-facts.shoot.mjs <base-url> <out-dir>");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, args: ARGS });
const problems = [];
const results = [];
let failed = false;

for (const [phoneName, theme, app] of CASES) {
  const phone = PHONES[phoneName];
  const name = `${phoneName}-${theme}-${app}`;
  const context = await browser.newContext({
    viewport: { width: phone.width, height: phone.height },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: theme,
  });
  const page = await context.newPage();
  page.on("console", (msg) => msg.type() === "error" && problems.push(`${name}: console: ${msg.text()}`));
  page.on("pageerror", (error) => problems.push(`${name}: pageerror: ${error.message}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: phone.top, bottom: phone.bottom, left: 0, right: 0 },
  });
  const query = new URLSearchParams({ ...(theme === "dark" ? { theme } : {}), ...(app === "installed" ? { app } : {}) });
  await page.goto(`${base}/dev-cards/gallery-viewport-facts.html?${query}`, { waitUntil: "networkidle" });
  await page.waitForSelector("[data-viewport-facts] dd");
  await page.waitForTimeout(300);

  const before = await page.evaluate(read);
  await page.screenshot({ path: path.join(outDir, `${name}-view.png`) });
  await page.getByRole("switch", { name: "Mark the edges" }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(outDir, `${name}-edges.png`) });
  await page.getByRole("radio", { name: "default" }).click();
  await page.waitForTimeout(150);
  const after = await page.evaluate(read);
  // The card scrolls inside the stand-in page, so the window is made as tall as the card for its picture.
  const cardHeight = await page.evaluate(() => document.querySelector("[data-viewport-facts]").scrollHeight);
  await page.setViewportSize({ width: phone.width, height: Math.ceil(cardHeight) + 200 });
  await page.waitForTimeout(150);
  await page.locator("[data-viewport-facts]").screenshot({ path: path.join(outDir, `${name}-card.png`) });

  const expect = (label, actual, wanted) => {
    if (actual !== wanted) {
      failed = true;
      problems.push(`${name}: ${label} is ${actual}, expected ${wanted}`);
    }
  };
  expect("Top inset", before.rows["Top"], String(phone.top));
  expect("Bottom inset", before.rows["Bottom"], String(phone.bottom));
  expect("window.innerHeight", before.rows["window.innerHeight"], String(phone.height));
  expect("100dvh", before.rows["100dvh"], String(phone.height));
  expect("fixed box", before.rows["A fixed inset: 0 box"], `0 to ${phone.height}, ${phone.height} tall`);
  expect("tag before", before.tag, "black-translucent");
  expect("tag after", after.tag, "default");
  expect("row for the tag after", after.rows["Status-bar style tag"], "default");
  expect("installed class", before.rows["Installed-app class on html"], app === "installed" ? "true" : "false");
  expect("sideways overflow", before.sideways, false);
  results.push({ name, before, after });
  await context.close();
}

await browser.close();
writeFileSync(path.join(outDir, "result.json"), JSON.stringify({ results, problems }, null, 2));
console.log(JSON.stringify(results.map(({ name, before }) => ({ name, ...before.rows })), null, 1));
if (problems.length) console.log(`problems:\n${problems.join("\n")}`);
process.exit(failed ? 1 : 0);
