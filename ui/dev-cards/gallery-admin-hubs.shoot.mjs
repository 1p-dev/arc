/**
 * Shots of the Admin hubs gallery (gallery-admin-hubs.tsx), light and dark, each named `<layout>-<theme>-<state>.png`:
 *
 * - desktop, 1280 wide, the whole page (the window made as tall as it), beside the menu's rail unless named:
 *   - `overview`: the Overview with something waiting (two requests, a device, a signed-out account, healthy machine);
 *   - `hub-<section>`: each section's hub page, `hub-developer` with Advanced off (its empty state) and
 *     `hub-developer-advanced` with it on;
 *   - `rail-hover`: the pointer resting on the rail's Security icon on the Communications hub, its quick menu open;
 *   - `rail-keyboard`: the down arrow on the rail's AI Providers icon, the quick menu open with the keyboard in it;
 *   - `full-menu`: the full menu on the Communications hub, its heading the current row;
 *   - `overview-quiet`, `overview-error`, `overview-loading`, `overview-offline`: nothing waiting, every read failing,
 *     no read answering, and the runtime not connected;
 *   - `overview-search`: "account" typed in the Admin search and the down arrow pressed once, the second result current;
 *   - `hub-search`: "machine" typed on the Communications hub, results from other sections, the first current;
 *   - `hub-search-none`: a word nothing matches, on the Security hub;
 * - phone, 390 wide with touch, the whole page: `overview`, every `hub-<section>`, `overview-error`, `overview-search`
 *   and `hub-search`.
 *
 * `SHOT_ONLY=<regex>` shoots only the shots whose `<layout>-<state>` it matches (`SHOT_ONLY=search`).
 *
 * Each shot also reads into `result.json`: sideways overflow, the smallest press target inside the page body, the
 * tiles and their hints, and which rail icon is marked current. Console errors and uncaught exceptions are listed at
 * the end.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3436 --strictPort --host 127.0.0.1`), then:
 *
 *   node dev-cards/gallery-admin-hubs.shoot.mjs http://127.0.0.1:3436 <out-dir>
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const ARGS = ["--password-store=basic", "--use-mock-keychain"];
const THEMES = ["light", "dark"];
const HUBS = ["installation", "ai-providers", "communications", "security", "memory", "developer"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** [layout, state, query, typed into the Admin search] */
const ALL_SHOTS = [
  ["desktop", "overview", "path=/admin"],
  ...HUBS.map((hub) => ["desktop", `hub-${hub}`, `path=/admin/${hub}`]),
  ["desktop", "hub-developer-advanced", "path=/admin/developer&advanced=1"],
  ["desktop", "rail-hover", "path=/admin/communications"],
  ["desktop", "rail-keyboard", "path=/admin/communications"],
  ["desktop", "full-menu", "path=/admin/communications&collapsed=0"],
  ["desktop", "overview-quiet", "path=/admin&state=quiet"],
  ["desktop", "overview-error", "path=/admin&state=error"],
  ["desktop", "overview-loading", "path=/admin&state=loading"],
  ["desktop", "overview-offline", "path=/admin&state=offline"],
  ["phone", "overview", "path=/admin"],
  ...HUBS.map((hub) => ["phone", `hub-${hub}`, `path=/admin/${hub}`]),
  ["phone", "overview-error", "path=/admin&state=error"],
  ["desktop", "overview-search", "path=/admin", "account"],
  ["desktop", "hub-search", "path=/admin/communications", "machine"],
  ["desktop", "hub-search-none", "path=/admin/security", "zzqxv"],
  ["phone", "overview-search", "path=/admin", "account"],
  ["phone", "hub-search", "path=/admin/communications", "machine"],
];
const ONLY = process.env.SHOT_ONLY ? new RegExp(process.env.SHOT_ONLY) : null;
const SHOTS = ALL_SHOTS.filter(([layout, state]) => !ONLY || ONLY.test(`${layout}-${state}`));
const VIEWPORT = { desktop: [1280, 900], phone: [390, 844] };
/** States whose point is the menu, shot at the viewport rather than the whole page. */
const VIEWPORT_ONLY = new Set(["rail-hover", "rail-keyboard", "full-menu"]);

