/**
 * Shots of everything at the page frame's left, for a change that must not show: the real sidebar in each of its
 * states, the frame around a page and around Admin, a chat with tabs open, and the phone with its drawer. Every shot is
 * an existing gallery over the stand-in gateway, with invented data and the clock held still, so two trees that draw the
 * same thing give the same picture whenever they are shot.
 *
 * - `shell-*` (gallery-shell.html), 1600 and 1280 wide: the column `pinned`, `hidden`, and `float` (a real rest on the
 *   icon), with `settings` open, the project `picker` open, the `account` panel open and the "Empty Trash" question
 *   (`trash`); with the list 320 wide at 1280 (`wide-list`); and beside a chat, `chat-pinned`, `chat-hidden` and
 *   `chat-float`;
 * - `tabs-*` (gallery-panels-side.html), 1600 and 1280: tabs beside the chat, the sidebar away and floating; and at 1280
 *   a `reload` of that chat in three shots, before the chat is drawn, as it is drawn, and after. That one fails if the
 *   app rail stood in more than one place from its first frame on;
 * - `frame-*` (gallery-shell-frame.html), 1600 and 1280: the Dashboard and an Admin page;
 * - `inbox-*` (gallery-shell-frame.html), 1600 and 1280: the Inbox with its list in the list's place, with nothing open
 *   (`list`), an `entry` open, and beside it the list `hidden` and floating (`float`); 1280 with `three-tabs`; 1700 with
 *   the `side-chat` open; and 1100 wide, where it is one column (`narrow`);
 * - `phone-*` (gallery-shell-frame.html), 390 and 430 wide: the Dashboard and a chat, closed and with the drawer open,
 *   the drawer with `settings` open (where Manage's pages live now), and the Inbox.
 *
 * All of them light and dark. Beside each shot, `<name>.drawn.json` lists every text, control and icon on screen with
 * its box. Compare two folders with gallery-shell.shoot.mjs, which reads both files; shoot the first tree twice to see
 * the rasteriser's own noise. From `ui/`, with vite serving that tree:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3474 --strictPort --host 127.0.0.1
 *   node dev-cards/gallery-shell-places.shoot.mjs http://127.0.0.1:3474 <out>/before
 *   node dev-cards/gallery-shell.shoot.mjs compare <out>/before <out>/after
 *
 * A third argument shoots only the names that start with it. The run exits 1 when a shot could not be taken; console
 * errors are listed and do not fail it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3474";
const out = path.resolve(process.argv[3] ?? "shots");
const only = process.argv[4] ?? "";
mkdirSync(out, { recursive: true });

const NOW = new Date("2026-12-23T15:00:00Z");
const DESKTOP = [[1600, 1000], [1280, 800]];
const PHONE = [[390, 844], [430, 932]];
const SIDEBAR = "aside[data-sidebar-navigation-scope]";
const READY = "body[data-gallery-ready]";
const CHAT_LIST = `${SIDEBAR} [data-sidebar-chat-list]`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rests the pointer on the icon until the sidebar floats out, then moves inside it, where it stays out. */
async function float(page) {
  const icon = await page.locator("[data-sidebar-toggle]").boundingBox();
  await page.mouse.move(icon.x + icon.width / 2, icon.y + icon.height / 2);
  await page.locator(`${SIDEBAR}[data-sidebar-state="peek"]`).waitFor();
  await page.mouse.move(200, 24);
}
async function settings(page) {
  await page.locator('[data-app-rail-entry="builtin:settings"] button').click();
  await page.getByRole("dialog", { name: "Settings" }).waitFor();
}
async function picker(page) {
  await page.locator("[data-app-rail-project] button").click();
  await page.locator('[data-sidebar-panel="projects"]').waitFor();
}
async function account(page) {
  await page.locator('[data-app-rail-card] [aria-haspopup="dialog"]').click();
  await page.getByRole("dialog").waitFor();
}
async function trash(page) {
  await page.locator('[data-app-rail-entry="builtin:trash"] a').click({ button: "right" });
  await page.getByRole("menuitem", { name: /Empty Trash/ }).click();
  await page.getByRole("alertdialog").waitFor();
}
/** Hides the list from the icon and leaves it, so that a rest on it starts afresh. */
async function hide(page) {
  await page.locator("[data-sidebar-toggle]").click();
  await page.locator(`${SIDEBAR}[data-sidebar-state="hidden"]`).waitFor({ state: "attached" });
  await page.mouse.move(900, 500);
}
async function hideThenFloat(page) {
  await hide(page);
  await float(page);
}
/** The side chat opens from the Inbox's lists; then the first entry, beside the list. */
async function sideChatThenEntry(page) {
  await page.getByRole("button", { name: /^Open Help/ }).click();
  await page.locator("[data-site-assist-panel]").waitFor();
  await page.locator('[data-inbox-row^="entry:"] button').first().click();
  await page.locator(INBOX_ENTRY).waitFor();
}
/** Runs in the page before anything else: every place the app rail's left edge had, frame by frame. */
function followRail() {
  window.__railLefts = [];
  const look = () => {
    const rail = document.querySelector("[data-shell-rail-place]");
    const left = rail ? Math.round(rail.getBoundingClientRect().left) : null;
    if (left !== null && window.__railLefts.at(-1) !== left) window.__railLefts.push(left);
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}
async function drawTheChat(page, snap) {
  await snap("1-waiting");
  await page.evaluate(() => window.__drawChat());
  await page.locator("[data-panels-band]").first().waitFor();
  await snap("2-drawn");
  await sleep(600);
  const lefts = await page.evaluate(() => window.__railLefts);
  console.log(`RAIL left edge over the reload: ${lefts.join(", ")}`);
  if (lefts.length !== 1) throw new Error(`the app rail moved: ${lefts.join(", ")}`);
}
async function drawer(page) {
  await page.locator("[data-sidebar-toggle]").click();
  await page.locator("[data-mobile-sidebar-drawer]").waitFor();
}
async function drawerSettings(page) {
  await drawer(page);
  await settings(page);
}

const shell = (query) => ({ url: `gallery-shell.html?controls=0&${query}`, ready: CHAT_LIST, sizes: DESKTOP });
const frame = (page, sizes) => ({ url: `gallery-shell-frame.html?page=${page}`, ready: READY, sizes });
const inbox = (page, sizes, ready) => ({ ...frame(page, sizes), ready: `${READY} ${ready}` });
const INBOX_ENTRY = "[data-inbox-entry-pane] [data-testid=inbox-entry-title]";
const tabs = { url: "gallery-panels-side.html?tabs=3", ready: `${READY} [data-panels-band]`, sizes: DESKTOP };

const SHOTS = {
  "shell-pinned": shell("state=pinned"),
  "shell-wide-list": { ...shell("state=pinned&list=320"), sizes: [[1280, 800]] },
  "shell-hidden": shell("state=hidden"),
  "shell-float": { ...shell("state=hidden"), act: float, pointerStays: true },
  "shell-settings": { ...shell("state=pinned"), act: settings },
  "shell-picker": { ...shell("state=pinned"), act: picker },
  "shell-account": { ...shell("state=pinned"), act: account },
  "shell-trash": { ...shell("state=pinned"), act: trash },
  "shell-chat-pinned": shell("page=chat&state=pinned"),
  "shell-chat-hidden": shell("page=chat&state=hidden"),
  "shell-chat-float": { ...shell("page=chat&state=hidden"), act: float, pointerStays: true },
  "tabs-away": tabs,
  "tabs-reload": {
    url: "gallery-panels-side.html?tabs=3&wait=1",
    ready: `${READY} ${SIDEBAR}`,
    sizes: [[1280, 800]],
    before: followRail,
    act: drawTheChat,
  },
  "tabs-float": { ...tabs, act: float, pointerStays: true },
  "frame-dashboard": frame("home", DESKTOP),
  "frame-admin": frame("accounts", DESKTOP),
  "inbox-list": inbox("inbox", DESKTOP, "[data-inbox-pick-one]"),
  "inbox-entry": inbox("inbox-entry", DESKTOP, INBOX_ENTRY),
  "inbox-three-tabs": inbox("inbox-entry&others=1", [[1280, 800]], INBOX_ENTRY),
  "inbox-hidden": { ...inbox("inbox-entry", DESKTOP, INBOX_ENTRY), act: hide },
  "inbox-float": { ...inbox("inbox-entry", DESKTOP, INBOX_ENTRY), act: hideThenFloat, pointerStays: true },
  "inbox-side-chat": { ...inbox("inbox", [[1700, 1000]], "[data-inbox-pick-one]"), act: sideChatThenEntry },
  "inbox-narrow": inbox("inbox", [[1100, 800]], "[data-inbox-page=single] [data-inbox-row]"),
  "phone-inbox": inbox("inbox", PHONE, "[data-inbox-page=single] [data-inbox-row]"),
  "phone-dashboard": frame("home", PHONE),
  "phone-dashboard-drawer": { ...frame("home", PHONE), act: drawer },
  "phone-dashboard-drawer-settings": { ...frame("home", PHONE), act: drawerSettings },
  "phone-chat": frame("chat", PHONE),
  "phone-chat-drawer": { ...frame("chat", PHONE), act: drawer },
};

/** Runs in the page: every text, control and icon on screen, with its box to a hundredth of a pixel. */
function drawn() {
  const round = (n) => Math.round(n * 100) / 100;
  const onScreen = (r) => r.width >= 0.5 && r.bottom >= 0 && r.top <= innerHeight && r.right >= 0 && r.left <= innerWidth;
  const box = (r) => `${round(r.left)},${round(r.top)} ${round(r.width)}x${round(r.height)}`;
  const list = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (!text) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) if (onScreen(r)) list.push(`${text.slice(0, 32)} @ ${box(r)}`);
  }
  for (const el of document.querySelectorAll("button, a, svg, img, input, textarea, aside, main, [role=separator]")) {
    const r = el.getBoundingClientRect();
    if (onScreen(r)) list.push(`<${el.tagName.toLowerCase()} ${el.getAttribute("aria-label") ?? ""}> @ ${box(r)}`);
  }
  return list;
}

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const messages = new Map();
const failed = [];

