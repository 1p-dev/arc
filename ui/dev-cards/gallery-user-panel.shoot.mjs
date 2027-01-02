/**
 * Shots of the account panel gallery (gallery-user-panel.tsx), light and dark, each named `<layout>-<theme>-<state>.png`:
 *
 * - desktop, 1280 by 800: `closed` (the sidebar and its card at rest), `open` (a click on the card, the panel out
 *   beside the sidebar over the dimmed page, with the hints live), `quiet` (open, nothing waiting) and `keyboard`
 *   (opened with Enter on the card, the focus in the panel);
 * - phone, 390 by 844 with touch: `open` (the drawer, then a tap on its card: the full-height sheet).
 *
 * Each open shot also reads into `result.json`: the panel's box and the sidebar's edge, sideways overflow, whether
 * the part above the foot scrolls, the smallest press target in the panel, the tiles and their hints, what holds focus, and then what Escape did (the
 * panel gone, the focus back on the card). Console errors and uncaught exceptions are listed at the end.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3437 --strictPort --host 127.0.0.1`), then:
 *
 *   node dev-cards/gallery-user-panel.shoot.mjs http://127.0.0.1:3437 <out-dir>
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** [layout, state, query] */
const SHOTS = [
  ["desktop", "closed", ""],
  ["desktop", "open", ""],
  ["desktop", "quiet", "&state=quiet"],
  ["desktop", "keyboard", ""],
  ["phone", "open", "&layout=phone"],
];
const VIEWPORT = { desktop: [1280, 800], phone: [390, 844] };
const CARD = '[data-app-rail-card] [aria-haspopup="dialog"]';

/** Runs in the page: what the open panel shows. */
function read() {
  const panel = document.querySelector('[data-sidebar-panel="account"]');
  const aside = document.querySelector("[data-sidebar-navigation-scope]");
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const targets = [...(panel?.querySelectorAll("a, button") ?? [])].filter((el) => el.getClientRects().length > 0);
  // A target's reach is its own box or a positioned press layer inside it (ShellTouchReach, a segment's ::after).
  const reach = (el) => {
    const r = el.getBoundingClientRect();
    let { width, height } = r;
    const layer = el.querySelector("[data-shell-touch-reach]");
    if (layer && getComputedStyle(layer).display !== "none") {
      const l = layer.getBoundingClientRect();
      width = Math.max(width, l.width);
      height = Math.max(height, l.height);
    }
    const after = getComputedStyle(el, "::after");
    if (after.position === "absolute" && after.content !== "none") {
      const px = (value) => Number.parseFloat(value) || 0;
      height = Math.max(height, r.height - px(after.top) - px(after.bottom));
    }
    return { name: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40), width: Math.round(width), height: Math.round(height) };
  };
  const sizes = targets.map(reach);
  return {
    panel: box(panel),
    sidebarRight: aside ? Math.round(aside.getBoundingClientRect().right) : null,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    bodyScrolls: (() => {
      const body = document.querySelector('[data-sidebar-panel="account"] [data-sidebar-panel-scroller]');
      return body ? body.scrollHeight > body.clientHeight : null;
    })(),
    smallestTarget: sizes.reduce((min, s) => (min === null || s.height < min.height ? s : min), null),
    rows: [...document.querySelectorAll('[data-sidebar-panel="account"] [data-sidebar-panel-row]')].map((row) => ({
      key: row.getAttribute("data-sidebar-panel-row"),
      box: box(row),
      hint: row.querySelector("[data-tile-hint]")?.textContent ?? null,
    })),
    focus: document.activeElement?.getAttribute("aria-label") || (document.activeElement?.textContent ?? "").trim().slice(0, 40),
  };
}

async function shoot(base, out) {
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, args: ARGS });
  const messages = new Map();
  const results = {};
  try {
    for (const theme of THEMES) {
      for (const [layout, state, query] of SHOTS) {
        const name = `${layout}-${theme}-${state}`;
        const [width, height] = VIEWPORT[layout];
        const phone = layout === "phone";
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone });
        const page = await context.newPage();
        const note = (text) => messages.set(text, [...(messages.get(text) ?? []), name]);
        page.on("console", (message) => {
          if (message.type() === "error") note(`error: ${message.text()}`);
        });
        page.on("pageerror", (error) => note(`uncaught: ${error.message}`));
        await page.goto(`${base}/dev-cards/gallery-user-panel.html?theme=${theme}${query}`);
        const card = page.locator(CARD);
        await card.waitFor();
        await page.evaluate(() => document.fonts.ready);
        await sleep(900);
        if (state !== "closed") {
          if (state === "keyboard") {
            await card.focus();
            await page.keyboard.press("Enter");
          } else if (phone) {
            await card.tap();
          } else {
            await card.click();
          }
          await page.getByRole("dialog", { name: "Your account" }).waitFor();
          // The hints' reads and the slide (400 ms on a phone) settle.
          await sleep(900);
          if (!phone && state !== "keyboard") await page.mouse.move(width - 4, height / 2);
        }
        const file = path.join(out, `${name}.png`);
        await page.screenshot({ path: file, caret: "hide" });
        console.log(file);
        if (state !== "closed") {
          const result = await page.evaluate(read);
          await page.keyboard.press("Escape");
          await sleep(600);
          result.afterEscape = await page.evaluate((selector) => ({
            panelGone: document.querySelector('[data-sidebar-panel="account"]') === null,
            focusOnCard: document.activeElement === document.querySelector(selector),
          }), CARD);
          results[name] = result;
        }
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

await shoot(process.argv[2] ?? "http://127.0.0.1:3437", path.resolve(process.argv[3] ?? "shots/user-panel"));
