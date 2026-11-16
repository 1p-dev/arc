/**
 * Shots of the phone's bell (private-repo/1p/plans/mobile-shell/, section 04: the status corner is the bell alone),
 * on the shell-phone gallery (gallery-shell-phone.tsx), which draws the real corner over the shell galleries' stand-in
 * gateway: Frank's iPhone 14 Pro Max in light and dark, and the Galaxy S23 in light, each in these states:
 *
 * - `rest`: the new-chat page, the bell alone at the top right;
 * - `red`: a provider signed out (`alert=1`), so the bell is red with nothing else unread;
 * - `sheet`: the bell's sheet open, a notice, then the readouts as rows (`notices=1&bell=open`);
 * - `sheet-red`: the same with the provider alert, its row red;
 * - `providers`: provider status open in the sheet's place (`bell=providers`);
 * - `chat`: an open chat, its two controls in the top row beside the bell.
 *
 * Also the top edge under the clock (gallery-shell-frame.html, installed, new chat and Accounts): `edge-*`, for the seam
 * between iOS's flat strip and the page.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3481 --strictPort --host 127.0.0.1`; from a
 * lane worktree with a config of its own `cacheDir`, as dev-skills/testing-live says), then:
 *
 *   node dev-cards/gallery-shell-phone-bell.shoot.mjs http://127.0.0.1:3481 <out-dir> [chromium|webkit]
 *
 * Each shot prints a SHOT line with what the corner holds. Page errors are listed at the end; the run exits 0 either way.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { phone, setSafeAreaInsets } from "../e2e/phones.mjs";

const require = createRequire(import.meta.url);
const playwright = require("@playwright/test");

const [base, out, engine = "chromium"] = process.argv.slice(2);
if (!base || !out) throw new Error("usage: gallery-shell-phone-bell.shoot.mjs <base-url> <out-dir> [chromium|webkit]");
mkdirSync(out, { recursive: true });

const STATES = [
  ["rest", "thread=new"],
  ["red", "thread=new&alert=1"],
  ["sheet", "thread=new&notices=1&bell=open"],
  ["sheet-red", "thread=new&alert=1&notices=1&bell=open"],
  ["providers", "thread=new&alert=1&bell=providers"],
  ["chat", "thread=short"],
];
const SETS = [
  { device: phone("iphone-14-pro-max"), themes: ["light", "dark"], states: STATES.map(([name]) => name) },
  { device: phone("galaxy-s23"), themes: ["light"], states: ["rest", "sheet"] },
];

const browser = await playwright[engine].launch();
const errors = [];

async function open({ device, query, gallery }) {
  const context = await browser.newContext({
    viewport: { width: device.width, height: device.height },
    deviceScaleFactor: 2,
    hasTouch: true,
    // WebKit takes no isMobile; Chromium needs it for the phone's viewport rules.
    ...(engine === "chromium" ? { isMobile: true } : {}),
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${query}: ${error.message}`));
  if (engine === "chromium") await setSafeAreaInsets(page, { top: device.top, bottom: device.bottom });
  await page.goto(`${base}/dev-cards/${gallery}?${query}`, { waitUntil: "load", timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { page, context };
}

for (const { device, themes, states } of SETS) {
  for (const theme of themes) {
    for (const [state, query] of STATES.filter(([name]) => states.includes(name))) {
      const name = `${engine}-${device.name}-${theme}-${state}`;
      const { page, context } = await open({ device, query: `${query}${theme === "dark" ? "&theme=dark" : ""}`, gallery: "gallery-shell-phone.html" });
      try {
        await page.waitForSelector("[data-shell-bell]", { timeout: 30_000 });
        if (state.startsWith("sheet")) await page.waitForSelector("[data-bell-sheet-status]", { timeout: 15_000 });
        if (state === "providers") await page.waitForSelector("[data-bell-sheet='providers']", { timeout: 15_000 });
        await page.waitForTimeout(900);
        const facts = await page.evaluate(() => {
          const corner = document.querySelector("[data-shell-corner-root]");
          const bell = document.querySelector("[data-shell-bell]");
          return {
            buttons: corner?.querySelectorAll("button").length ?? 0,
            bell: bell?.getAttribute("aria-label") ?? null,
            rows: [...document.querySelectorAll("[data-bell-readout]")].map((row) => row.textContent?.trim()),
          };
        });
        await page.screenshot({ path: path.join(out, `${name}.png`) });
        console.log(`SHOT ${name}  corner=${facts.buttons} button(s)  bell="${facts.bell}"  rows=${JSON.stringify(facts.rows)}`);
      } catch (error) {
        console.log(`FAILED ${name}: ${error.message.split("\n")[0]}`);
      } finally {
        await context.close();
      }
    }
  }
}

// The top edge: under the default style iOS paints the strip flat in theme-color; the page's top must be that colour.
const frank = phone("iphone-14-pro-max");
for (const theme of ["light", "dark"]) {
  for (const pageName of ["new", "accounts"]) {
    const name = `${engine}-edge-${theme}-${pageName}`;
    const { page, context } = await open({
      device: frank,
      query: `page=${pageName}&app=installed${theme === "dark" ? "&theme=dark" : ""}`,
      gallery: "gallery-shell-frame.html",
    });
    try {
      await page.waitForSelector("body[data-gallery-ready]", { timeout: 30_000 });
      await page.waitForTimeout(700);
      const meta = await page.evaluate(() => [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.getAttribute("content")));
      await page.screenshot({ path: path.join(out, `${name}.png`), clip: { x: 0, y: 0, width: frank.width, height: 220 } });
      console.log(`SHOT ${name}  theme-color=${JSON.stringify(meta)}`);
    } catch (error) {
      console.log(`FAILED ${name}: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }
}

await browser.close();
console.log(errors.length ? `ERRORS\n${errors.join("\n")}` : "no page errors");
