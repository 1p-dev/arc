/**
 * Films the sidebar's chat search frame by frame on the desktop column of the shell gallery (gallery-shell.html: the
 * real Sidebar, chat list and search over the fake gateway, whose `search.query` answers from the fixture chats).
 * Frank (2026-11-15 and 16): the search "should do what agents does and take the sidebar when anything is typed in
 * it, blank it immediately and show results"; "the user sticky bar at the bottom also goes during search"; and the
 * agent scope row as `[All agents] ... [search] [read options]`, the search icon opening the field over the row.
 *
 * At every task end that changed the page and at every animation frame it records, and fails on:
 * - the swap (ui-motion's one-render rule): text in the field with the results drawn and the list and the person's
 *   card hidden, or none of it; the agent switcher's list open with no results drawn;
 * - the row: the open field reaching the filter's sliders, or the switcher drawn over the field where they overlap;
 *   the closed row without its search icon; and, once the field has settled open, its glyph off the sidebar's
 *   column or its text off the column 10px after it.
 * It films the window with the DevTools screencast under a throttled CPU (FRAMES_CPU_THROTTLE, default 4), and
 * measures the closed row against the sidebar's columns (the switcher's label on the headings' column, the sliders
 * ending where the pins end). It checks the phone drawer opens the field and shows results. Run vite from `ui/` on a
 * free port, then:
 *
 *   node dev-cards/gallery-shell-chat-search-frames.shoot.mjs http://127.0.0.1:3437 /path/to/out
 *
 * It writes <out>/<press>/<nnn>-<ms>.jpg and <out>/<press>.json, and exits 1 on any failure. Meant for a runner
 * (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3437";
const out = process.argv[3] ?? "shots";
const THROTTLE = Number(process.env.FRAMES_CPU_THROTTLE ?? 4);
/** How long after a press to keep filming: the search's 250 ms pause and its answer, slowed by the throttle. */
const FILM_MS = 1800;
const FIELD = 'input[aria-label="Search chats"]';
const TOGGLE = "[data-sidebar-chat-search-toggle]";
const SWITCHER = "[data-sidebar-agent-switcher]";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const errors = [];
const failures = [];

