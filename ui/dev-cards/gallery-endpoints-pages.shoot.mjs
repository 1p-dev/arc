/**
 * Shoots the LLM Endpoints and API keys gallery (gallery-endpoints-pages.tsx): each page (Endpoints, API keys, its MCP
 * tab) whole at a desktop width and at 390 px on a touch device, light and dark; Endpoints with a quickstart open;
 * each page's empty, error and loading states, Endpoints on an old runtime and with an endpoint off and one with no
 * models; then on a desktop a filter, a filter that matches nothing, the New API key, key created and harness key
 * dialogs, and a revoke, with what it wrote. It also checks what a screenshot cannot: every control has a name,
 * nothing scrolls sideways, no key shows in full outside the show-once dialog, and on a phone every button in the
 * page body is at least 44 px and every link 24 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-endpoints-pages.shoot.mjs http://127.0.0.1:3434 /path/to/out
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
const PAGES = ["endpoints", "keys", "keys-mcp", "mcp", "mcp-harnesses", "mcp-watch", "mcp-permissions", "mcp-signed"];
const STATES = {
  endpoints: ["edge", "empty", "error", "old", "loading"],
  keys: ["empty", "error", "loading"],
  "keys-mcp": ["empty"],
  mcp: ["empty"],
  "mcp-harnesses": [],
  "mcp-watch": [],
  "mcp-permissions": [],
  "mcp-signed": ["empty"],
};
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-endpoints-pages.html?${query}`, { waitUntil: "networkidle" });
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
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 6000) });
  await tab.waitForTimeout(200);
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, a key in full, and on a phone the targets' size. */
async function checks(tab, tag, phone) {
  const result = await tab.evaluate((isPhone) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.labels && el.labels.length > 0 ? "label" : "") ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();
    const controls = [...document.querySelectorAll('button, a[href], input, [role="button"], [role="switch"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.id || el.getAttribute("placeholder") : named(el)))
      .map((el) => el.outerHTML.slice(0, 120));
    // The page body's buttons take a 44 px press on a phone and its links 24 px (WCAG 2.5.8). The page's own body is
    // marked; the tab strip and the header's explain button are shared components, checked on their own pages. A
    // switch is pressed through its label as well, which the row gives its whole height; the harness choice is the
    // house's tabs, the same on every page.
    const body = document.querySelector("[data-endpoints-page], [data-api-keys-page], [data-mcp-page]") ?? document.querySelector("[data-assist-surface]");
    const floor = (el) => (el.tagName === "A" ? 23.5 : 43.5);
    const small = isPhone && body
      ? [...body.querySelectorAll('button:not([role="switch"]):not([role="tab"]), a[href]')]
          .filter(visible)
          .filter((el) => el.getBoundingClientRect().height < floor(el))
          .map((el) => `${el.getAttribute("aria-label") ?? el.textContent?.trim()} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    // No made-up secret may show outside the show-once dialog: a key row shows its prefix only.
    const leaked = document.body.innerText.includes("ek_gallery_example");
    return { unnamed, small, overflow, leaked };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
  if (result.leaked) failures.push(`${tag}: a key shows in full`);
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const page of PAGES) {
    for (const theme of ["light", "dark"]) {
      const { tab, errors } = await open(context, `page=${page}&state=full&theme=${theme}`);
      const tag = `${page}-full-${size}-${theme}`;
      if (page === "endpoints") {
        // The first endpoint's quickstart open, as an operator connecting an app sees it.
        const toggle = tab.getByRole("button", { name: /quickstart/i }).first();
        if ((await toggle.count()) > 0) {
          await toggle.click();
          await tab.waitForTimeout(300);
        }
      }
      await checks(tab, tag, touch);
      await shootWhole(tab, width, `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
    for (const state of STATES[page]) {
      const { tab, errors } = await open(context, `page=${page}&state=${state}`);
      const tag = `${page}-${state}-${size}`;
      await checks(tab, tag, touch);
      if (state === "edge") await shootWhole(tab, width, `${tag}.png`);
      else {
        await tab.screenshot({ path: path.join(out, `${tag}.png`) });
        console.log("wrote", `${tag}.png`);
      }
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  await context.close();
}

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

{
  // The header's filter: a match, then nothing.
  const { tab } = await open(context, "page=keys&state=full");
  const filter = tab.locator("[data-page-filter-input]").first();
  if ((await filter.count()) > 0) {
    await filter.fill("zap");
    await tab.waitForTimeout(300);
    await shootWhole(tab, 1280, "keys-filter-desktop.png");
    await filter.fill("nothing like this");
    await tab.waitForTimeout(300);
    await tab.setViewportSize({ width: 1280, height: 900 });
    await tab.screenshot({ path: path.join(out, "keys-nomatch-desktop.png") });
    console.log("wrote keys-nomatch-desktop.png");
  }
  await tab.close();
}

{
  // New API key: the form, then the show-once dialog with the key in full (the one place it may show).
  const { tab } = await open(context, "page=keys&state=full");
  await tab.getByRole("button", { name: /new api key/i }).first().click();
  await tab.getByRole("dialog").waitFor();
  await tab.getByPlaceholder(/my cli tool/i).fill("Reporting script");
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "keys-create-dialog-desktop.png") });
  console.log("wrote keys-create-dialog-desktop.png");
  await tab.getByRole("button", { name: /^create key$/i }).click();
  await tab.getByText(/copy it now/i).waitFor();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "keys-created-dialog-desktop.png") });
  console.log("wrote keys-created-dialog-desktop.png");
  const wrote = await writes(tab);
  if (!(wrote.length === 1 && wrote[0].method === "apikeys.create" && wrote[0].name === "Reporting script")) {
    failures.push(`create wrote ${JSON.stringify(wrote)}`);
  }
  await tab.close();
}

