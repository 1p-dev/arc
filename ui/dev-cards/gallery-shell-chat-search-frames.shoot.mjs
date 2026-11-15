/**
 * Films the sidebar's chat search frame by frame as typing opens it and as its ×, Backspace and Escape empty it, on
 * the desktop column of the shell gallery (gallery-shell.html: the real Sidebar, chat list and search over the fake
 * gateway, whose `search.query` answers from the fixture chats). Frank (2026-11-15): "it should do what agents does
 * and take the sidebar when anything is typed in it, blank it immediately and show results", and "the user sticky
 * bar at the bottom also goes during search".
 *
 * While the field holds text its results take the place of everything under it (Folders, Pinned, the day groups)
 * and the person's card is hidden; empty, the results are gone and both are back. A state with the results and the
 * list both drawn (the old rows pushed down under the results), with neither, or with the card out of step, is the
 * bug. The agent switcher's list covers the field and the results too while it is open (Frank, 2026-11-16: "when i
 * select all agents it should cover the search as well"), so a state with the switcher's list and the field both
 * drawn is the bug as well. As gallery-shell-project-picker-frames.shoot.mjs does, this records those three at the end of every task that
 * changed the page and at every animation frame, and films the window with the DevTools screencast under a throttled
 * CPU (FRAMES_CPU_THROTTLE, default 4). Then it shoots the sidebar at rest, focused by a click and by Tab, with
 * results, with the switcher's list over them and with none, in light and dark, and the phone drawer with results. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-shell-chat-search-frames.shoot.mjs http://127.0.0.1:3437 /path/to/out
 *
 * It writes <out>/<press>/<nnn>-<ms>.jpg, <out>/<press>.json and <out>/shots/*.png, and exits 1 when any recorded
 * state is out of step. Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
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
mkdirSync(path.join(out, "shots"), { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const errors = [];

async function openGallery(page, query) {
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/dev-cards/${query}`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector(FIELD, { timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(800);
}

// ---------------------------------------------------------------------------------------------------------------
// The frames
// ---------------------------------------------------------------------------------------------------------------

const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: "light" });
const tab = await context.newPage();
await openGallery(tab, "gallery-shell.html?controls=0");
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
      const body = document.querySelector("[data-sidebar-chat-body]");
      const bodyBox = body ? body.getBoundingClientRect() : null;
      const results = document.querySelector("[data-sidebar-chat-search-results]");
      log.push({
        when,
        at: performance.timeOrigin + performance.now(),
        value: document.querySelector('input[aria-label="Search chats"]')?.value ?? null,
        results: Boolean(results) && drawn("[data-sidebar-chat-search-panel]"),
        rows: document.querySelectorAll("[data-sidebar-chat-search-row]").length,
        list: drawn("[data-sidebar-chat-search-below]") && Boolean(bodyBox && bodyBox.height > 0),
        field: drawn("[data-sidebar-chat-search-field-slot]") && Boolean(document.querySelector('input[aria-label="Search chats"]')?.getBoundingClientRect().height),
        picker: Boolean(document.querySelector("[data-sidebar-agent-picker]")),
        listTop: bodyBox && bodyBox.height > 0 ? Math.round(bodyBox.top) : null,
        card: drawn("[data-sidebar-user-card-slot]"),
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

/** Presses, films and records; returns the out-of-step states. */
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
  // In step: the switcher's list covering the field and the results; or text in the field, the results drawn, the
  // list and the card hidden; or the field over the list and the card, and no results.
  const inStep = (entry) => {
    if (entry.picker) return !entry.field && !entry.results;
    const open = Boolean(entry.value);
    return entry.field && entry.results === open && entry.list === !open && entry.card === !open;
  };
  const outOfStep = states.filter((entry) => !inStep(entry));
  console.log(JSON.stringify({
    press: name,
    throttle: THROTTLE,
    films: kept,
    states: states.length,
    frames: states.filter((entry) => entry.when === "frame").length,
    outOfStep: outOfStep.length,
    outOfStepFrames: outOfStep.filter((entry) => entry.when === "frame").length,
    first: outOfStep[0] ?? null,
    last: states.at(-1) ?? null,
  }));
  return outOfStep.map((entry) => `${name}: at ${entry.ms} ms (${entry.when}) value=${JSON.stringify(entry.value)} field=${entry.field} picker=${entry.picker} results=${entry.results} list=${entry.list} card=${entry.card}`);
}