/** Runs in the page: what it shows. */
function read() {
  const body = document.querySelector("[data-admin-overview], [data-admin-hub]");
  const targets = [...(body?.querySelectorAll("a, button") ?? [])].filter((el) => el.getClientRects().length > 0);
  // A link that reaches past its words through an absolute ::after (the Overview's panel heads, the hub's "Admin")
  // is measured by that area: the nearest positioned box, grown by the pseudo-element's insets.
  const pressArea = (el) => {
    const after = getComputedStyle(el, "::after");
    if (after.position !== "absolute" || after.content === "none") return el.getBoundingClientRect();
    let box = el;
    while (box && getComputedStyle(box).position === "static") box = box.parentElement;
    const r = (box ?? el).getBoundingClientRect();
    const px = (value) => Number.parseFloat(value) || 0;
    return { width: r.width - px(after.left) - px(after.right), height: r.height - px(after.top) - px(after.bottom) };
  };
  const sizes = targets.map((el) => {
    const r = pressArea(el);
    return { name: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40), width: Math.round(r.width), height: Math.round(r.height) };
  });
  const header = document.querySelector("[data-admin-hub-eyebrow]");
  if (header) {
    const r = pressArea(header);
    sizes.push({ name: "eyebrow: Admin", width: Math.round(r.width), height: Math.round(r.height) });
  }
  const smallest = sizes.reduce((min, s) => (min === null || s.height < min.height ? s : min), null);
  return {
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    smallestTarget: smallest,
    tiles: [...document.querySelectorAll("[data-admin-hub-tile]")].map((tile) => ({
      key: tile.getAttribute("data-admin-hub-tile"),
      height: Math.round(tile.getBoundingClientRect().height),
      hint: tile.querySelector("[data-tile-hint]")?.textContent ?? null,
    })),
    strip: document.querySelector("[data-admin-overview-strip]")?.textContent ?? null,
    railCurrent: document.querySelector('[data-admin-rail-section][data-current="true"]')?.getAttribute("aria-label") ?? null,
    menu: [...document.querySelectorAll('[role="menuitem"]')].map((item) => `${(item.textContent ?? "").trim()}${item.getAttribute("aria-current") ? " (current)" : ""}`),
    focus: document.activeElement?.getAttribute("aria-label") || (document.activeElement?.textContent ?? "").trim().slice(0, 30),
    menuCurrent: [...document.querySelectorAll('[data-nav-variant="admin"] [aria-current="page"]')].map((el) => (el.textContent ?? "").trim() || el.getAttribute("aria-label")),
    search: {
      results: [...document.querySelectorAll("[data-admin-search-result]")].map((el) => el.getAttribute("data-admin-search-result")),
      current: document.querySelector('[data-admin-search-result][aria-selected="true"]')?.getAttribute("data-admin-search-result") ?? null,
      none: document.querySelector("[data-admin-search-none]")?.textContent ?? null,
    },
  };
}

async function shoot(base, out) {
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, args: ARGS });
  const messages = new Map();
  const results = {};
  try {
    for (const theme of THEMES) {
      for (const [layout, state, query, typed] of SHOTS) {
        const name = `${layout}-${theme}-${state}`;
        const [width, height] = VIEWPORT[layout];
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: layout === "phone" });
        const page = await context.newPage();
        const note = (text) => messages.set(text, [...(messages.get(text) ?? []), name]);
        page.on("console", (message) => {
          if (message.type() === "error") note(`error: ${message.text()}`);
        });
        page.on("pageerror", (error) => note(`uncaught: ${error.message}`));
        await page.goto(`${base}/dev-cards/gallery-admin-hubs.html?theme=${theme}&${query}`);
        await page.locator("[data-admin-overview], [data-admin-hub]").first().waitFor();
        await page.evaluate(() => document.fonts.ready);
        await sleep(900);
        await page.mouse.move(width - 1, height - 1);
        const menu = page.locator('[data-nav-variant="admin"]');
        if (typed) {
          await page.locator("[data-admin-search] input").fill(typed);
          if (state === "overview-search") await page.keyboard.press("ArrowDown");
          await sleep(300);
        }
        if (state === "rail-hover") {
          await menu.getByRole("link", { name: "Security" }).hover();
          await sleep(600);
          await page.getByRole("menu").waitFor();
        } else if (state === "rail-keyboard") {
          const providers = menu.getByRole("link", { name: "AI Providers" });
          await providers.focus();
          await page.keyboard.press("ArrowDown");
          await page.getByRole("menu").waitFor();
        }
        if (!VIEWPORT_ONLY.has(state)) {
          // The app locks html and body to the window (index.css), so a full-page shot stops at the fold: the window
          // is made as tall as the page instead, as the installation gallery's shooter does.
          const tall = await page.evaluate(() => Math.ceil(document.querySelector("[data-gallery-page]")?.scrollHeight ?? 0));
          if (tall > height) await page.setViewportSize({ width, height: Math.min(tall, 8000) });
        }
        await sleep(350);
        const file = path.join(out, `${name}.png`);
        await page.screenshot({ path: file, caret: "hide", animations: "disabled" });
        results[name] = await page.evaluate(read);
        console.log(file);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  writeFileSync(path.join(out, "result.json"), `${JSON.stringify(results, null, 1)}\n`);
  console.log(messages.size === 0 ? "console: nothing" : `console: ${messages.size} distinct messages`);
  for (const [text, shots] of messages) console.log(`  ${text.slice(0, 300)}\n    in ${shots.length} shot(s), first ${shots[0]}`);
}

await shoot(process.argv[2] ?? "http://127.0.0.1:3436", path.resolve(process.argv[3] ?? "shots/admin-hubs"));