{
  // A revoke from a model key's row: the confirmation, then one apikeys.revoke for that key.
  const { tab } = await open(context, "page=keys&state=full");
  await tab.locator('[data-key-id="ak_partner"]').getByRole("button", { name: "Revoke Partner app" }).click();
  await tab.getByRole("alertdialog").waitFor();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "keys-revoke-dialog-desktop.png") });
  console.log("wrote keys-revoke-dialog-desktop.png");
  await tab.getByRole("button", { name: /^revoke key$/i }).click();
  await tab.waitForTimeout(600);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "revoke", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "apikeys.revoke" && wrote[0].id === "ak_partner")) {
    failures.push(`revoke wrote ${JSON.stringify(wrote)}`);
  }
  await shootWhole(tab, 1280, "keys-after-revoke-desktop.png");
  await tab.close();
}

{
  // The harness key dialog, as New harness key opens it.
  const { tab } = await open(context, "page=keys-mcp&state=full");
  await tab.getByRole("button", { name: /new harness key/i }).first().click();
  await tab.getByRole("dialog").waitFor();
  await tab.waitForTimeout(400);
  await tab.screenshot({ path: path.join(out, "keys-mcp-harness-dialog-desktop.png") });
  console.log("wrote keys-mcp-harness-dialog-desktop.png");
  await tab.close();
}

{
  // A new harness key made on Access: Access holds it, masked, and Set up a harness carries it to the next tab.
  const { tab } = await open(context, "page=mcp&state=empty");
  await tab.getByPlaceholder("Claude Code (laptop)").fill("Claude Code (laptop)");
  await tab.getByRole("button", { name: "Create key" }).click();
  await tab.getByText(/New key, filled into every setup prompt/).waitFor();
  await tab.waitForTimeout(300);
  await checks(tab, "mcp-key-held-desktop", false);
  await shootWhole(tab, 1280, "mcp-key-held-desktop.png");
  await tab.getByRole("button", { name: "Set up a harness" }).click();
  await tab.waitForTimeout(300);
  await checks(tab, "mcp-harnesses-key-held-desktop", false);
  await shootWhole(tab, 1280, "mcp-harnesses-key-held-desktop.png");
  await tab.close();
}

await context.close();

{
  // The same on a phone, dark.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const { tab } = await open(phone, "page=mcp&state=empty&theme=dark");
  await tab.getByPlaceholder("Claude Code (laptop)").fill("Claude Code (laptop)");
  await tab.getByRole("button", { name: "Create key" }).click();
  await tab.getByText(/New key, filled into every setup prompt/).waitFor();
  await tab.waitForTimeout(300);
  await checks(tab, "mcp-key-held-phone-dark", true);
  await shootWhole(tab, 390, "mcp-key-held-phone-dark.png");
  await tab.getByRole("button", { name: "Set up a harness" }).click();
  await tab.waitForTimeout(300);
  await checks(tab, "mcp-harnesses-key-held-phone-dark", true);
  await shootWhole(tab, 390, "mcp-harnesses-key-held-phone-dark.png");
  await tab.close();
  await phone.close();
}

await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
