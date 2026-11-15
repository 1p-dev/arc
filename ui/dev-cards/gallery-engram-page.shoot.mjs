/**
 * Shoots the Engram page's gallery (gallery-engram-page.tsx): each tab (Overview, History, Settings) whole at a
 * desktop width and at 390 px on a touch device, light and dark; the page's states (empty, a failed read, loading,
 * not available on this runtime, safety-locked, paused for low model capacity); History's own states (no runs, a
 * failed read, loading, one Memory Space with its daily activity, a run opened); Settings' search with no match; and
 * three writes, each checked for what it sent: Queue now from Overview, a Memory Space's schedule and the scheduling
 * settings from Settings. It also checks what a screenshot cannot: every control has a name, nothing scrolls
 * sideways, and on a phone every button and field on the page is at least 44 px and every link 24 px. Run vite from
 * `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-engram-page.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const TABS = ["overview", "history", "settings"];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-engram-page.html?${query}`, { waitUntil: "networkidle" });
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

async function shoot(tab, file) {
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone 44 px targets on the page's body. */
async function checks(tab, tag, phone) {
  const result = await tab.evaluate((isPhone) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.labels && el.labels.length > 0 ? "labelled" : "") ||
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();
    const controls = [...document.querySelectorAll('button, a[href], input, [role="button"], [role="combobox"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.id || el.closest("label") : named(el)))
      .map((el) => el.outerHTML.slice(0, 120));
    // Buttons and fields take a 44 px press on a phone, through their own height or the house's invisible press
    // layer (`[@media(pointer:coarse)]` spans, measured here as the control's own box grown by its children); links
    // in a row's text take 24 px (WCAG 2.5.8). A switch is pressed through its row's label, so it is left out.
    const pressHeight = (control) => {
      // The house search field's press layer sits in its label, beside the input.
      const el = control.closest("[data-shell-search-field]") ?? control;
      const own = el.getBoundingClientRect();
      let top = own.top;
      let bottom = own.bottom;
      for (const child of el.querySelectorAll("[aria-hidden='true']")) {
        if (getComputedStyle(child).position !== "absolute") continue;
        const r = child.getBoundingClientRect();
        if (r.height > 0) {
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
      }
      return bottom - top;
    };
    const root = document.querySelector("[data-engram-page]") ?? document.querySelector('[data-assist-surface^="Engram"]');
    const floor = (el) => (el.tagName === "A" ? 23.5 : 43.5);
    const small = isPhone && root
      ? [...root.querySelectorAll('button:not([role="switch"]):not([role="radio"]), a[href], input, [role="combobox"]')]
          .filter(visible)
          .filter((el) => pressHeight(el) < floor(el))
          .map((el) => `${(el.getAttribute("aria-label") ?? el.textContent ?? el.getAttribute("name") ?? "").trim().slice(0, 40)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(pressHeight(el))}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    // A table or list that scrolls sideways inside the page is sideways scroll too.
    const inner = [...document.querySelectorAll(".page-backdrop *")]
      .filter((el) => visible(el) && el.scrollWidth - el.clientWidth > 1 && ["auto", "scroll"].includes(getComputedStyle(el).overflowX))
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ").slice(0, 3).join(".")} +${el.scrollWidth - el.clientWidth}px`);
    return { unnamed, small, overflow, inner };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
  if (result.inner.length > 0) failures.push(`${tag}: scrolls sideways inside ${result.inner.join(", ")}`);
}

async function step(name, body) {
  try {
    await body();
  } catch (error) {
    failures.push(`${name}: ${String(error).split("\n")[0]}`);
    console.log(JSON.stringify({ step: name, error: String(error).split("\n")[0] }));
  }
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const tabName of TABS) {
    for (const theme of ["light", "dark"]) {
      const { tab, errors } = await open(context, `tab=${tabName}&theme=${theme}`);
      const tag = `${tabName}-${size}-${theme}`;
      await checks(tab, tag, touch);
      await shootWhole(tab, width, `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  const STATES = [
    ["overview", "state=empty"],
    ["overview", "state=error"],
    ["overview", "state=loading"],
    ["overview", "state=unavailable"],
    ["overview", "state=locked"],
    ["overview", "state=lowcap"],
    ["overview", "queue=error"],
    ["overview", "queue=loading"],
    ["history", "runs=empty"],
    ["history", "runs=error"],
    ["history", "runs=loading"],
    ["history", "space=legal-memory"],
    ["settings", "state=locked"],
    ["settings", "state=empty"],
  ];
  for (const [tabName, query] of STATES) {
    const { tab, errors } = await open(context, `tab=${tabName}&${query}`);
    const tag = `${tabName}-${query.replace(/[=&]/g, "-")}-${size}`;
    await checks(tab, tag, touch);
    await shootWhole(tab, width, `${tag}.png`);
    if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
    await tab.close();
  }
  await context.close();
}

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

await step("queue-now", async () => {
  // Queue now on a Memory Space that is free to sleep writes one trigger for it.
  const { tab } = await open(context, "tab=overview");
  const link = tab.getByRole("link", { name: "Coordinator memory" }).first();
  const row = link.locator("xpath=ancestor::*[.//button[contains(., 'Queue now')]][1]");
  await row.getByRole("button", { name: /Queue now/ }).click();
  await tab.waitForTimeout(400);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "queue-now", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "engram.trigger" && wrote[0].slug === "coordinator-memory")) {
    failures.push(`queue now wrote ${JSON.stringify(wrote)}`);
  }
  await tab.close();
});

await step("history-open-run", async () => {
  // A run opened: its inbox, cleanup and fault details.
  const { tab } = await open(context, "tab=history");
  await tab.getByRole("button", { name: /Show details for ombd-test-paris/ }).first().click();
  await tab.waitForTimeout(300);
  await shoot(tab, "history-run-open-desktop.png");
  await tab.close();
});

await step("settings-no-match", async () => {
  const { tab } = await open(context, "tab=settings");
  const search = tab.getByLabel(/Find a Memory Space|Search Memory Spaces/);
  await search.fill("zzz");
  await search.scrollIntoViewIfNeeded();
  await tab.waitForTimeout(300);
  await shoot(tab, "settings-no-match-desktop.png");
  await tab.close();
});

await step("settings-save", async () => {
  // The scheduling settings: one changed number and Save changes write one update with it.
  const { tab } = await open(context, "tab=settings");
  await tab.getByLabel("Maximum concurrent runs").fill("3");
  await tab.getByRole("button", { name: /Save changes/ }).click();
  await tab.waitForTimeout(400);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "settings-save", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "engram.coordinator.settings.update" && wrote[0].patch?.maxConcurrent === 3)) {
    failures.push(`settings save wrote ${JSON.stringify(wrote)}`);
  }
  await tab.close();
});

await step("schedule-save", async () => {
  // One Memory Space's schedule: its own Save writes only its slug and thresholds.
  const { tab } = await open(context, "tab=settings");
  const files = tab.locator("#engram-coordinator-memory-files");
  await files.fill("20");
  const row = files.locator("xpath=ancestor::*[.//button[contains(., 'Save schedule')]][1]");
  await row.getByRole("button", { name: /Save schedule/ }).click();
  await tab.waitForTimeout(400);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "schedule-save", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "engram.memory.settings.update" && wrote[0].slug === "coordinator-memory" && wrote[0].patch?.thresholdFiles === 20)) {
    failures.push(`schedule save wrote ${JSON.stringify(wrote)}`);
  }
  await tab.close();
});

await context.close();
await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
