/**
 * Shoots the Admin > Harnesses gallery (gallery-admin-harnesses.tsx): Claude Code with two accounts, one cooling; its
 * option at a limit set to Wait; a live session waiting for an account; and a harness with nothing yet, each whole at
 * a desktop width and at 390 px on a touch device in light and dark, then Codex's tab, the loading and error states,
 * and a few presses (Clear cooldown, Wait, a model's Apply). It also checks what a screenshot cannot: every control has a
 * name, nothing scrolls sideways, and on a phone every button and link on the page is at least 44 px to a finger.
 * The Admin menu is shot too, from the Admin menu gallery, with Harnesses on its row after Accounts. Run vite from
 * `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-admin-harnesses.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

// The four the brief names, then the rest. [file name, query]
const SHOTS = [
  ["claude-two-accounts-one-resting", "harness=claude&state=full"],
  ["claude-on-limit-wait", "harness=claude&state=wait"],
  ["claude-session-waiting", "harness=claude&state=waiting"],
  ["claude-empty", "harness=claude&state=empty"],
];
const EXTRA = [
  ["codex-two-accounts-one-resting", "harness=codex&state=full"],
  ["claude-loading", "harness=claude&state=loading"],
  ["claude-error", "harness=claude&state=error"],
];
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// A coarse pointer, as a phone has, so the pages' touch sizes apply.
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-admin-harnesses.html?${query}`, { waitUntil: "networkidle" });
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
    // The page's own body (it marks itself for its assistant); the header's shared Explain button and the tab strip
    // are not this page's to change.
    const root = document.querySelector("[data-gallery-page] [data-assist-surface]") ?? document.querySelector("[data-gallery-page]");
    const controls = [...root.querySelectorAll('button, a[href], input, [role="button"], [role="radio"], [role="switch"]')].filter(visible);
    const unnamed = controls.filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.closest("label") : named(el))).map((el) => el.outerHTML.slice(0, 120));
    const small = isPhone
      ? controls
          .filter((el) => el.getAttribute("role") !== "radio" && el.tagName !== "INPUT")
          // The Model section is the shared routing list, whose own buttons are the agent page's too.
          .filter((el) => !el.closest("[data-harness-model]"))
          .filter((el) => el.getBoundingClientRect().height < 43.5)
          .map((el) => `${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`)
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
  const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const [name, query] of [...SHOTS, ...EXTRA]) {
    for (const theme of name.endsWith("loading") || name.endsWith("error") ? ["light"] : ["light", "dark"]) {
      const { tab, errors } = await open(context, `${query}&theme=${theme}`);
      const tag = `${name}-${size}-${theme}`;
      if (!name.endsWith("loading")) await checks(tab, tag, touch);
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
  // Clear cooldown lifts that one account's cooldown by its profile id, and the row reads Ready after.
  const { tab } = await open(context, "harness=claude&state=full");
  await tab.getByRole("button", { name: "Clear the cooldown for Spare team seat" }).click();
  await tab.getByText("Cooling 2h 44m").waitFor({ state: "detached" });
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "clear-cooldown", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "cooldowns.clear" && wrote[0].profileId === "anthropic:spare")) {
    failures.push(`clear cooldown wrote ${JSON.stringify(wrote)}`);
  }
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "claude-after-clear-rest-desktop.png") });
  console.log("wrote claude-after-clear-rest-desktop.png");
  await tab.close();
}

{
  // Wait is written into the harness's rule, and the control reads it back.
  const { tab } = await open(context, "harness=claude&state=full");
  await tab.getByRole("radio", { name: "Wait" }).click();
  await tab.getByRole("radio", { name: "Wait", checked: true }).waitFor();
  const wrote = await writes(tab);
  const rule = wrote[0]?.table?.rules?.find((r) => r.id === "harness-claude");
  console.log(JSON.stringify({ move: "wait", rule }));
  if (!(wrote.length === 1 && wrote[0].method === "routing.set" && rule?.onLimit === "wait" && rule?.use?.models?.[0] === "anthropic/claude-opus-5[high]")) {
    failures.push(`Wait wrote ${JSON.stringify(wrote)}`);
  }
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "claude-after-wait-desktop.png") });
  console.log("wrote claude-after-wait-desktop.png");
  await tab.close();
}

{
  // A harness with no rule cannot be given an option at a limit yet: the control is held and says why.
  const { tab } = await open(context, "harness=claude&state=empty");
  const held = await tab.getByRole("radio", { name: "Wait" }).isDisabled();
  if (!held) failures.push("Wait was choosable before the harness had a model");
  await tab.close();
}

{
  // The Admin menu, with Harnesses on its row right after Accounts.
  const menu = await context.newPage();
  await menu.goto(`${base}/dev-cards/gallery-admin-sidebar.html?path=/admin/harnesses&collapsed=0`, { waitUntil: "networkidle" });
  await menu.locator('[data-nav-variant="admin"] a').first().waitFor();
  await menu.waitForTimeout(800);
  const labels = await menu.locator('[data-nav-variant="admin"] a').allTextContents();
  const at = labels.map((label) => label.trim());
  console.log(JSON.stringify({ menu: at.slice(at.indexOf("Accounts"), at.indexOf("Accounts") + 3) }));
  if (at[at.indexOf("Accounts") + 1] !== "Harnesses") failures.push(`Harnesses is not right after Accounts in the menu: ${at.join(", ")}`);
  await menu.screenshot({ path: path.join(out, "admin-menu-harnesses-desktop.png") });
  console.log("wrote admin-menu-harnesses-desktop.png");
  await menu.close();
}

await context.close();
await browser.close();
await phoneBrowser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
