/**
 * Shoots gallery-picker-description.tsx, light and dark, at a desktop width and at 360 px on a touch device, and
 * prints what the description line measures: font size, line height, ink, the row's ground, the contrast between
 * them, the line's height (two lines when it wraps) and whether the page scrolls sideways. Run vite from `ui/` on a
 * free port, then:
 *
 *   node dev-cards/gallery-picker-description.shoot.mjs http://127.0.0.1:3477 /path/to/out
 *
 * With `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`, for a run on a remote runner.
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3477";
const out = path.resolve(process.argv[3] ?? "shots");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const SIZES = [
  ["desktop", 1000, 520, false],
  ["phone", 360, 700, true],
];

/** Reads a computed colour, `rgb()` or `color(srgb r g b)`, as 0 to 255 channels. */
const channels = (css) => {
  const m = css.match(/[\d.]+/g).map(Number);
  return css.startsWith("color(") ? m.slice(0, 3).map((v) => v * 255) : m.slice(0, 3);
};
const luminance = (c) => {
  const [r, g, b] = c.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

for (const theme of ["light", "dark"]) {
  for (const [label, width, height, touch] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.goto(`${base}/dev-cards/gallery-picker-description.html?theme=${theme}`, { waitUntil: "networkidle" });
    await page.waitForSelector("body[data-gallery-ready]");
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll("[data-model-row]")].map((row) => {
        const line = row.querySelector("[data-picker-item] > span:last-child");
        const cs = getComputedStyle(line);
        // The ground is the row's own fill, else the panel's.
        let el = row;
        let bg = getComputedStyle(el).backgroundColor;
        while ((bg === "rgba(0, 0, 0, 0)" || bg === "transparent") && el.parentElement) {
          el = el.parentElement;
          bg = getComputedStyle(el).backgroundColor;
        }
        return {
          id: row.getAttribute("data-model-row"),
          text: line.textContent,
          fontSize: cs.fontSize,
          lineHeight: cs.lineHeight,
          color: cs.color,
          bg,
          height: line.getBoundingClientRect().height,
        };
      }),
    );
    for (const r of rows) {
      const lines = Math.round(r.height / parseFloat(r.lineHeight));
      console.log(
        `${theme}-${label} ${r.id}: ${r.fontSize}/${r.lineHeight}, ${lines} line(s), contrast ${contrast(channels(r.color), channels(r.bg)).toFixed(2)}:1 (${r.color} on ${r.bg})`,
      );
    }
    console.log(`${theme}-${label}: page scrolls sideways = ${await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)}`);
    const file = path.join(out, `${theme}-${label}.png`);
    await page.locator("[data-gallery-panel]").screenshot({ path: file });
    if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${theme}-${label} ${readFileSync(file).toString("base64")}`);
    await context.close();
  }
}
await browser.close();
