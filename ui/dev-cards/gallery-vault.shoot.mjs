/**
 * Shoots the Vault pages' gallery (gallery-vault.tsx): Items, Requests and Activity, and one item's Overview,
 * Requests and Activity, at a desktop width and at 390 px on a touch device, light and dark; the empty, locked,
 * failed, unreachable and loading states; and the moves that open something: a filter, a row's menu, Add secure item,
 * Delete, and the two reviews. It also checks what a screenshot cannot: every control has a name, nothing scrolls
 * sideways, and on a phone every button on the page is at least 44 px and every link or chip 24 px. Run vite from
 * `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-vault.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails;
 * `SHOOT_NO_FAIL=1` reports without failing (for the shots of the page before a change).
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
const PAGES = ["items", "requests", "activity", "item", "item-requests", "item-activity"];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  // "load", not "networkidle": the item page's avatars and the requests' polling keep the network busy.
  await tab.goto(`${base}/dev-cards/gallery-vault.html?${query}`, { waitUntil: "load" });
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

async function shoot(tab, file) {
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone the press sizes on the page. */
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
    const controls = [...document.querySelectorAll('button, a[href], input, [role="button"], [role="radio"], [role="switch"], [role="checkbox"], [role="combobox"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.id || el.closest("label") : named(el) || el.closest("label")))
      .map((el) => el.outerHTML.slice(0, 120));
    // Buttons take a 44 px press on a phone; links in a line of text and a row's search chips take 24 px
    // (WCAG 2.5.8). A switch or checkbox counts its whole label. The house tab strip is checked on its own pages.
    const page = document.querySelector("[data-vault-page]") ?? document.querySelector('[data-assist-surface^="Vault"]');
    const reach = (el) => {
      const label = el.closest("label");
      return Math.max(el.getBoundingClientRect().height, label ? label.getBoundingClientRect().height : 0);
    };
    const floor = (el) => (el.tagName === "A" || el.hasAttribute("data-vault-chip") ? 23.5 : 43.5);
    const small = isPhone && page
      ? [...page.querySelectorAll('button:not([role="radio"]), a[href], [role="switch"], [role="checkbox"]')]
          .filter(visible)
          .filter((el) => reach(el) < floor(el))
          .map((el) => `${el.getAttribute("aria-label") ?? el.textContent?.trim()} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(reach(el))}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    return { unnamed, small, overflow };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under size ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
}

/** One move; a failure is recorded and the next move still runs. */
async function attempt(name, fn) {
  try {
    await fn();
  } catch (error) {
    failures.push(`${name}: ${String(error).split("\n")[0]}`);
  }
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const page of PAGES) {
    for (const theme of ["light", "dark"]) {
      const tag = `${page}-${size}-${theme}`;
      await attempt(tag, async () => {
        const { tab, errors } = await open(context, `page=${page}&theme=${theme}`);
        await checks(tab, tag, touch);
        await shootWhole(tab, width, `${tag}.png`);
        // The fake agents' avatars are not served here; a failed image is not a page error.
        const real = errors.filter((text) => !/Failed to load resource/.test(text));
        if (real.length > 0) failures.push(`${tag}: ${real.join(" | ")}`);
        await tab.close();
      });
    }
  }
  const states = [
    ["items", "empty"],
    ["items", "locked"],
    ["items", "error"],
    ["items", "down"],
    ["items", "loading"],
    ["requests", "empty"],
    ["activity", "empty"],
    ["item", "error"],
    ["item", "loading"],
  ];
  for (const [page, state] of states) {
    for (const theme of size === "desktop" ? ["light", "dark"] : ["light"]) {
      const tag = `${page}-${state}-${size}-${theme}`;
      await attempt(tag, async () => {
        const { tab, errors } = await open(context, `page=${page}&state=${state}&theme=${theme}`);
        await checks(tab, tag, touch);
        await shoot(tab, `${tag}.png`);
        // A vault that will not answer is an error the page reports, not a page error.
        const real = errors.filter((text) => !/Failed to load resource|50[03]|404/.test(text));
        if (real.length > 0) failures.push(`${tag}: ${real.join(" | ")}`);
        await tab.close();
      });
    }
  }
  await context.close();
}

/**
 * The records' rows (Sharing changes, the Audit log, an item's Current access) collapsed and opened on Details, on the
 * Fold keys Frank's rows showed (2026-11-15): names, not ids, in the row, and every id with Copy behind Details.
 */
async function records(size, width, height, touch) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  const views = [
    ["activity", "page=activity", 3],
    ["item-fold", "page=item&item=fold", 1],
    ["item-fold-activity", "page=item-activity&item=fold", 1],
  ];
  for (const theme of ["light", "dark"]) {
    for (const [name, query, opens] of views) {
      const tag = `records-${name}-${size}-${theme}`;
      await attempt(tag, async () => {
        const { tab, errors } = await open(context, `${query}&theme=${theme}`);
        await shootWhole(tab, width, `${tag}.png`);
        const toggles = tab.getByRole("button", { name: "Details", exact: true });
        const count = await toggles.count();
        if (count === 0) throw new Error("no Details toggle");
        for (let n = 0; n < Math.min(opens, count); n += 1) await toggles.nth(n).click();
        if (name === "activity") {
          // And the Audit log's first row.
          await tab.getByRole("region", { name: "Audit log" }).getByRole("button", { name: "Details", exact: true }).first().click();
        }
        await tab.waitForTimeout(500);
        const expanded = await tab.evaluate(() => document.querySelectorAll('[aria-label="Details"][aria-expanded="true"]').length);
        if (expanded === 0) throw new Error("Details did not open");
        await checks(tab, `${tag}-expanded`, touch);
        await shootWhole(tab, width, `${tag}-expanded.png`);
        const real = errors.filter((text) => !/Failed to load resource/.test(text));
        if (real.length > 0) failures.push(`${tag}: ${real.join(" | ")}`);
        await tab.close();
      });
    }
  }
  if (!touch) {
    await attempt(`records-time-tooltip-${size}`, async () => {
      // The exact time behind a relative one.
      const { tab } = await open(context, "page=activity");
      await tab.locator("[data-vault-record] time").first().hover();
      await tab.getByRole("tooltip").waitFor();
      await tab.waitForTimeout(200);
      await shoot(tab, `records-time-tooltip-${size}.png`);
      await tab.close();
    });
  }
  await context.close();
}

async function moves(size, width, height, touch) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  await attempt(`filter-${size}`, async () => {
    // A filter: the page narrows to what matches, then to nothing.
    const { tab } = await open(context, "page=items");
    const filter = tab.locator('[data-page-filter-input], input[aria-label="Search vault items"]').first();
    await filter.fill("openai");
    await tab.waitForTimeout(700);
    await shoot(tab, `filter-${size}.png`);
    await filter.fill("nothing like this");
    await tab.waitForTimeout(700);
    await shoot(tab, `no-match-${size}.png`);
    await tab.close();
  });
  await attempt(`row-menu-${size}`, async () => {
    // A row's menu, then Delete with what still uses the item.
    const { tab } = await open(context, "page=items");
    await tab.getByRole("button", { name: "Actions for OpenAI production key" }).click();
    await tab.waitForTimeout(300);
    await shoot(tab, `row-menu-${size}.png`);
    await tab.getByRole("menuitem", { name: "Delete" }).click();
    await tab.getByRole("alertdialog").waitFor();
    await tab.waitForTimeout(500);
    await shoot(tab, `delete-dialog-${size}.png`);
    await tab.close();
  });
  await attempt(`add-dialog-${size}`, async () => {
    // Add secure item: the dialog, with the value masked.
    const { tab } = await open(context, "page=items");
    await tab.getByRole("button", { name: "Add secure item" }).first().click();
    await tab.getByRole("dialog").waitFor();
    await tab.waitForTimeout(300);
    await shoot(tab, `add-dialog-${size}.png`);
    await tab.close();
  });
  await attempt(`reviews-${size}`, async () => {
    // An item request's review, then a capability's.
    const { tab } = await open(context, "page=requests");
    await tab.getByRole("button", { name: "Review approval" }).first().click();
    await tab.getByRole("alertdialog").waitFor();
    await tab.waitForTimeout(400);
    await shoot(tab, `review-request-${size}.png`);
    await tab.keyboard.press("Escape");
    await tab.waitForTimeout(300);
    await tab.getByRole("region", { name: "Capabilities" }).getByRole("button", { name: "Review approval" }).click();
    await tab.getByRole("alertdialog").waitFor();
    await tab.waitForTimeout(400);
    await shoot(tab, `review-capability-${size}.png`);
    await tab.close();
  });
  await attempt(`settled-${size}`, async () => {
    // A link to a request that is no longer pending.
    const { tab } = await open(context, "page=requests&request=req-gone");
    await tab.waitForTimeout(300);
    await shoot(tab, `settled-request-${size}.png`);
    await tab.close();
  });
  await context.close();
}

await records("desktop", 1280, 900, false);
await records("phone", 390, 844, true);
await moves("desktop", 1280, 900, false);
await moves("phone", 390, 844, true);

await attempt("disable", async () => {
  // Disable from a row's menu writes one disable and nothing else.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const { tab } = await open(context, "page=items");
  await tab.getByRole("button", { name: "Actions for Deploy SSH key" }).click();
  await tab.getByRole("menuitem", { name: "Disable" }).click();
  await tab.waitForTimeout(600);
  const wrote = await tab.evaluate(() => window.__writes.map((w) => w.action));
  console.log(JSON.stringify({ move: "disable", wrote }));
  if (!(wrote.length === 1 && wrote[0] === "disable")) failures.push(`disable wrote ${JSON.stringify(wrote)}`);
  await tab.close();
  await context.close();
});

await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 && process.env.SHOOT_NO_FAIL !== "1" ? 1 : 0);
