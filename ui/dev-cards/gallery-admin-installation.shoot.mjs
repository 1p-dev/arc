/**
 * Shoots the Admin › Installation gallery (gallery-admin-installation.tsx): User, Runtime and Background Tasks, each
 * whole at a desktop width and at 390 px on a touch device in light and dark, then each page's other states, and a
 * few presses (a task's Pause, the restart's question, the theme). It also checks what a screenshot cannot: every
 * control has a name, nothing scrolls sideways, and on a phone every button and switch on the page is at least 44 px
 * to a finger (its own box or its touch layer) and every link 24 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-admin-installation.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails;
 * `CHECKS=report` only reports them, for the "before" shots of a page the checks were written against.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
const reportOnly = process.env.CHECKS === "report";
mkdirSync(out, { recursive: true });

const PAGES = {
  user: ["plain", "loading"],
  runtime: ["advanced", "loading", "error", "offline"],
  tasks: ["empty", "unavailable", "error", "loading", "stopped", "offline"],
};
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-admin-installation.html?${query}`, { waitUntil: "networkidle" });
  await tab.waitForSelector("body[data-gallery-ready]");
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(400);
  return { tab, errors };
}

/** The whole page: the scroll container's height becomes the viewport's, so nothing below the fold is cut. */
async function shootWhole(tab, width, file) {
  const height = await tab.evaluate(() => {
    const scroller = document.querySelector(".page-backdrop");
    return Math.max(scroller?.scrollHeight ?? 0, document.body.scrollHeight);
  });
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 7000) });
  await tab.waitForTimeout(200);
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone the targets' reach. */
async function checks(tab, tag, phone) {
  const result = await tab.evaluate((isPhone) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();
    // The page's own body (every page marks it for its assistant); the header's shared Explain button is not
    // this page's to change.
    const root = document.querySelector("[data-gallery-page] [data-assist-surface]") ?? document.querySelector("[data-gallery-page]");
    const controls = [...root.querySelectorAll('button, a[href], input, [role="button"], [role="radio"], [role="switch"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.closest("label") : named(el)))
      .map((el) => el.outerHTML.slice(0, 120));
    // A press reaches as far as the control's own box or its touch layer, whichever is taller. The house segmented
    // control is a 34 px track on every page and is left out, as on the Fold Community page.
    // The layer is a `[data-touch-reach]` child or the control's own `::after`.
    const reach = (el) => {
      const own = el.getBoundingClientRect().height;
      const layer = el.querySelector("[data-touch-reach]");
      const after = getComputedStyle(el, "::after");
      const afterHeight = after.content !== "none" && after.position === "absolute" ? parseFloat(after.height) || 0 : 0;
      return Math.max(own, afterHeight, layer && getComputedStyle(layer).display !== "none" ? layer.getBoundingClientRect().height : 0);
    };
    const floor = (el) => (el.tagName === "A" && !el.className.includes("inline-flex h-") ? 23.5 : 43.5);
    const small = isPhone
      ? controls
          .filter((el) => el.getAttribute("role") !== "radio" && el.tagName !== "INPUT")
          .filter((el) => reach(el) < floor(el))
          .map((el) => `${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(reach(el))}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    return { unnamed, small, overflow };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const [page, states] of Object.entries(PAGES)) {
    for (const theme of ["light", "dark"]) {
      const { tab, errors } = await open(context, `page=${page}&state=full&theme=${theme}`);
      const tag = `${page}-full-${size}-${theme}`;
      await checks(tab, tag, touch);
      await shootWhole(tab, width, `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
    for (const state of states) {
      const theme = state === "error" || state === "offline" ? "dark" : "light";
      const { tab, errors } = await open(context, `page=${page}&state=${state}&theme=${theme}`);
      const tag = `${page}-${state}-${size}`;
      await checks(tab, tag, touch);
      await shootWhole(tab, width, `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  await context.close();
}

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

{
  // A task's Pause writes one pause for that task, and the row offers Resume.
  const { tab } = await open(context, "page=tasks&state=full");
  await tab.getByRole("button", { name: "Pause Media cleanup" }).click();
  await tab.getByRole("button", { name: "Resume Media cleanup" }).waitFor();
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "pause", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "maintenance.tasks.pause" && wrote[0].name === "media-cleanup")) {
    failures.push(`pause wrote ${JSON.stringify(wrote)}`);
  }
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "tasks-after-pause-desktop.png") });
  console.log("wrote tasks-after-pause-desktop.png");
  await tab.close();
}

{
  // The restart asks first, and Cancel sends nothing.
  const { tab } = await open(context, "page=runtime&state=full");
  await tab.getByRole("button", { name: /Restart/ }).first().click();
  await tab.getByText("Restart the runtime?").waitFor();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "runtime-restart-question-desktop.png") });
  console.log("wrote runtime-restart-question-desktop.png");
  await tab.getByRole("button", { name: "Cancel" }).click();
  const wrote = await writes(tab);
  if (wrote.some((w) => w.method === "gateway.restart")) failures.push("restart's Cancel restarted");
  await tab.close();
}

{
  // The theme takes effect at once.
  const { tab } = await open(context, "page=user&state=full");
  const dark = tab.getByRole("radio", { name: "Dark" });
  if ((await dark.count()) > 0) await dark.click();
  else await tab.getByRole("button", { name: /Dark/ }).click();
  await tab.waitForTimeout(400);
  const isDark = await tab.evaluate(() => document.documentElement.classList.contains("dark"));
  if (!isDark) failures.push("choosing Dark did not darken the page");
  await tab.screenshot({ path: path.join(out, "user-chose-dark-desktop.png") });
  console.log("wrote user-chose-dark-desktop.png");
  await tab.close();
}

await context.close();
await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 && !reportOnly ? 1 : 0);