const failures = [];
await tab.locator(FIELD).click();
failures.push(...(await filmPress("1-type", () => tab.keyboard.type("stu", { delay: 40 }))));
if ((await tab.locator("[data-sidebar-chat-search-row]").count()) === 0) failures.push("typing showed no results");
failures.push(...(await filmPress("2-clear", () => tab.getByRole("button", { name: "Clear search" }).click())));
failures.push(...(await filmPress("3-type-one-key", () => tab.keyboard.press("s"))));
failures.push(...(await filmPress("4-backspace", () => tab.keyboard.press("Backspace"))));
await tab.keyboard.type("garden", { delay: 30 });
await tab.waitForTimeout(1200);
failures.push(...(await filmPress("5-escape", () => tab.keyboard.press("Escape"))));
// The agent switcher over a search that holds text and results, and back.
const SWITCHER = "[data-sidebar-scope-row] button";
await tab.locator(FIELD).click();
await tab.keyboard.type("studio", { delay: 30 });
await tab.waitForTimeout(1200);
failures.push(...(await filmPress("6-agents-open", () => tab.locator(SWITCHER).first().click())));
if ((await tab.locator("[data-sidebar-agent-picker]").count()) === 0) failures.push("the agent switcher's list did not open");
failures.push(...(await filmPress("7-agents-close", () => tab.locator(SWITCHER).first().click())));
if ((await tab.locator(FIELD).inputValue()) !== "studio") failures.push("the field lost its text under the agent switcher");
if ((await tab.locator("[data-sidebar-chat-search-row]").count()) === 0) failures.push("the results did not come back after the agent switcher");
await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
await context.close();

// ---------------------------------------------------------------------------------------------------------------
// The shots: the field at rest, with results (one row per chat), with none; light and dark; and the phone drawer.
// ---------------------------------------------------------------------------------------------------------------

/**
 * The field on the agent row's columns (Frank, 2026-11-16: "the icon being out of line with the agents icon"),
 * measured from the DOM: the glyph's centre and size on the row's agent icon, the typed text on "All agents", the
 * clear button's centre on the filter's sliders, and the border as far outside the agent icon as outside the
 * sliders, so the gaps to the sidebar's edges match. Returns the misses, and draws the columns as guide lines.
 */
async function checkColumns(page, theme, withText) {
  const m = await page.evaluate(() => {
    const aside = document.querySelector("aside[data-sidebar-navigation-scope]").getBoundingClientRect();
    const buttons = document.querySelectorAll("[data-sidebar-scope-row] button");
    const field = document.querySelector("[data-sidebar-chat-search] label");
    const box = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left - aside.left, right: b.right - aside.left, centre: (b.left + b.right) / 2 - aside.left, width: b.width };
    };
    return {
      aside: aside.width,
      agentIcon: box(buttons[0].querySelector("svg, img")),
      agentLabel: box(buttons[0].querySelector("span")),
      sliders: box(buttons[buttons.length - 1].querySelector("svg")),
      field: box(field),
      glyph: box(field.querySelector("svg")),
      text: box(field.querySelector("input")),
      clear: box(field.querySelector("[data-sidebar-chat-search-clear] svg")),
    };
  });
  const misses = [];
  const near = (what, a, b) => { if (Math.abs(a - b) > 0.5) misses.push(`${theme}: ${what} ${a.toFixed(2)} vs ${b.toFixed(2)}`); };
  near("glyph centre / agent icon centre", m.glyph.centre, m.agentIcon.centre);
  near("glyph width / agent icon width", m.glyph.width, m.agentIcon.width);
  near("text start / All agents start", m.text.left, m.agentLabel.left);
  near("gap outside the agent icon / gap outside the sliders", m.agentIcon.left - m.field.left, m.field.right - m.sliders.right);
  near("left margin / right margin", m.field.left, m.aside - m.field.right);
  if (withText) {
    if (!m.clear) misses.push(`${theme}: no clear button with text in the field`);
    else near("clear centre / sliders centre", m.clear.centre, m.sliders.centre);
  }
  console.log(JSON.stringify({ theme, withText, columns: m }));
  // The columns as guide lines over the sidebar, for the shot.
  await page.evaluate((cols) => {
    const aside = document.querySelector("aside[data-sidebar-navigation-scope]");
    for (const [x, colour] of cols) {
      const line = document.createElement("div");
      line.setAttribute("data-guide", "");
      line.style.cssText = `position:absolute;top:0;bottom:0;left:${x}px;width:1px;background:${colour};opacity:.7;z-index:99;pointer-events:none`;
      aside.appendChild(line);
    }
  }, [
    [m.agentIcon.centre, "#e11d48"],
    [m.agentLabel.left, "#2563eb"],
    [m.sliders.centre, "#e11d48"],
    [m.field.left, "#16a34a"],
    [m.field.right, "#16a34a"],
  ]);
  return misses;
}

