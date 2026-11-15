/**
 * Films the sidebar's chat search frame by frame, on the desktop column of the shell gallery (gallery-shell.html: the
 * real Sidebar, chat list and search over the fake gateway, whose `search.query` answers from the fixture chats).
 * Frank (2026-11-15 and 16): the search "should do what agents does and take the sidebar when anything is typed in
 * it, blank it immediately and show results"; "the user sticky bar at the bottom also goes during search"; one row
 * of field, agent switcher and filter; and "the search should expand over the agents when its active ... the search
 * doesnt expand over the read icon though".
 *
 * At every task end that changed the page and at every animation frame it records, and fails on:
 * - the swap: text in the field with the results drawn and the list and the person's card hidden, or none of it;
 *   the agent switcher's list open with no results drawn;
 * - the row: the field's glyph and typed text never moving (they stay on the sidebar's columns while the field
 *   widens and narrows), the field never reaching the filter's sliders, and the field, not the switcher, on top
 *   where they overlap.
 * It films the window with the DevTools screencast under a throttled CPU (FRAMES_CPU_THROTTLE, default 4). Then it
 * measures the row's columns against the sidebar's (the glyph on the headings' column, the border 4px outside it,
 * the sliders' right edge on the pins'), and shoots the row at rest with All agents and with a long agent name,
 * widened on focus, part way through widening, with results and with none, in light and dark (guide lines on the
 * columns in `0-columns-*`), and the phone drawer with results. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-shell-chat-search-frames.shoot.mjs http://127.0.0.1:3437 /path/to/out
 *
 * It writes <out>/<press>/<nnn>-<ms>.jpg, <out>/<press>.json and <out>/shots/*.png, and exits 1 on any failure.
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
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
const SWITCHER = "[data-sidebar-agent-switcher]";
mkdirSync(path.join(out, "shots"), { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const errors = [];
const failures = [];

async function openGallery(page, query) {
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/dev-cards/${query}`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector(FIELD, { timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(800);
}

/** Picks an agent from the switcher's list by its row's text (All agents, or an agent's name). */
async function pickAgent(page, name) {
  await page.locator(SWITCHER).click();
  await page.locator("[data-sidebar-agent-picker] button", { hasText: name }).first().click();
  await page.waitForTimeout(400);
}

/** Lets go of the field by pressing on the page column, away from the sidebar. */
async function pressPage(page) {
  await page.mouse.click(900, 600);
}

// ---------------------------------------------------------------------------------------------------------------
// The frames
// ---------------------------------------------------------------------------------------------------------------

