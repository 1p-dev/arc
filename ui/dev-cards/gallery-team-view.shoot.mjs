/**
 * Shoots the team view and the org chart where they are drawn, light and dark, at a desktop width and at 390 px on a
 * touch device: the Teams page (`gallery-teams.html`), a team tab beside the chat and the team in a reply
 * (`gallery-team-view.html`), and the org chart in a box, inline in a reply and on its full page
 * (`gallery-org-chart.html`). Teams of 1 (`solo`), 6 with two managers (`six`) and 50 (`fifty`). It also measures what a
 * screenshot cannot: that a team of fifty needs no scrolling on the page and in a tab, that a member added grows in and a
 * removed one leaves, that nothing scrolls sideways, and that every control has a name. Run vite from `ui/` on a free
 * port, then:
 *
 *   node dev-cards/gallery-team-view.shoot.mjs http://127.0.0.1:3439 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3439";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const SIZES = [
  ["desktop", 1440, 900, false],
  ["phone", 390, 844, true],
];
const THEMES = ["light", "dark"];
const TEAMS = ["solo", "six", "fifty"];
const failures = [];
const measured = {};

const desktop = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// A coarse pointer, as a phone has, so the pages' touch sizes apply.
const phone = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});

function check(ok, message) {
  if (!ok) failures.push(message);
}

/** A pastel disc with the agent's first letter, for the faces the gateway would draw: nothing answers the avatar URLs here. */
function avatarSvg(name) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="hsl(${hash} 55% 82%)"/><text x="32" y="42" font-family="Arial, sans-serif" font-size="30" text-anchor="middle" fill="hsl(${hash} 35% 30%)">${name.charAt(0).toUpperCase()}</text></svg>`;
}

/** The runner has no Inter and no network: an ordinary sans stack reads closer to the app than its monospace fallback. */
const SANS = 'body, button, input, textarea { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';

async function open(browser, [, width, height, touch], url) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: touch ? 2 : 1 });
  await context.route("**/__avatars__/**", (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "a");
    return route.fulfill({ status: 200, contentType: "image/svg+xml", body: avatarSvg(name) });
  });
  await context.addInitScript((css) => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.appendChild(style);
    });
  }, SANS);
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/${url}`, { waitUntil: "load", timeout: 120_000 });
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(500);
  return { context, tab, errors };
}

/** Whole-page evidence: sideways overflow, controls with no name, and the page errors. */
async function audit(tab, errors, label) {
  const result = await tab.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    unnamed: [...document.querySelectorAll("button, a[href], [role=button], [role=separator]")]
      .filter((el) => !(el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.textContent?.trim() || el.getAttribute("title")))
      .map((el) => el.outerHTML.slice(0, 120)),
  }));
  check(result.overflowX <= 0, `${label}: scrolls sideways by ${result.overflowX}px`);
  check(result.unnamed.length === 0, `${label}: controls with no name: ${result.unnamed.join(" | ")}`);
  check(errors.length === 0, `${label}: page errors: ${errors.join(" | ")}`);
}

/** Whether the team view's scroll area has anything to scroll. */
const scrolls = (tab) =>
  tab.evaluate(() => {
    const view = document.querySelector("[data-team-view]");
    const scroller = view?.parentElement;
    return scroller ? scroller.scrollHeight - scroller.clientHeight : null;
  });

// The dev server optimises its dependencies on the first request of each page and reloads once: warm each gallery up.
for (const url of ["gallery-teams.html?team=solo", "gallery-team-view.html?surface=tab&team=solo", "gallery-org-chart.html"]) {
  const { context } = await open(desktop, SIZES[0], url);
  await context.close();
}