async function shoot(name, { url, ready, before, act, pointerStays }, [width, height], theme) {
  const phone = width < 768;
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    isMobile: phone,
    hasTouch: phone,
    locale: "en-GB",
    timezoneId: "UTC",
  });
  try {
    await context.clock.setFixedTime(NOW);
    if (before) await context.addInitScript(before);
    const page = await context.newPage();
    const snap = (part) => page.screenshot({ path: path.join(out, `${name}-${part}.png`), caret: "hide" });
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => messages.set(`uncaught: ${error.message}`, name));
    page.on("console", (message) => {
      if (message.type() === "error") messages.set(message.text().slice(0, 300), name);
    });
    await page.goto(`${base}/dev-cards/${url}&theme=${theme}`, { waitUntil: "load", timeout: 90_000 });
    await page.locator(ready).first().waitFor({ state: "attached" });
    await page.evaluate(() => document.fonts.ready);
    await sleep(1500);
    await act?.(page, snap);
    // Off everything that shows a hover, unless the pointer is what holds the sidebar out.
    if (!pointerStays) await page.mouse.move(width - 1, height - 1);
    await sleep(600);
    await page.screenshot({ path: path.join(out, `${name}.png`), caret: "hide", animations: "disabled" });
    writeFileSync(path.join(out, `${name}.drawn.json`), `${JSON.stringify(await page.evaluate(drawn), null, 1)}\n`);
    console.log(`SHOT ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAILED ${name}: ${String(error).split("\n")[0]}`);
  } finally {
    await context.close();
  }
}

try {
  // One load that is not shot: the first one after vite starts pays for its dependency build.
  const warm = await browser.newPage();
  await warm.goto(`${base}/dev-cards/gallery-shell-frame.html?page=home`, { waitUntil: "load", timeout: 180_000 });
  await warm.locator(READY).waitFor({ state: "attached", timeout: 120_000 });
  await warm.close();
  for (const [shot, view] of Object.entries(SHOTS)) {
    for (const size of view.sizes) {
      for (const theme of ["light", "dark"]) {
        const name = `${shot}-${size[0]}-${theme}`;
        if (name.startsWith(only)) await shoot(name, view, size, theme);
      }
    }
  }
} finally {
  await browser.close();
}
console.log(messages.size === 0 ? "console: no errors" : `console: ${messages.size} distinct errors`);
for (const [text, name] of messages) console.log(`  ${text}\n    last in ${name}`);
if (failed.length > 0) {
  console.log(`${failed.length} not shot: ${failed.join(", ")}`);
  process.exitCode = 1;
}