const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: "light" });
const tab = await context.newPage();
await openGallery(tab, "gallery-shell.html?controls=0");
await pickAgent(tab, "All agents");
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
      const results = document.querySelector("[data-sidebar-chat-search-results]");
      const box = document.querySelector("label[data-sidebar-chat-search]").getBoundingClientRect();
      const glyph = document.querySelector("label[data-sidebar-chat-search] svg").getBoundingClientRect();
      const input = document.querySelector('input[aria-label="Search chats"]');
      const filterBox = document.querySelector("[aria-label^='Filter chats']").getBoundingClientRect();
      const slot = document.querySelector("[data-sidebar-agent-switcher-slot]");
      // What is on top 3px inside the field's right edge, half way down: the field, never the switcher.
      const probe = document.elementFromPoint(box.right - 3, box.top + box.height / 2);
      log.push({
        when,
        at: performance.timeOrigin + performance.now(),
        value: input?.value ?? null,
        results: Boolean(results) && drawn("[data-sidebar-chat-search-panel]"),
        rows: document.querySelectorAll("[data-sidebar-chat-search-row]").length,
        list: drawn("[data-sidebar-chat-search-below]") && Boolean(bodyBox && bodyBox.height > 0),
        card: drawn("[data-sidebar-user-card-slot]"),
        picker: Boolean(document.querySelector("[data-sidebar-agent-picker]")),
        glyphLeft: Math.round((glyph.left - aside.left) * 100) / 100,
        textLeft: Math.round((input.getBoundingClientRect().left - aside.left) * 100) / 100,
        fieldRight: Math.round((box.right - aside.left) * 100) / 100,
        filterLeft: Math.round((filterBox.left - aside.left) * 100) / 100,
        fieldOnTop: Boolean(probe && probe.closest("label[data-sidebar-chat-search]")),
        switcherOpacity: Number(getComputedStyle(slot).opacity),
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

/** What a recorded state gets wrong, or null. */
function wrong(entry, first) {
  const problems = [];
  if (entry.picker) {
    if (entry.results) problems.push("results drawn under the switcher's list");
  } else {
    const open = Boolean(entry.value && entry.value.trim());
    if (entry.results !== open || entry.list === open || entry.card === open) problems.push(`swap out of step (results=${entry.results} list=${entry.list} card=${entry.card})`);
  }
  if (Math.abs(entry.glyphLeft - first.glyphLeft) > 0.5) problems.push(`glyph moved ${first.glyphLeft} -> ${entry.glyphLeft}`);
  if (Math.abs(entry.textLeft - first.textLeft) > 0.5) problems.push(`text moved ${first.textLeft} -> ${entry.textLeft}`);
  if (entry.fieldRight > entry.filterLeft - 3) problems.push(`field reaches the filter (${entry.fieldRight} vs ${entry.filterLeft})`);
  if (!entry.fieldOnTop) problems.push("the switcher drawn over the field");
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
  const bad = states.map((entry) => ({ entry, problem: wrong(entry, states[0]) })).filter((item) => item.problem);
  const widths = states.map((entry) => entry.fieldRight);
  console.log(JSON.stringify({
    press: name,
    throttle: THROTTLE,
    films: kept,
    states: states.length,
    frames: states.filter((entry) => entry.when === "frame").length,
    fieldRight: { from: widths[0], to: widths.at(-1), distinct: new Set(widths).size },
    wrong: bad.length,
    first: bad[0] ? { ms: bad[0].entry.ms, when: bad[0].entry.when, problem: bad[0].problem } : null,
  }));
  return bad.map(({ entry, problem }) => `${name}: at ${entry.ms} ms (${entry.when}) ${problem}`);
}

failures.push(...(await filmPress("0-widen-on-focus", () => tab.locator(FIELD).click())));
failures.push(...(await filmPress("1-type", () => tab.keyboard.type("stu", { delay: 40 }))));
if ((await tab.locator("[data-sidebar-chat-search-row]").count()) === 0) failures.push("typing showed no results");
failures.push(...(await filmPress("2-clear-narrows", () => tab.getByRole("button", { name: "Clear search" }).click())));
await tab.locator(FIELD).click();
await tab.waitForTimeout(600);
failures.push(...(await filmPress("3-type-one-key", () => tab.keyboard.press("s"))));
failures.push(...(await filmPress("4-backspace", () => tab.keyboard.press("Backspace"))));
await tab.keyboard.type("garden", { delay: 30 });
await tab.waitForTimeout(1200);
failures.push(...(await filmPress("5-escape-clears", () => tab.keyboard.press("Escape"))));
failures.push(...(await filmPress("6-escape-narrows", () => tab.keyboard.press("Escape"))));
failures.push(...(await filmPress("7-agents-open", () => tab.locator(SWITCHER).click())));
if ((await tab.locator("[data-sidebar-agent-picker]").count()) === 0) failures.push("the agent switcher's list did not open");
failures.push(...(await filmPress("8-agents-close", () => tab.locator(SWITCHER).click())));
await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
await context.close();

// ---------------------------------------------------------------------------------------------------------------
// The columns, and the shots
// ---------------------------------------------------------------------------------------------------------------

/**
 * The row on the sidebar's columns, measured from the DOM: the glyph on the column the headings' words start on,
 * the field's border 4px outside it, the typed text 10px after the glyph, and the filter's sliders ending where the
 * pins end. Returns the misses, and draws the columns as guide lines for the shot.
 */
async function checkColumns(page, theme, reference = "[data-push-header] > *") {
  const m = await page.evaluate((referenceSelector) => {
    const aside = document.querySelector("aside[data-sidebar-navigation-scope]").getBoundingClientRect();
    const field = document.querySelector("label[data-sidebar-chat-search]");
    const box = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left - aside.left, right: b.right - aside.left, centre: (b.left + b.right) / 2 - aside.left, width: b.width };
    };
    return {
      heading: box(document.querySelector(referenceSelector)),
      pin: box(document.querySelector("[data-sidebar-chat-pin]")),
      sliders: box(document.querySelector("[aria-label^='Filter chats'] svg")),
      field: box(field),
      glyph: box(field.querySelector("svg")),
      text: box(field.querySelector("input")),
      switcher: box(document.querySelector("[data-sidebar-agent-switcher]")),
      switcherStart: box(document.querySelector("[data-sidebar-agent-switcher] > *")),
    };
  }, reference);
  const misses = [];
  const near = (what, a, b) => { if (Math.abs(a - b) > 0.5) misses.push(`${theme}: ${what} ${a.toFixed(2)} vs ${b.toFixed(2)}`); };
  near("glyph left / headings' column", m.glyph.left, m.heading.left);
  near("field border / 4px outside the headings' column", m.field.left, m.heading.left - 4);
  near("text start / 10px after the glyph", m.text.left, m.glyph.right + 10);
  // The agent switcher at the left of what the field leaves: its avatar or label 10px after the field's border,
  // as the field's text is 10px after its glyph (Frank, 2026-11-16: "the agents should be aligned left").
  const fieldWide = m.field.right > m.switcher.left;
  if (!fieldWide) {
    near("switcher's start / 10px after the field", m.switcherStart.left, m.field.right + 10);
    if (m.switcher.right > m.sliders.left - 8) misses.push(`${theme}: the switcher runs up to the filter (${m.switcher.right})`);
  }
  if (m.pin && m.pin.width > 0) near("sliders' right / pins' right", m.sliders.right, m.pin.right);
  else if (reference.includes("push-header")) misses.push(`${theme}: no pinned chat to measure the sliders against`);
  console.log(JSON.stringify({ theme, columns: m }));
  await page.evaluate((cols) => {
    const aside = document.querySelector("aside[data-sidebar-navigation-scope]");
    for (const [x, colour] of cols) {
      const line = document.createElement("div");
      line.setAttribute("data-guide", "");
      line.style.cssText = `position:absolute;top:0;bottom:0;left:${x}px;width:1px;background:${colour};opacity:.7;z-index:99;pointer-events:none`;
      aside.appendChild(line);
    }
  }, [
    [m.heading.left, "#2563eb"],
    [m.field.left, "#16a34a"],
    [m.field.right + 10, "#2563eb"],
    [m.sliders.right, "#e11d48"],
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
  const shot = async (name, settle = 400) => {
    if (settle) await page.waitForTimeout(settle);
    await aside.screenshot({ path: path.join(out, "shots", `${theme}-${name}.png`) });
  };
  await pickAgent(page, "All agents");
  await pressPage(page);
  await shot("1-rest-all-agents");
  failures.push(...(await checkColumns(page, theme)));
  await shot("0-columns-rest", 0);
  await clearGuides(page);

  await pickAgent(page, "Bookkeeping");
  await pressPage(page);
  // This agent has no pinned chat to measure the sliders against; the rest holds.
  failures.push(...(await checkColumns(page, theme)).filter((miss) => !/\bpin/.test(miss)));
  await shot("0-columns-long-name", 0);
  await clearGuides(page);
  const switcher = await page.locator(SWITCHER).evaluate((button) => ({ clipped: button.querySelector("span").scrollWidth > button.querySelector("span").clientWidth, title: button.getAttribute("title") }));
  if (!switcher.clipped) failures.push(`${theme}: the long agent name was not ellipsised`);
  if (!switcher.title?.includes("Bookkeeping and receipts assistant")) failures.push(`${theme}: the switcher's title lacks the full name`);
  await shot("2-rest-long-name");
  await pickAgent(page, "All agents");
  await pressPage(page);

  // Part way through widening: the field's width transition paused at 80 ms of its 200.
  await page.locator(FIELD).click();
  // Only the CSS transitions: the page may hold an endless animation elsewhere (a pulse), which cannot be finished.
  await page.evaluate(() => document.getAnimations().filter((a) => a instanceof CSSTransition).forEach((animation) => { animation.pause(); animation.currentTime = 80; }));
  await shot("3-widening-mid", 0);
  await page.evaluate(() => document.getAnimations().filter((a) => a instanceof CSSTransition).forEach((animation) => animation.finish()));
  await shot("4-focus-wide");

  await page.keyboard.type("studio", { delay: 30 });
  await page.waitForSelector("[data-sidebar-chat-search-row]", { timeout: 10_000 });
  const titles = await page.locator("[data-sidebar-chat-search-row] button").evaluateAll((rows) => rows.map((row) => row.getAttribute("title")));
  if (new Set(titles).size !== titles.length) failures.push(`${theme}: a chat drawn twice: ${titles.join(", ")}`);
  console.log(JSON.stringify({ theme, rows: titles }));
  await shot("5-typing-results");
  // The list is hidden while the results show, so the results' own words stand for the column.
  failures.push(...(await checkColumns(page, theme, "[data-sidebar-chat-search-row] button span")));
  await shot("0-columns-typing", 0);
  await clearGuides(page);
  // Blurred with text, it stays wide.
  await pressPage(page);
  await shot("6-blurred-with-text");
  await page.locator(FIELD).fill("zzzz");
  await page.waitForSelector("text=No results", { timeout: 10_000 });
  await shot("7-no-results");
  // The switcher's list, its rows' faces on the sidebar's column with the field's glyph.
  await page.getByRole("button", { name: "Clear search" }).click();
  await pressPage(page);
  await page.waitForTimeout(400);
  await page.locator(SWITCHER).click();
  await page.waitForSelector("[data-sidebar-agent-picker]", { timeout: 10_000 });
  const faces = await page.evaluate(() => {
    const aside = document.querySelector("aside[data-sidebar-navigation-scope]").getBoundingClientRect();
    const glyph = document.querySelector("label[data-sidebar-chat-search] svg").getBoundingClientRect();
    return {
      glyph: glyph.left - aside.left,
      rows: [...document.querySelectorAll("[data-sidebar-agent-picker] button")].map((row) => row.firstElementChild.getBoundingClientRect().left - aside.left),
    };
  });
  console.log(JSON.stringify({ theme, pickerFaces: faces }));
  for (const left of faces.rows) {
    if (Math.abs(left - faces.glyph) > 0.5) failures.push(`${theme}: an agent row's face at ${left}, the glyph's column at ${faces.glyph}`);
  }
  await shot("8-agents-open");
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
    await page.screenshot({ path: path.join(out, "shots", "phone-drawer-rest.png") });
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
console.log("all checks passed: the swap, the row's columns, the glyph and text holding still, and the field short of the filter");
