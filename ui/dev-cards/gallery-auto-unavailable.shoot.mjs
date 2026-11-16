/**
 * Shots of gallery-auto-unavailable.tsx on a desktop and a phone, light and dark. Run vite from `ui/` on a free port
 * first (`VITE_NO_HTTPS=1 npx vite --port 3476 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-auto-unavailable.shoot.mjs http://127.0.0.1:3476 <out-dir>
 *
 * With `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`, for a run on a remote runner. It
 * prints whether Auto and the switch are disabled, and lists console errors at the end.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3476";
const out = path.resolve(process.argv[3] ?? "auto-unavailable-shots");
mkdirSync(out, { recursive: true });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });

async function session(label, size, theme, mobile) {
  const context = await browser.newContext({ viewport: size, hasTouch: mobile, isMobile: mobile, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${label}: ${String(e).slice(0, 300)}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${label}: ${m.text().slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-auto-unavailable.html?theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.locator("[data-auto-pick-unavailable]").waitFor({ state: "visible", timeout: 60_000 });
  await sleep(500);
  const auto = page.getByRole("radio", { name: "Auto" });
  console.log(`${label}: Auto disabled = ${await auto.isDisabled()}; switch disabled = ${await page.getByRole("checkbox").isDisabled()}`);
  console.log(`${label}: page scrolls sideways = ${await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)}`);
  const file = path.join(out, `${label}.png`);
  await page.screenshot({ path: file, fullPage: true });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${label} ${readFileSync(file).toString("base64")}`);
  await context.close();
}

await session("desktop-light", { width: 1280, height: 720 }, "light", false);
await session("desktop-dark", { width: 1280, height: 720 }, "dark", false);
await session("mobile-light", { width: 390, height: 844 }, "light", true);
await session("mobile-dark", { width: 390, height: 844 }, "dark", true);
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify({ at: new Date().toISOString(), errors }, null, 2));
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
