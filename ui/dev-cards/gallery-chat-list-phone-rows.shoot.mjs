/**
 * Shots of the chat list's one-line rows in the phone's drawer (gallery-shell-frame.html: the app's real `Layout` over
 * the shell galleries' stand-in gateway, invented data): the list's foot, the agent picker, the search's results and
 * the folder picker's sheet, 390 and 430 wide, light and dark. For each it prints the height of every row it is about
 * and exits 1 when one isn't 36px, or when a view could not be opened.
 *
 * From `ui/`, with vite serving it:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3474 --strictPort --host 127.0.0.1
 *   node dev-cards/gallery-chat-list-phone-rows.shoot.mjs http://127.0.0.1:3474 <out>
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3474";
const out = path.resolve(process.argv[3] ?? "shots");
mkdirSync(out, { recursive: true });

const NOW = new Date("2026-12-23T15:00:00Z");
const ROW_PX = 36;
const DRAWER = "[data-mobile-sidebar-drawer]";
const SHEET = '[role="dialog"][data-vaul-drawer]';

/** Each view: how to open it from the open drawer, and the rows that must be ROW_PX tall. */
const VIEWS = {
  foot: {
    open: (page) => page.getByRole("button", { name: "Search all chats" }).scrollIntoViewIfNeeded(),
    rows: (page) => page.locator(`${DRAWER} button:has-text("Search all chats")`),
  },
  agents: {
    open: async (page) => {
      await page.locator(`${DRAWER} [data-sidebar-filter-trigger]`).tap();
      await page.locator("[data-sidebar-filter-agent]").tap();
    },
    rows: (page) => page.locator("[data-sidebar-agent-picker] button"),
  },
  search: {
    open: async (page) => {
      await page.getByRole("searchbox", { name: "Search chats" }).fill("studio");
    },
    rows: (page) => page.locator("[data-sidebar-chat-search-open]"),
  },
  folders: {
    open: async (page) => {
      // The dots show on hover, which a finger hasn't got, so the keyboard opens them.
      await page.locator(`${DRAWER} [data-sidebar-chat-action]`).first().press("Enter");
      await page.getByRole("menuitem", { name: /Move to folder/ }).click();
    },
    rows: (page) => page.locator(SHEET).getByRole("button", { name: /^(No folder|New folder)$/ }),
  },
};

const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function shoot(view, [width, height], theme) {
  const name = `rows-${view}-${width}-${theme}`;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-GB", timezoneId: "UTC",
  });
  try {
    await context.clock.setFixedTime(NOW);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => failures.push(`${name}: ${error.message}`));
    await page.goto(`${base}/dev-cards/gallery-shell-frame.html?page=chat&theme=${theme}`, { waitUntil: "load", timeout: 180_000 });
    await page.locator("[data-sidebar-toggle]").tap();
    await page.locator(`${DRAWER} [data-sidebar-chat-row]`).first().waitFor();
    await VIEWS[view].open(page);
    const rows = VIEWS[view].rows(page);
    await rows.first().waitFor();
    await page.waitForTimeout(800);
    const heights = await rows.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height * 100) / 100));
    await page.screenshot({ path: path.join(out, `${name}.png`), caret: "hide", animations: "disabled" });
    console.log(`${name}: ${heights.join(" ")}`);
    if (heights.some((h) => h !== ROW_PX)) failures.push(`${name}: a row isn't ${ROW_PX}px`);
  } catch (error) {
    failures.push(`${name}: ${String(error).split("\n")[0]}`);
  } finally {
    await context.close();
  }
}

try {
  for (const view of Object.keys(VIEWS)) {
    for (const size of [[390, 844], [430, 932]]) {
      for (const theme of ["light", "dark"]) await shoot(view, size, theme);
    }
  }
} finally {
  await browser.close();
}
for (const failure of failures) console.log(`FAILED ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