async function clearGuides(page) {
  await page.evaluate(() => document.querySelectorAll("[data-guide]").forEach((line) => line.remove()));
}

async function shootDesktop(theme) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: theme });
  const page = await ctx.newPage();
  await openGallery(page, `gallery-shell.html?controls=0${theme === "dark" ? "&theme=dark" : ""}`);
  const aside = page.locator("aside[data-sidebar-navigation-scope]");
  const shot = async (name) => {
    await page.waitForTimeout(400);
    await aside.screenshot({ path: path.join(out, "shots", `${theme}-${name}.png`) });
  };
  await shot("1-rest");
  failures.push(...(await checkColumns(page, theme, false)));
  await shot("0-columns-rest");
  await clearGuides(page);
  // Focus by a click and by Tab draw the same quiet hairline.
  await page.locator(FIELD).click();
  await shot("2-focus-click");
  await page.locator("[data-sidebar-scope-row] button").last().focus();
  await page.keyboard.press("Tab");
  if (!(await page.locator(FIELD).evaluate((input) => input === document.activeElement))) failures.push(`${theme}: Tab from the filter did not reach the field`);
  await shot("3-focus-tab");
  await page.keyboard.type("studio", { delay: 30 });
  await page.waitForSelector("[data-sidebar-chat-search-row]", { timeout: 10_000 });
  // The fixtures give the timetable chat three hits; it must be one row.
  const titles = await page.locator("[data-sidebar-chat-search-row] button").evaluateAll((rows) => rows.map((row) => row.getAttribute("title")));
  if (new Set(titles).size !== titles.length) failures.push(`${theme}: a chat drawn twice: ${titles.join(", ")}`);
  console.log(JSON.stringify({ theme, rows: titles }));
  await shot("4-results");
  failures.push(...(await checkColumns(page, theme, true)));
  await shot("0-columns-text");
  await clearGuides(page);
  await page.getByRole("button", { name: "Clear search" }).hover();
  await shot("5-results-clear-hover");
  await page.locator("[data-sidebar-scope-row] button").first().click();
  await shot("6-agents-over-search");
  await page.locator("[data-sidebar-scope-row] button").first().click();
  await page.locator(FIELD).fill("zzzz");
  await page.waitForSelector("text=No results", { timeout: 10_000 });
  await shot("7-no-results");
  await ctx.close();
}

await shootDesktop("light");
await shootDesktop("dark");

{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "light", hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/dev-cards/gallery-shell-phone.html?drawer=1&controls=0`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector('button[aria-label="Menu"]', { timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  await page.locator('button[aria-label="Menu"]').first().tap();
  await page.waitForSelector(FIELD, { timeout: 10_000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  const field = page.locator(FIELD);
  if (await field.count()) {
    await field.first().tap();
    await page.keyboard.type("studio", { delay: 30 });
    await page.waitForSelector("[data-sidebar-chat-search-row]", { timeout: 10_000 }).catch(() => failures.push("phone: no results"));
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, "shots", "phone-drawer-results.png") });
  } else {
    failures.push("phone: the drawer has no chat search field");
  }
  await ctx.close();
}

if (errors.length > 0) failures.push(`page errors: ${errors.join(" | ")}`);
await browser.close();
if (failures.length > 0) {
  console.log(`FAILED (${failures.length})\n${failures.slice(0, 30).join("\n")}`);
  process.exit(1);
}
console.log("all checks passed: no frame or task end has the results, the list and the card out of step");