for (const size of SIZES) {
  const [sizeName] = size;
  const browser = size[3] ? phone : desktop;
  for (const theme of THEMES) {
    // The Teams page.
    for (const team of TEAMS) {
      const label = `page ${team} ${sizeName} ${theme}`;
      const { context, tab, errors } = await open(browser, size, `gallery-teams.html?team=${team}&theme=${theme}`);
      await tab.waitForSelector("[data-team-view]", { timeout: 60_000 });
      await tab.screenshot({ path: path.join(out, `page-${team}-${sizeName}-${theme}.png`), fullPage: true });
      const over = await scrolls(tab);
      measured[label] = { scrollRange: over };
      check(over !== null && over <= 0, `${label}: the team view scrolls by ${over}px`);
      if (team === "fifty") {
        await tab.getByRole("button", { name: /^Worker \d+ members/ }).first().click();
        await tab.waitForTimeout(250);
        await tab.screenshot({ path: path.join(out, `page-${team}-group-open-${sizeName}-${theme}.png`), fullPage: true });
      }
      await audit(tab, errors, label);
      await context.close();
    }
    // A tab beside the chat, and the team in a reply.
    for (const team of TEAMS) {
      for (const surface of ["tab", "chat"]) {
        const label = `${surface} ${team} ${sizeName} ${theme}`;
        const { context, tab, errors } = await open(browser, size, `gallery-team-view.html?surface=${surface}&team=${team}&theme=${theme}&width=${size[3] ? 358 : 720}`);
        await tab.waitForSelector("[data-team-view]", { timeout: 60_000 });
        await tab.screenshot({ path: path.join(out, `${surface}-${team}-${sizeName}-${theme}.png`) });
        const over = await scrolls(tab);
        measured[label] = { scrollRange: over };
        if (surface === "tab") check(over !== null && over <= 0, `${label}: the team view scrolls by ${over}px`);
        await audit(tab, errors, label);
        await context.close();
      }
    }
    // The org chart: in its box, inline in a reply and on its full page.
    for (const view of ["box", "inline"]) {
      const label = `org-chart ${view} ${sizeName} ${theme}`;
      const { context, tab, errors } = await open(browser, size, `gallery-org-chart.html?view=${view}&theme=${theme}`);
      await tab.screenshot({ path: path.join(out, `org-chart-${view}-${sizeName}-${theme}.png`) });
      await audit(tab, errors, label);
      if (view === "box") {
        await tab.getByRole("button", { name: "Full page" }).click();
        await tab.getByRole("dialog", { name: "Platform", exact: true }).waitFor();
        await tab.waitForTimeout(600);
        await tab.screenshot({ path: path.join(out, `org-chart-full-page-${sizeName}-${theme}.png`) });
      }
      await context.close();
    }
  }
}

// A team grows while it is open: a member added enters, a removed one leaves (six, in a tab, light, desktop).
{
  const size = SIZES[0];
  const { context, tab, errors } = await open(desktop, size, "gallery-team-view.html?surface=tab&team=six&theme=light");
  await tab.waitForSelector("[data-team-view]", { timeout: 60_000 });
  const count = () => tab.locator("[data-team-view-member]").count();
  const before = await count();
  await tab.evaluate(() => window.__teamsGallery.addMember("six", "gil", "manager", "Head of finance"));
  await tab.waitForSelector('[data-team-view-member="gil"]');
  const entering = await tab.evaluate(() => document.querySelector('[data-team-view-member="gil"]')?.className ?? "");
  check(/animate-in/.test(entering), "growth: a member added does not grow in");
  await tab.screenshot({ path: path.join(out, "tab-six-growing-desktop-light.png") });
  await tab.waitForTimeout(500);
  await tab.screenshot({ path: path.join(out, "tab-six-grown-desktop-light.png") });
  check((await count()) === before + 1, "growth: the member added is not on screen once it has grown");
  await tab.evaluate(() => window.__teamsGallery.removeMember("six", "gil"));
  await tab.waitForTimeout(500);
  check((await count()) === before, "growth: the member removed is still on screen after its exit");
  check(errors.length === 0, `growth: page errors: ${errors.join(" | ")}`);
  await context.close();
}

// Reduced motion: nothing grows in.
{
  const context = await desktop.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await context.route("**/__avatars__/**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: avatarSvg("a") }));
  const tab = await context.newPage();
  await tab.goto(`${base}/dev-cards/gallery-team-view.html?surface=tab&team=six&theme=light`, { waitUntil: "load", timeout: 120_000 });
  await tab.waitForSelector("[data-team-view]", { timeout: 60_000 });
  await tab.evaluate(() => window.__teamsGallery.addMember("six", "hal", "manager", "Head of legal"));
  await tab.waitForSelector('[data-team-view-member="hal"]');
  const cls = await tab.evaluate(() => document.querySelector('[data-team-view-member="hal"]')?.className ?? "");
  check(!/animate-in/.test(cls), "reduced motion: a member added still grows in");
  await context.close();
}

writeFileSync(path.join(out, "measure.json"), JSON.stringify({ measured, failures }, null, 2));
await desktop.close();
await phone.close();
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`shots in ${out}; ${Object.keys(measured).length} measured; no failures`);