async function openGallery(page, query) {
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/dev-cards/${query}`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector(TOGGLE, { timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(800);
}

/** Picks an agent from the switcher's list by its row's text. */
async function pickAgent(page, name) {
  await page.locator(SWITCHER).click();
  await page.locator("[data-sidebar-agent-picker] button", { hasText: name }).first().click();
  await page.waitForTimeout(400);
}

const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: "light" });
const tab = await context.newPage();
await openGallery(tab, "gallery-shell.html?controls=0");
await pickAgent(tab, "All agents");

// ---------------------------------------------------------------------------------------------------------------
// The closed row on the sidebar's columns
// ---------------------------------------------------------------------------------------------------------------

{
  const m = await tab.evaluate(() => {
    const aside = document.querySelector("aside[data-sidebar-navigation-scope]").getBoundingClientRect();
    const box = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left - aside.left, right: b.right - aside.left, width: b.width };
    };
    return {
      heading: box(document.querySelector("[data-push-header] > *")),
      pin: box(document.querySelector("[data-sidebar-chat-pin]")),
      label: box(document.querySelector("[data-sidebar-agent-switcher] span")),
      toggle: box(document.querySelector("[data-sidebar-chat-search-toggle]")),
      filter: box(document.querySelector("[aria-label^='Filter chats']")),
      sliders: box(document.querySelector("[aria-label^='Filter chats'] svg")),
    };
  });
  console.log(JSON.stringify({ closedRow: m }));
  const near = (what, a, b) => { if (Math.abs(a - b) > 0.5) failures.push(`${what}: ${a.toFixed(2)} vs ${b.toFixed(2)}`); };
  near("switcher label / headings' column", m.label.left, m.heading.left);
  near("search icon's box / 4px before the filter", m.toggle.right, m.filter.left - 4);
  near("search icon's box / the filter's size", m.toggle.width, m.filter.width);
  if (m.pin) near("sliders' right / pins' right", m.sliders.right, m.pin.right);
}

// ---------------------------------------------------------------------------------------------------------------
// The frames
// ---------------------------------------------------------------------------------------------------------------

const cdp = await context.newCDPSession(tab);
await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });
let film = null;
cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
  if (film) film.push({ data, at: metadata.timestamp * 1000 });
  void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
});

async function startRecording() {
  await tab.evaluate(() => {
    const log = [];
    const drawn = (selector) => {
      const element = document.querySelector(selector);
      return element ? getComputedStyle(element).display !== "none" : false;
    };
    const read = (when) => {
      const aside = document.querySelector("aside[data-sidebar-navigation-scope]").getBoundingClientRect();
      const body = document.querySelector("[data-sidebar-chat-body]");
      const bodyBox = body ? body.getBoundingClientRect() : null;
      const label = document.querySelector("label[data-sidebar-chat-search]");
      const box = label.getBoundingClientRect();
      const glyph = label.querySelector("svg").getBoundingClientRect();
      const input = label.querySelector("input");
      const filterBox = document.querySelector("[aria-label^='Filter chats']").getBoundingClientRect();
      const toggle = document.querySelector("[data-sidebar-chat-search-toggle]");
      const fieldShown = getComputedStyle(label).visibility === "visible";
      // What is on top 3px inside the field's left edge, half way down: the field, never the switcher.
      const probe = fieldShown ? document.elementFromPoint(box.left + 3, box.top + box.height / 2) : null;
      const x = (value) => Math.round((value - aside.left) * 100) / 100;
      log.push({
        when,
        at: performance.timeOrigin + performance.now(),
        value: input.value,
        results: Boolean(document.querySelector("[data-sidebar-chat-search-results]")) && drawn("[data-sidebar-chat-search-panel]"),
        list: drawn("[data-sidebar-chat-search-below]") && Boolean(bodyBox && bodyBox.height > 0),
        card: drawn("[data-sidebar-user-card-slot]"),
        picker: Boolean(document.querySelector("[data-sidebar-agent-picker]")),
        fieldShown,
        toggleShown: getComputedStyle(toggle).visibility === "visible",
        fieldLeft: x(box.left),
        fieldRight: x(box.right),
        glyphLeft: x(glyph.left),
        textLeft: x(input.getBoundingClientRect().left),
        filterLeft: x(filterBox.left),
        fieldOnTop: !fieldShown || Boolean(probe && probe.closest("label[data-sidebar-chat-search]")),
      });
    };
    const observer = new MutationObserver(() => queueMicrotask(() => read("task")));
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "value"] });
    let running = true;
    const tick = () => {
      if (!running) return;
      read("frame");
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    window.__search = {
      stop: () => {
        running = false;
        observer.disconnect();
        return log;
      },
    };
  });
}

/** What a recorded state gets wrong, or null. `settled` is the last state of a press, once nothing moves. */
function wrong(entry, settled) {
  const problems = [];
  if (entry.picker) {
    if (entry.results) problems.push("results drawn under the switcher's list");
  } else {
    const open = Boolean(entry.value && entry.value.trim());
    if (entry.results !== open || entry.list === open || entry.card === open) problems.push(`swap out of step (results=${entry.results} list=${entry.list} card=${entry.card})`);
  }
  if (entry.fieldShown && entry.fieldRight > entry.filterLeft - 3) problems.push(`field reaches the filter (${entry.fieldRight} vs ${entry.filterLeft})`);
  if (!entry.fieldOnTop) problems.push("the switcher drawn over the field");
  if (!entry.fieldShown && !entry.toggleShown) problems.push("neither the field nor the search icon drawn");
  if (settled && entry.fieldShown) {
    if (Math.abs(entry.glyphLeft - 17) > 0.5) problems.push(`settled glyph at ${entry.glyphLeft}, not on the 17px column`);
    if (Math.abs(entry.textLeft - (entry.glyphLeft + 26)) > 0.5) problems.push(`settled text at ${entry.textLeft}, not 10px after the glyph`);
  }
  return problems.length ? problems.join("; ") : null;
}

/** Presses, films and records; returns the states that went wrong. */
async function filmPress(name, press) {
  await startRecording();
  film = [];
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, everyNthFrame: 1 });
  await tab.waitForTimeout(300);
  const pressedAt = Date.now();
  await press();
  await tab.waitForTimeout(FILM_MS);
  await cdp.send("Page.stopScreencast");
  const frames = film;
  film = null;
  const log = await tab.evaluate(() => window.__search.stop());

  const dir = path.join(out, name);
  mkdirSync(dir, { recursive: true });
  let kept = 0;
  for (const frame of frames) {
    const ms = Math.round(frame.at - pressedAt);
    if (ms < -100) continue;
    writeFileSync(path.join(dir, `${String(kept).padStart(3, "0")}-${ms < 0 ? "m" : ""}${Math.abs(ms)}ms.jpg`), Buffer.from(frame.data, "base64"));
    kept += 1;
  }
  const states = log.map((entry) => ({ ...entry, ms: Math.round(entry.at - pressedAt) })).filter((entry) => entry.ms >= -50);
  writeFileSync(path.join(out, `${name}.json`), JSON.stringify(states, null, 2));
  const bad = states
    .map((entry, index) => ({ entry, problem: wrong(entry, index === states.length - 1) }))
    .filter((item) => item.problem);
  const lefts = states.filter((entry) => entry.fieldShown).map((entry) => entry.fieldLeft);
  console.log(JSON.stringify({
    press: name,
    throttle: THROTTLE,
    films: kept,
    states: states.length,
    frames: states.filter((entry) => entry.when === "frame").length,
    fieldLeft: { from: lefts[0] ?? null, to: lefts.at(-1) ?? null, distinct: new Set(lefts).size },
    wrong: bad.length,
    first: bad[0] ? { ms: bad[0].entry.ms, when: bad[0].entry.when, problem: bad[0].problem } : null,
  }));
  return bad.map(({ entry, problem }) => `${name}: at ${entry.ms} ms (${entry.when}) ${problem}`);
}

failures.push(...(await filmPress("0-icon-opens", () => tab.locator(TOGGLE).click())));
if (!(await tab.locator(FIELD).evaluate((input) => input === document.activeElement))) failures.push("the icon did not give the field the caret");
failures.push(...(await filmPress("1-type", () => tab.keyboard.type("stu", { delay: 40 }))));
if ((await tab.locator("[data-sidebar-chat-search-row]").count()) === 0) failures.push("typing showed no results");
failures.push(...(await filmPress("2-clear-keeps-open", () => tab.getByRole("button", { name: "Clear search" }).click())));
failures.push(...(await filmPress("3-type-one-key", () => tab.keyboard.press("s"))));
failures.push(...(await filmPress("4-backspace", () => tab.keyboard.press("Backspace"))));
await tab.keyboard.type("garden", { delay: 30 });
await tab.waitForTimeout(1200);
failures.push(...(await filmPress("5-escape-clears", () => tab.keyboard.press("Escape"))));
failures.push(...(await filmPress("6-escape-closes", () => tab.keyboard.press("Escape"))));
if (!(await tab.locator(TOGGLE).evaluate((button) => button === document.activeElement))) failures.push("Escape did not give the caret back to the search icon");
await tab.locator(TOGGLE).click();
await tab.waitForTimeout(600);
failures.push(...(await filmPress("7-let-go-closes", () => tab.mouse.click(900, 600))));
failures.push(...(await filmPress("8-agents-open", () => tab.locator(SWITCHER).click())));
if ((await tab.locator("[data-sidebar-agent-picker]").count()) === 0) failures.push("the agent switcher's list did not open");
failures.push(...(await filmPress("9-agents-close", () => tab.locator(SWITCHER).click())));
await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
await context.close();

// ---------------------------------------------------------------------------------------------------------------
// The phone drawer
// ---------------------------------------------------------------------------------------------------------------

{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/dev-cards/gallery-shell-phone.html?drawer=1&controls=0`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector('button[aria-label="Menu"]', { timeout: 60_000 });
  await page.waitForTimeout(600);
  await page.locator('button[aria-label="Menu"]').first().tap();
  await page.waitForSelector(TOGGLE, { timeout: 10_000 }).catch(() => failures.push("phone: the drawer has no search icon"));
  await page.waitForTimeout(500);
  if (await page.locator(TOGGLE).count()) {
    await page.locator(TOGGLE).first().tap();
    await page.keyboard.type("studio", { delay: 30 });
    await page.waitForSelector("[data-sidebar-chat-search-row]", { timeout: 10_000 }).catch(() => failures.push("phone: no results"));
  }
  await ctx.close();
}

if (errors.length > 0) failures.push(`page errors: ${errors.join(" | ")}`);
await browser.close();
if (failures.length > 0) {
  console.log(`FAILED (${failures.length})\n${failures.slice(0, 30).join("\n")}`);
  process.exit(1);
}
console.log("all checks passed: the swap in one render, the row on its columns, the field short of the filter and on top");
