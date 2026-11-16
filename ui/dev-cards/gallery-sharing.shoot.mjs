/**
 * Shoots the Sharing page's gallery (gallery-sharing.tsx): each of the five tabs at a desktop width and at 390 px on a
 * touch device, light and dark; the empty, error and loading states; the public link form opened ("Open to anyone"),
 * a public link's limits, a connection being renamed and an outgoing request's code shown; and one End, with what it
 * wrote. It also checks what a screenshot cannot: every control has a name, nothing scrolls sideways, and on a phone
 * every button on the page is at least 44 px and every link 24 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-sharing.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

const TABS = ["shared-by-you", "requests", "shared-with-you", "pairing", "people"];
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

/** Faces: the gateway serves them on an instance; here each is a pastel disc, so a row is drawn as it would be. */
const PASTELS = ["#f4c7b8", "#c9e4c5", "#c7d7f4", "#f1e2a9", "#e0c8f0", "#bfe3e6"];
async function serveFaces(context) {
  await context.route(/\/__avatars__\//, (route) => {
    const url = route.request().url();
    let hash = 0;
    for (const ch of url) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const fill = PASTELS[hash % PASTELS.length];
    const body = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="${fill}"/><circle cx="20" cy="16" r="7" fill="#fff" opacity=".85"/><ellipse cx="20" cy="34" rx="12" ry="9" fill="#fff" opacity=".85"/></svg>`;
    return route.fulfill({ status: 200, contentType: "image/svg+xml", body });
  });
}

async function open(context, query) {
  if (!context.__faces) {
    context.__faces = true;
    await serveFaces(context);
  }
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on(
    "console",
    (message) =>
      message.type() === "error" && !message.text().startsWith("Failed to load resource") && errors.push(message.text()),
  );
  await tab.goto(`${base}/dev-cards/gallery-sharing.html?${query}`, { waitUntil: "load", timeout: 120_000 });
  await tab.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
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
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 9000) });
  await tab.waitForTimeout(250);
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone 44 px buttons and 24 px links. */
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
    const controls = [...document.querySelectorAll('button, a[href], input, select, [role="button"], [role="radio"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(["INPUT", "SELECT"].includes(el.tagName) ? el.getAttribute("aria-label") || el.id : named(el)))
      .map((el) => el.outerHTML.slice(0, 120));
    // Buttons take a 44 px press on a phone; links in a row's text take 24 px (WCAG 2.5.8); the house segmented
    // control is its 34 px track on every page, and the tab strip is the shell's.
    // A contact's copyable handle is a chip inside a line of text, so it takes the 24 px of a link.
    const floor = (el) =>
      (el.tagName === "A" && !el.className.includes("h-11")) || el.hasAttribute("data-contact-handle") ? 23.5 : 43.5;
    const page = document.querySelector('[data-assist-surface^="Admin › Sharing"]');
    const small = isPhone && page
      ? [...page.querySelectorAll('button:not([role="radio"]), a[href], input, select')]
          .filter(visible)
          .filter((el) => el.getBoundingClientRect().height < floor(el))
          .map((el) => `${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40) ?? el.tagName} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`)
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
  for (const state of ["empty", "error", "loading"]) {
    for (const tabName of state === "empty" ? TABS : ["shared-by-you"]) {
      const theme = state === "error" && size === "phone" ? "dark" : "light";
      const { tab, errors } = await open(context, `tab=${tabName}&state=${state}&theme=${theme}`);
      const tag = `${state}-${tabName}-${size}-${theme}`;
      await checks(tab, tag, touch);
      await tab.screenshot({ path: path.join(out, `${tag}.png`) });
      console.log("wrote", `${tag}.png`);
      if (errors.length > 0 && state !== "error") failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  await context.close();
}

const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  {
    // A sandboxed agent opened to anyone: the three limits and the sentence that says what it means.
    const { tab } = await open(context, "tab=shared-by-you");
    const button = tab.getByRole("button", { name: "Open to anyone" }).first();
    if ((await button.count()) > 0) {
      await button.click();
      await tab.waitForTimeout(300);
      await shootWhole(tab, width, `open-to-anyone-${size}.png`);
    } else failures.push(`open-to-anyone-${size}: no Open to anyone button`);
    await tab.close();
  }
  {
    // A public link's limits, opened from its row.
    const { tab } = await open(context, "tab=shared-by-you");
    const button = tab.getByRole("button", { name: "Change limits" }).first();
    if ((await button.count()) > 0) {
      await button.click();
      await tab.waitForTimeout(300);
      await shootWhole(tab, width, `change-limits-${size}.png`);
    } else failures.push(`change-limits-${size}: no Change limits button`);
    await tab.close();
  }
  {
    // A connection renamed in place, and an outgoing request's code shown.
    const { tab } = await open(context, "tab=pairing");
    const rename = tab.getByRole("button", { name: "Rename" }).first();
    if ((await rename.count()) > 0) await rename.click();
    const show = tab.getByRole("button", { name: "Show the code" }).first();
    if ((await show.count()) > 0) await show.click();
    await tab.waitForTimeout(500);
    await shootWhole(tab, width, `pairing-open-${size}.png`);
    await tab.close();
  }
  await context.close();
}

{
  // Withdrawing the chat invite: the question, then one shares.end for that share.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const { tab } = await open(context, "tab=shared-by-you");
  const row = tab.locator('[data-share-row="share_invite"]');
  await row.getByRole("button", { name: /^End$/ }).click();
  await tab.getByRole("alertdialog").waitFor();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "end-dialog-desktop.png") });
  console.log("wrote end-dialog-desktop.png");
  await tab.getByRole("alertdialog").getByRole("button", { name: "Withdraw" }).click();
  await tab.waitForTimeout(600);
  const wrote = (await writes(tab)).filter((w) => w.method.startsWith("shares."));
  console.log(JSON.stringify({ move: "end", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "shares.end" && wrote[0].shareId === "share_invite")) {
    failures.push(`end wrote ${JSON.stringify(wrote)}`);
  }
  await tab.close();
  await context.close();
}

await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
