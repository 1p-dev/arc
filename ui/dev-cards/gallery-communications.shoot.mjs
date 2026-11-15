/**
 * Shoots the Webhooks and Phone lines galleries (gallery-webhooks-page.tsx, gallery-phone-lines-page.tsx), the two
 * Communications pages drawn as one family: each page whole at a desktop width and at 390 px on a touch device, light
 * and dark; every state (empty, error, missing methods, loading, and Webhooks switched off); then what a person does:
 * a filter and a filter that matches nothing, turning a webhook off and revoking one, a line's Test, Edit and Remove,
 * and hanging up a live call, with what each wrote. It also checks what a screenshot cannot: every control has a
 * name, nothing scrolls sideways, and on a phone every button on the page's sections is at least 44 px and every
 * link in a line of text 24 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-communications.shoot.mjs http://127.0.0.1:3434 /path/to/out [before]
 *
 * `before` shoots the pages and states only and reports the checks without failing, for the page as it was. Meant
 * for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
const before = process.argv[4] === "before";
mkdirSync(out, { recursive: true });

const PAGES = {
  webhooks: { file: "gallery-webhooks-page.html", states: ["empty", "error", "missing", "off", "loading"] },
  "phone-lines": { file: "gallery-phone-lines-page.html", states: ["empty", "nocalls", "error", "missing", "loading"] },
};
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const fail = (message) => (before ? console.log(`note: ${message}`) : failures.push(message));
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, page, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/${PAGES[page].file}?${query}`, { waitUntil: "networkidle" });
  await tab.waitForSelector("body[data-gallery-ready]");
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(400);
  return { tab, errors };
}

async function shoot(tab, file) {
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** The whole page: the scroll container's height becomes the viewport's, so nothing below the fold is cut. */
async function shootWhole(tab, width, file) {
  const height = await tab.evaluate(() => {
    const scroller = document.querySelector(".page-backdrop");
    return Math.max(scroller?.scrollHeight ?? 0, document.body.scrollHeight);
  });
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 6000) });
  await tab.waitForTimeout(200);
  await shoot(tab, file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone 44 px targets on the page's sections. */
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
    const controls = [...document.querySelectorAll('button, a[href], input, [role="button"], [role="radio"], [role="switch"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.id : named(el)))
      .map((el) => el.outerHTML.slice(0, 120));
    // Buttons, and links drawn as buttons, take a 44 px press on a phone; a link in a line of text takes 24 px
    // (WCAG 2.5.8); a switch is pressed through its label's row. The segmented control is the house's 34 px track.
    const scope = document.querySelector("[data-communications-page]") ?? document.querySelector(".page-backdrop");
    const target = (el) => (el.getAttribute("role") === "switch" ? el.closest("label") ?? el : el);
    const floor = (el) => (el.tagName === "A" && !el.className.includes("justify-center") ? 23.5 : 43.5);
    const small = isPhone && scope
      ? [...scope.querySelectorAll('button:not([role="radio"]), a[href]')]
          .filter(visible)
          .filter((el) => target(el).getBoundingClientRect().height < floor(el))
          .map((el) => `${el.getAttribute("aria-label") ?? el.textContent?.trim()} ${Math.round(target(el).getBoundingClientRect().width)}x${Math.round(target(el).getBoundingClientRect().height)}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    return { unnamed, small, overflow };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) fail(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) fail(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) fail(`${tag}: scrolls sideways by ${result.overflow}px`);
}

for (const page of Object.keys(PAGES)) {
  for (const [size, width, height, touch] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
    for (const theme of ["light", "dark"]) {
      const { tab, errors } = await open(context, page, `state=full&theme=${theme}`);
      const tag = `${page}-full-${size}-${theme}`;
      await checks(tab, tag, touch);
      await shootWhole(tab, width, `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
    for (const state of PAGES[page].states) {
      for (const theme of size === "desktop" ? ["light", "dark"] : ["light"]) {
        const { tab, errors } = await open(context, page, `state=${state}&theme=${theme}`);
        const tag = `${page}-${state}-${size}${theme === "dark" ? "-dark" : ""}`;
        await checks(tab, tag, touch);
        await shoot(tab, `${tag}.png`);
        if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
        await tab.close();
      }
    }
    await context.close();
  }
}

if (!before) {
  const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));
  const expectWrites = async (tab, move, check) => {
    await tab.waitForTimeout(500);
    const wrote = await writes(tab);
    console.log(JSON.stringify({ move, wrote }));
    if (!check(wrote)) failures.push(`${move} wrote ${JSON.stringify(wrote)}`);
  };
  for (const [size, width, height, touch] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });

    {
      // Webhooks: a filter, then one that matches nothing.
      const { tab } = await open(context, "webhooks", "state=full");
      const filter = tab.locator("[data-page-filter-input]").first();
      await filter.fill("github");
      await tab.waitForTimeout(300);
      await shoot(tab, `webhooks-filter-${size}.png`);
      await filter.fill("nothing-like-this");
      await tab.waitForTimeout(300);
      await shoot(tab, `webhooks-nomatch-${size}.png`);
      await tab.close();
    }

    {
      // Webhooks: turn one off from its switch, then revoke one after the confirmation.
      const { tab } = await open(context, "webhooks", "state=full");
      await tab.getByRole("switch", { name: /github-push/ }).click();
      await expectWrites(tab, `webhooks-switch-${size}`, (w) => w.length === 1 && w[0].method === "webhook.setEnabled" && w[0].id === "whk_8d2f61c0" && w[0].enabled === false);
      await tab.getByRole("button", { name: "Revoke github-push" }).click();
      await tab.getByRole("alertdialog").waitFor();
      await tab.waitForTimeout(300);
      await shoot(tab, `webhooks-revoke-dialog-${size}.png`);
      await tab.getByRole("alertdialog").getByRole("button", { name: "Revoke webhook" }).click();
      await expectWrites(tab, `webhooks-revoke-${size}`, (w) => w.length === 2 && w[1].method === "webhook.endpoint.revoke" && w[1].id === "whk_8d2f61c0");
      await shoot(tab, `webhooks-after-revoke-${size}.png`);
      await tab.close();
    }

    {
      // Phone lines: a line's Test, its results, then Edit's dialog.
      const { tab } = await open(context, "phone-lines", "state=full");
      await tab.getByRole("button", { name: "Test Front desk" }).click();
      await tab.getByRole("list", { name: "Test results for Front desk" }).waitFor();
      await tab.waitForTimeout(300);
      await expectWrites(tab, `phone-test-${size}`, (w) => w.length === 1 && w[0].method === "phoneLine.test");
      await shootWhole(tab, width, `phone-lines-test-${size}.png`);
      await tab.setViewportSize({ width, height });
      await tab.getByRole("button", { name: "Edit Front desk" }).click();
      await tab.getByRole("dialog").waitFor();
      await tab.waitForTimeout(300);
      await shoot(tab, `phone-lines-edit-${size}.png`);
      await tab.close();
    }

    {
      // Phone lines: Remove asks first, then removes; Hang up on the live call.
      const { tab } = await open(context, "phone-lines", "state=full");
      await tab.getByRole("button", { name: "Remove Front desk" }).click();
      await tab.getByRole("alertdialog").waitFor();
      await tab.waitForTimeout(300);
      await shoot(tab, `phone-lines-remove-dialog-${size}.png`);
      await tab.getByRole("alertdialog").getByRole("button", { name: "Remove line" }).click();
      await expectWrites(tab, `phone-remove-${size}`, (w) => w.length === 1 && w[0].method === "phoneLine.remove" && w[0].confirm === true);
      await tab.getByRole("button", { name: /^Hang up/ }).first().click();
      await expectWrites(tab, `phone-hangup-${size}`, (w) => w.length === 2 && w[1].method === "phoneLine.end");
      await tab.close();
    }

    await context.close();
  }
}

await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
