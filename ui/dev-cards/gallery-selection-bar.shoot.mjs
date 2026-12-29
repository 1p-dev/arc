/**
 * Probe and shots for the two selection bars: Trash's over the header-clearance gallery (gallery-header-clearance.tsx,
 * the real Layout around the real page), and the sidebar's over the shell gallery (gallery-shell.tsx) on a chats' page,
 * since no other page has the chat list. Both over a stand-in gateway. Nothing here ships.
 *
 *   probe  Trash at every width: where the list stands before and after one chat is chosen (it must not move) and
 *          whether the selection actions share one line; the sidebar's bar at 220, 272, 320 (its default) and 340px, with
 *          "5 selected" and the worst count a person is likely to meet. One `PROBE ...` line each, `FAIL` where the
 *          rule breaks.
 *   shots  Trash and the sidebar's bar, light and dark, at tablet (820) and desktop (1280), as PNGs: the Trash page
 *          with nothing chosen and with one chosen, and the page with five sidebar chats chosen (plus a close crop of
 *          the bar).
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. From `ui/`:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3473 --strictPort --host 127.0.0.1 &
 *   node dev-cards/gallery-selection-bar.shoot.mjs http://127.0.0.1:3473 <out-dir> probe
 *   node dev-cards/gallery-selection-bar.shoot.mjs http://127.0.0.1:3473 <out-dir> shots
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { sidebarSelectionBar, trashListPosition } from "../e2e/selection-bar-probe.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3473";
const out = path.resolve(process.argv[3] ?? "shots");
const mode = process.argv[4] ?? "probe";
mkdirSync(out, { recursive: true });

const TRASH_WIDTHS = [390, 768, 820, 1024, 1280, 1440];
const SIDEBAR_WIDTHS = [220, 272, 320, 420];
const SIDEBAR_CHATS = [
  "Pottery studio timetable",
  "Trip to Lisbon in March",
  "Quarterly numbers",
  "Reading list for the holiday",
  "Garden plan",
];
const SHOT_SIZES = [
  { name: "tablet", width: 820, height: 1000 },
  { name: "desktop", width: 1280, height: 800 },
];

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const errors = [];
let failures = 0;

/** Trash, or with `sidebarWidth` a chats' page, since no other page has the chat list. */
async function open({ width, height = 900, theme = "light", sidebarWidth, touch = false }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: touch ? 2 : 1,
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message.slice(0, 200)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      const gallery = sidebarWidth
        ? `gallery-shell.html?controls=0&list=${sidebarWidth}`
        : `gallery-header-clearance.html?route=${encodeURIComponent("/trash?scope=all")}`;
      await page.goto(`${base}/dev-cards/${gallery}&theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
      await page.waitForSelector(sidebarWidth ? "[data-sidebar-chat-list]" : "body[data-gallery-ready]", { timeout: 30_000 });
      break;
    } catch (error) {
      if (attempt >= 1) throw error;
    }
  }
  // The page's own lazy chunk and its first reads settle.
  await page.waitForTimeout(1200);
  return { context, page };
}

async function chooseTrashChat(page) {
  await page.getByRole("checkbox", { name: /^Select / }).first().click();
  await page.mouse.move(2, 2);
  await page.waitForTimeout(300);
}

async function chooseSidebarChats(page, count) {
  for (const title of SIDEBAR_CHATS.slice(0, count)) {
    // By the title alone, since the row's button may hold more; Cmd on a Mac, where Ctrl opens the context menu.
    await page.locator("[data-sidebar-chat-row]").getByText(title, { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  }
  await page.mouse.move(700, 500);
  await page.waitForTimeout(300);
}

function report(label, fails, detail) {
  failures += fails.length;
  console.log(`PROBE ${label} ${detail}${fails.length ? ` FAIL: ${fails.join("; ")}` : ""}`);
}

if (mode === "probe") {
  for (const width of TRASH_WIDTHS) {
    const { context, page } = await open({ width, touch: width < 640 });
    const before = await page.evaluate(trashListPosition);
    await chooseTrashChat(page);
    const after = await page.evaluate(trashListPosition);
    const fails = [];
    if (after.listTop !== before.listTop) fails.push(`the list moved ${after.listTop - before.listTop}px`);
    if (after.rowHeight !== before.rowHeight) fails.push(`the row went from ${before.rowHeight}px to ${after.rowHeight}px`);
    if (after.lines > 1) fails.push(`the row's pieces lie on ${after.lines} lines`);
    if (!after.actionsInRow) fails.push("an action lies outside the row");
    if (after.actions.length < 3) fails.push(`only ${after.actions.length} selection actions`);
    report(`trash ${width}`, fails, `list ${before.listTop}->${after.listTop} row ${before.rowHeight}->${after.rowHeight} lines=${after.lines}`);
    await context.close();
  }
  for (const sidebarWidth of SIDEBAR_WIDTHS) {
    const { context, page } = await open({ width: 1280, sidebarWidth });
    await chooseSidebarChats(page, 5);
    const bar = await page.evaluate(sidebarSelectionBar);
    const fails = [];
    if (!bar) fails.push("no selection bar");
    else {
      if (bar.text !== "5 selected") fails.push(`the count reads "${bar.text}"`);
      if (bar.clipped || bar.ellipsis) fails.push(`the count is cut (${bar.countWidth}px box, ${bar.textWidth}px text)`);
      if (bar.overflow) fails.push("the bar runs past its edge");
    }
    report(`sidebar ${sidebarWidth}`, fails, bar ? `"${bar.text}" box=${bar.countWidth} text=${bar.textWidth} bar=${bar.barWidth}` : "");
    if (sidebarWidth === 272 && bar) {
      // The worst count a person is likely to meet, drawn in the same box.
      await page.evaluate(() => {
        const count = [...document.querySelectorAll("[aria-live=polite]")].find((el) => /^\d+ selected$/.test((el.textContent || "").trim()));
        if (count) count.textContent = "120 selected";
      });
      const wide = await page.evaluate(sidebarSelectionBar);
      const wideFails = [];
      if (wide.clipped || wide.ellipsis) wideFails.push(`the count is cut (${wide.countWidth}px box, ${wide.textWidth}px text)`);
      if (wide.overflow) wideFails.push("the bar runs past its edge");
      report("sidebar 272 with 120", wideFails, `"${wide.text}" box=${wide.countWidth} text=${wide.textWidth} bar=${wide.barWidth}`);
    }
    await context.close();
  }
} else {
  for (const theme of ["light", "dark"]) {
    for (const size of SHOT_SIZES) {
      const { context, page } = await open({ theme, ...size });
      const name = `${size.name}-${theme}`;
      await page.screenshot({ path: path.join(out, `trash-${name}-none.png`) });
      await chooseTrashChat(page);
      await page.screenshot({ path: path.join(out, `trash-${name}-selected.png`) });
      await context.close();

      const sidebar = await open({ theme, ...size, sidebarWidth: 272 });
      await chooseSidebarChats(sidebar.page, 5);
      await sidebar.page.screenshot({ path: path.join(out, `sidebar-${name}.png`) });
      const bar = await sidebar.page.evaluate(() => {
        const count = [...document.querySelectorAll("[aria-live=polite]")].find((el) => /^\d+ selected$/.test((el.textContent || "").trim()));
        const box = count?.parentElement?.getBoundingClientRect();
        return box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
      });
      if (bar) {
        await sidebar.page.screenshot({
          path: path.join(out, `sidebar-bar-${name}.png`),
          clip: { x: Math.max(0, bar.x - 14), y: Math.max(0, bar.y - 24), width: 300, height: bar.height + 48 },
        });
      }
      console.log(`SHOT ${name}`);
      await sidebar.context.close();
    }
  }
}

await browser.close();
if (errors.length) {
  console.log(`ERRORS ${errors.length}`);
  for (const line of [...new Set(errors)].slice(0, 20)) console.log(`  ${line}`);
}
console.log(`RESULT failures=${failures}`);
process.exit(failures ? 1 : 0);
