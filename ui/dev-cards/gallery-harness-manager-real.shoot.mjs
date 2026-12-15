/**
 * Shoots the real AdminHarnesses page (PR 1: Coders tab, Harnesses overview tab,
 * Machines bridge tab, and Claude Code per-harness detail) at desktop (1280x800)
 * and phone (390x844 coarse pointer), in both light and dark themes.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3439";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const CASES = [
  { file: "coders-desktop-light.png", query: "route=/admin/harnesses&mode=full&theme=light", width: 1280, height: 800, phone: false },
  { file: "coders-desktop-dark.png", query: "route=/admin/harnesses&mode=full&theme=dark", width: 1280, height: 800, phone: false },
  { file: "coders-fallback-desktop-light.png", query: "route=/admin/harnesses&mode=fallback&theme=light", width: 1280, height: 800, phone: false },
  { file: "coders-phone-light.png", query: "route=/admin/harnesses&mode=full&theme=light", width: 390, height: 844, phone: true },
  { file: "coders-phone-dark.png", query: "route=/admin/harnesses&mode=full&theme=dark", width: 390, height: 844, phone: true },
  { file: "harnesses-desktop-light.png", query: "route=/admin/harnesses?tab=harnesses&theme=light", width: 1280, height: 800, phone: false },
  { file: "harnesses-desktop-dark.png", query: "route=/admin/harnesses?tab=harnesses&theme=dark", width: 1280, height: 800, phone: false },
  { file: "harnesses-phone-light.png", query: "route=/admin/harnesses?tab=harnesses&theme=light", width: 390, height: 844, phone: true },
  { file: "harnesses-phone-dark.png", query: "route=/admin/harnesses?tab=harnesses&theme=dark", width: 390, height: 844, phone: true },
  { file: "machines-desktop-light.png", query: "route=/admin/harnesses?tab=machines&mode=full&theme=light", width: 1280, height: 800, phone: false },
  { file: "machines-desktop-dark.png", query: "route=/admin/harnesses?tab=machines&mode=full&theme=dark", width: 1280, height: 800, phone: false },
  { file: "machines-fallback-desktop-light.png", query: "route=/admin/harnesses?tab=machines&mode=fallback&theme=light", width: 1280, height: 800, phone: false },
  { file: "machines-phone-light.png", query: "route=/admin/harnesses?tab=machines&mode=full&theme=light", width: 390, height: 844, phone: true },
  { file: "machines-phone-dark.png", query: "route=/admin/harnesses?tab=machines&mode=full&theme=dark", width: 390, height: 844, phone: true },
  { file: "claude-detail-desktop-light.png", query: "route=/admin/harnesses/claude&theme=light", width: 1280, height: 800, phone: false },
  {
    file: "pool-chip-before-desktop-light.png",
    cropFile: "pool-chip-before-crop-light.png",
    query: "view=pool-chip-before&theme=light",
    width: 1280,
    height: 800,
    phone: false,
    hoverPoolChip: true,
  },
  {
    file: "pool-chip-after-desktop-light.png",
    cropFile: "pool-chip-after-crop-light.png",
    query: "view=pool-chip-after&theme=light",
    width: 1280,
    height: 800,
    phone: false,
    hoverPoolChip: true,
  },
];

const desktopBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu"],
});
const phoneBrowser = await chromium.launch({
  args: [
    "--no-first-run",
    "--disable-gpu",
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  ],
});

const failures = [];

for (const c of CASES) {
  const browser = c.phone ? phoneBrowser : desktopBrowser;
  const context = await browser.newContext({
    viewport: { width: c.width, height: c.height },
    hasTouch: c.phone,
    isMobile: c.phone,
    deviceScaleFactor: 1,
  });

  await context.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent =
        'html, body { font-family: "Inter", "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
      document.head.appendChild(style);
    });
  });

  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${String(err)}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });

  await page.goto(`${base}/dev-cards/gallery-harness-manager-real.html?${c.query}`, {
    waitUntil: "networkidle",
  });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);

  if (c.hoverPoolChip) {
    const trigger = page.locator("[data-composer-pool-trigger]");
    await trigger.waitFor({ state: "visible" });
    await trigger.hover();
    await page.waitForSelector('[role="tooltip"]', { state: "visible", timeout: 3000 });
    await page.waitForTimeout(150);
  }

  const check = await page.evaluate((isPhone) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();

    const root = document.querySelector("[data-admin-harnesses-page]") ?? document.body;
    const controls = [...root.querySelectorAll('button, a[href], input, [role="button"], [role="radio"], [role="switch"]')].filter(visible);
    const unnamed = controls.filter((el) => !named(el)).map((el) => el.outerHTML.slice(0, 120));
    const small = isPhone
      ? controls
          .filter((el) => el.getAttribute("role") !== "radio" && el.tagName !== "INPUT")
          .filter((el) => el.getBoundingClientRect().height < 43.5)
          .map(
            (el) =>
              `${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`,
          )
      : [];
    const brokenImgs = [...document.querySelectorAll("img")]
      .filter((img) => !img.complete || img.naturalWidth === 0)
      .map((img) => img.getAttribute("src"));
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(
      document.documentElement.scrollWidth - window.innerWidth,
      scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
    );
    return { unnamed, small, brokenImgs, overflow };
  }, c.phone);

  console.log(JSON.stringify({ file: c.file, ...check, errors }));
  if (errors.length > 0) failures.push(`${c.file}: ${errors.join(" | ")}`);
  if (check.unnamed.length > 0) failures.push(`${c.file}: unnamed controls: ${check.unnamed.join(", ")}`);
  if (check.small.length > 0) failures.push(`${c.file}: targets <44px: ${check.small.join(", ")}`);
  if (check.brokenImgs.length > 0) failures.push(`${c.file}: broken imgs: ${check.brokenImgs.join(", ")}`);
  if (check.overflow > 1) failures.push(`${c.file}: horizontal overflow ${check.overflow}px`);

  await page.screenshot({ path: path.join(out, c.file), fullPage: false });
  if (c.cropFile) {
    const clip = await page.evaluate(() => {
      const composer = document.querySelector("[data-pool-chip-composer]")?.getBoundingClientRect();
      const tooltip = document.querySelector("[data-radix-popper-content-wrapper]")?.getBoundingClientRect();
      if (!composer) return null;
      const x1 = Math.max(0, Math.floor(Math.min(composer.left, tooltip ? tooltip.left : composer.left) - 24));
      const y1 = Math.max(0, Math.floor(Math.min(composer.top, tooltip ? tooltip.top : composer.top) - 24));
      const x2 = Math.min(window.innerWidth, Math.ceil(Math.max(composer.right, tooltip ? tooltip.right : composer.right) + 24));
      const y2 = Math.min(window.innerHeight, Math.ceil(Math.max(composer.bottom, tooltip ? tooltip.bottom : composer.bottom) + 24));
      return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
    });
    if (clip && clip.width > 0 && clip.height > 0) {
      await page.screenshot({ path: path.join(out, c.cropFile), clip });
    }
  }
  await context.close();
}

await desktopBrowser.close();
await phoneBrowser.close();

if (failures.length > 0) {
  console.error("FAILURES:\n" + failures.join("\n"));
  process.exit(1);
}
console.log(`ALL ${CASES.length} SHOTS PASSED`);
