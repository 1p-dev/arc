/**
 * Shots of the shell-frame gallery (gallery-shell-frame.tsx), the app's real Layout around stand-in pages, for the
 * mobile shell's phase 2 (private-repo/1p/plans/mobile-shell/details/build-plan.md, lane 2):
 *
 * - phones (e2e/phones.mjs: the narrowest, the iPhone 14, Frank's iPhone 14 Pro Max and an Android phone with a camera
 *   cutout and the gesture bar, with their safe areas set over CDP), light and dark, installed (`app=installed`) and as a tab, on the new chat page, an open chat, Home and
 *   Admin's Accounts page (Frank's screenshot), and Accounts scrolled so its sticky header stands over the list;
 * - a desktop at 1280 by 800, light and dark, on an open chat and on Accounts (scrolled too), for the desktop's shell.
 *
 * Each shot prints one line: the bottom bar's height and the gap under it to the viewport's foot, whether the document
 * or #root can scroll, and the colour the screen shows under the clock and in the top row below it.
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. From `ui/`:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3471 --strictPort --host 127.0.0.1 &
 *   node dev-cards/gallery-shell-frame.shoot.mjs http://127.0.0.1:3471 <out-dir> [only-prefix]
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { phone, setSafeAreaInsets } from "../e2e/phones.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3471";
const out = path.resolve(process.argv[3] ?? "shots");
const only = process.argv[4] ?? "";
mkdirSync(out, { recursive: true });

const PHONES = ["narrowest", "iphone-14", "iphone-14-pro-max", "galaxy-s23"].map(phone);
const THEMES = ["light", "dark"];
const MODES = ["installed", "tab"];
const PHONE_PAGES = ["new", "chat", "home", "accounts"];

/** Runs in the page: what the shot's line reports. */
function measure() {
  const bar = document.querySelector('nav[aria-label="Primary navigation"]');
  const box = bar?.getBoundingClientRect();
  const scrolls = (el) => el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY);
  const root = document.getElementById("root");
  return {
    bar: box && box.height > 0 ? { height: Math.round(box.height), gap: Math.round(window.innerHeight - box.bottom) } : null,
    docScrolls: document.documentElement.scrollHeight > window.innerHeight + 1,
    rootScrolls: root ? scrolls(root) : false,
  };
}

/**
 * The colours a shot shows at points (CSS pixels), read from the shot itself, so a strip that takes no hits counts too.
 * Read after the shot rather than with clipped shots before it: a clipped shot resizes the emulated screen for a
 * moment, and what it re-lays out can still be settling when the real shot is taken.
 */
async function tonesIn(page, png, points, scale) {
  return page.evaluate(async ({ data, at, dpr }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    return at.map(([x, y]) => {
      const [r, g, b] = context.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data;
      return `rgb(${r},${g},${b})`;
    });
  }, { data: png.toString("base64"), at: points, dpr: scale });
}

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const errors = [];

async function shoot({ name, width, height, top = 0, bottom = 0, touch, query, scrollTo }) {
  if (only && !name.startsWith(only)) return;
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: touch ? 2 : 1,
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${name}: ${error.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !/WebSocket|favicon|Failed to load resource/i.test(msg.text())) errors.push(`${name}: ${msg.text().slice(0, 200)}`);
  });
  await setSafeAreaInsets(page, { top, bottom });
  // The gallery marks itself ready once its fonts are in; the dev server's avatar proxy has no runtime behind it and can
  // keep the network from going idle, so "networkidle" is not waited for. One retry for a first, cold load.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-shell-frame.html?${query}`, { waitUntil: "load", timeout: 60_000 });
      await page.waitForSelector("body[data-gallery-ready]", { timeout: 30_000 });
      break;
    } catch (error) {
      if (attempt >= 1) throw error;
    }
  }
  await page.waitForTimeout(scrollTo ? 900 : 600);
  const facts = await page.evaluate(measure);
  const png = await page.screenshot({ path: path.join(out, `${name}.png`) });
  // At the left edge, clear of the sidebar icon: the strip under the clock, and the top row under it.
  const [strip, row] = await tonesIn(page, png, [[4, 1], [4, top + 30]], touch ? 2 : 1);
  console.log(
    `SHOT ${name}  bar=${facts.bar ? `${facts.bar.height}px gap=${facts.bar.gap}px` : "none"}`
    + `  docScrolls=${facts.docScrolls} rootScrolls=${facts.rootScrolls}  strip=${strip} row=${row}`,
  );
  await context.close();
}

for (const theme of THEMES) {
  for (const p of PHONES) {
    for (const mode of MODES) {
      for (const pageName of PHONE_PAGES) {
        await shoot({
          name: `${p.name}-${theme}-${mode}-${pageName}`,
          width: p.width,
          height: p.height,
          top: p.top,
          bottom: p.bottom,
          touch: true,
          query: `page=${pageName}&theme=${theme}${mode === "installed" ? "&app=installed" : ""}`,
        });
      }
    }
  }
  const frank = phone("iphone-14-pro-max");
  for (const mode of MODES) {
    await shoot({
      name: `${frank.name}-${theme}-${mode}-accounts-scrolled`,
      width: frank.width,
      height: frank.height,
      top: frank.top,
      bottom: frank.bottom,
      touch: true,
      query: `page=accounts&scrolled=1&theme=${theme}${mode === "installed" ? "&app=installed" : ""}`,
      scrollTo: true,
    });
  }
  for (const pageName of ["chat", "accounts"]) {
    await shoot({ name: `desktop-${theme}-${pageName}`, width: 1280, height: 800, touch: false, query: `page=${pageName}&theme=${theme}` });
  }
  await shoot({
    name: `desktop-${theme}-accounts-scrolled`,
    width: 1280,
    height: 800,
    touch: false,
    query: `page=accounts&scrolled=1&theme=${theme}`,
    scrollTo: true,
  });
}

await browser.close();
if (errors.length) {
  console.log(`ERRORS ${errors.length}`);
  for (const line of [...new Set(errors)].slice(0, 40)) console.log(`  ${line}`);
}
