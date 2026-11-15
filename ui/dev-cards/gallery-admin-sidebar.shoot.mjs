/**
 * Shots of the Admin menu gallery (gallery-admin-sidebar.tsx), light and dark, each named `<layout>-<theme>-<state>.png`:
 *
 * - desktop, 1280 by 800, on Admin > Accounts unless named:
 *   - `rest`: the pointer parked off the menu;
 *   - `hover`: the pointer resting on Agent Models, a page that is not the current one;
 *   - `focus`: keyboard focus on Usage (reached by the keyboard, so the ring shows as it does for Tab);
 *   - `mcp`: on Admin > MCP, whose group is not open by default;
 *   - `stored`: this browser already holds a choice (`STORED`: Installation closed, Security open);
 *   - `rail`: the menu narrowed to its icon rail;
 * - drawer, 390 by 844, the phone drawer open: `rest` and `mcp`.
 *
 * Each shot also reads what the menu shows into `result.json`: the menu's ground, which groups are open, and the label
 * colour, weight and background of the current row, an ordinary row and the hovered or focused one, with the focused
 * row's outline. Console errors and uncaught exceptions are collected and listed at the end.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3475 --strictPort --host 127.0.0.1`), then:
 *
 *   node dev-cards/gallery-admin-sidebar.shoot.mjs http://127.0.0.1:3475 <out-dir>
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const CHROME = "/home/operator/.local/opt/google-chrome/opt/google/chrome/chrome";
const ARGS = ["--password-store=basic", "--use-mock-keychain"];
const THEMES = ["light", "dark"];
/** Installation closed and Security open, in the format this build stores. */
const STORED_CHOICES = { "admin-instance": false, "admin-security": true };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** [layout, state, query, viewport] */
const SHOTS = [
  ["desktop", "rest", "path=/admin/accounts", [1280, 800]],
  ["desktop", "hover", "path=/admin/accounts", [1280, 800]],
  ["desktop", "focus", "path=/admin/accounts", [1280, 800]],
  ["desktop", "mcp", "path=/admin/mcp", [1280, 800]],
  ["desktop", "stored", `path=/admin/accounts&stored=${encodeURIComponent(JSON.stringify(STORED_CHOICES))}`, [1280, 800]],
  ["desktop", "rail", "path=/admin/accounts&collapsed=1", [1280, 800]],
  ["drawer", "rest", "path=/admin/accounts", [390, 844]],
  ["drawer", "mcp", "path=/admin/mcp", [390, 844]],
];

/** Runs in the page: what the menu shows. */
function read() {
  const menu = document.querySelector('[data-nav-variant="admin"]');
  const style = (el) => {
    if (!el) return null;
    const s = getComputedStyle(el);
    const label = el.querySelector("span") ?? el;
    const ls = getComputedStyle(label);
    const icon = el.querySelector("svg");
    return {
      text: (el.textContent ?? "").trim().slice(0, 40),
      color: ls.color,
      weight: ls.fontWeight,
      background: s.backgroundColor,
      icon: icon ? getComputedStyle(icon).color : null,
      outline: s.outlineStyle === "none" ? "none" : `${s.outlineWidth} ${s.outlineStyle} ${s.outlineColor}`,
    };
  };
  const rows = [...(menu?.querySelectorAll("[data-sidebar-navigation-row]") ?? [])];
  const byName = (name) => rows.find((row) => (row.textContent ?? "").trim() === name) ?? null;
  return {
    ground: menu ? getComputedStyle(menu).backgroundColor : null,
    groups: Object.fromEntries(
      [...(menu?.querySelectorAll("button[aria-expanded]") ?? [])]
        .filter((b) => b.hasAttribute("data-sidebar-navigation-row"))
        .map((b) => [(b.textContent ?? "").trim(), b.getAttribute("aria-expanded")]),
    ),
    head: (menu?.querySelector("a")?.textContent ?? "").trim(),
    current: style(menu?.querySelector('[aria-current="page"]') ?? null),
    ordinary: style(byName("Resources")),
    hovered: style(byName("Agent Models")),
    focused: style(document.activeElement?.closest?.("[data-sidebar-navigation-row]") ?? null),
  };
}

async function shoot(base, out) {
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, args: ARGS });
  const messages = new Map();
  const results = {};
  try {
    for (const theme of THEMES) {
      for (const [layout, state, query, [width, height]] of SHOTS) {
        const name = `${layout}-${theme}-${state}`;
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: layout === "drawer" });
        const page = await context.newPage();
        const note = (text) => messages.set(text, [...(messages.get(text) ?? []), name]);
        page.on("console", (message) => {
          if (message.type() === "error") note(`error: ${message.text()}`);
        });
        page.on("pageerror", (error) => note(`uncaught: ${error.message}`));
        await page.goto(`${base}/dev-cards/gallery-admin-sidebar.html?layout=${layout}&theme=${theme}&${query}`);
        await page.locator('[data-nav-variant="admin"] [data-sidebar-navigation-row]').first().waitFor();
        await page.evaluate(() => document.fonts.ready);
        await sleep(700);
        const menu = page.locator('[data-nav-variant="admin"]');
        await page.mouse.move(width - 1, height - 1);
        if (state === "hover") {
          await menu.getByRole("link", { name: "Agent Models" }).hover();
        } else if (state === "focus") {
          const usage = menu.getByRole("link", { name: "Usage" });
          await usage.focus();
          // A keyboard step away and back, so the browser treats the focus as the keyboard's and draws the ring.
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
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

await shoot(process.argv[2] ?? "http://127.0.0.1:3475", path.resolve(process.argv[3] ?? "shots/admin-sidebar"));
