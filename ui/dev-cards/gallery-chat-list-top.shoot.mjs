/**
 * Shots of the top of the chat list (the search box with the filter in it, and the quick filters), 1280 and 390 wide,
 * light and dark, with invented data: at rest, a chip hovered and focused, the box focused, text typed, Unread chosen, a
 * filter no chip shows, the menu, the list of agents, an agent picked, and chats being selected; and with an agent picked
 * in a list 220 and 420 wide.
 *
 * Exits 1 when a chip, the box's buttons or the agent's name is cut or leaves the list, when two of them overlap, when
 * more than one chip is dark, when the ×'s press lands on something else, or when Unread lists another number of chats
 * than its chip says. Prints the room the picked agent's name has.
 *
 * From `ui/`:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3474 --strictPort --host 127.0.0.1
 *   node dev-cards/gallery-chat-list-top.shoot.mjs http://127.0.0.1:3474 <out>
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3474";
const out = path.resolve(process.argv[3] ?? "shots");
mkdirSync(out, { recursive: true });
const failures = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const AGENT = "Bookkeeping and receipts assistant";

/** Runs in the page: what is wrong with the top of the list, and the room of the agent's name. */
function look() {
  const found = [];
  const aside = document.querySelector("aside[data-sidebar-navigation-scope]").getBoundingClientRect();
  const parts = [...document.querySelectorAll("[data-sidebar-chat-search] button, [data-sidebar-quick-filter], [data-sidebar-agent-chip]")]
    .map((el) => ({ name: (el.getAttribute("aria-label") ?? el.textContent).slice(0, 24), el, box: el.getBoundingClientRect() }));
  for (const { name, el, box } of parts) {
    if (box.left < aside.left + 7 || box.right > aside.right - 7) found.push(`"${name}" leaves the list`);
    if (el.matches("[data-sidebar-quick-filter]")) {
      // Skip the coarse-pointer reach overlay (aria-hidden), which extends past the chip for finger hits.
      const range = document.createRange();
      for (const node of el.childNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && node.getAttribute("aria-hidden") === "true") continue;
        range.selectNode(node);
        const r = range.getBoundingClientRect();
        if (r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.height > 20)) found.push(`"${name}" is cut`);
      }
    }
  }
  for (const [index, a] of parts.entries()) {
    for (const b of parts.slice(index + 1)) {
      if (a.box.left < b.box.right - 0.5 && b.box.left < a.box.right - 0.5 && a.box.top < b.box.bottom - 0.5 && b.box.top < a.box.bottom - 0.5) found.push(`"${a.name}" and "${b.name}" overlap`);
    }
  }
  if (document.querySelectorAll('[data-sidebar-quick-filter][aria-pressed="true"]').length > 1) found.push("more than one chip is dark");
  const clear = document.querySelector("[data-sidebar-chat-search-clear]");
  if (clear) {
    const box = clear.getBoundingClientRect();
    if (document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest("button") !== clear) found.push("the × can't be pressed");
  }
  const name = document.querySelector("[data-sidebar-agent-chip] > span");
  return { found, room: name ? Math.round(name.getBoundingClientRect().width) : null };
}

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function withList(name, [width, height], theme, query, run) {
  const phone = width < 768;
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: phone, hasTouch: phone, locale: "en-GB", timezoneId: "UTC" });
  try {
    await context.clock.setFixedTime(new Date("2026-12-23T15:00:00Z"));
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => failures.push(`${name}: ${error.message}`));
    const url = phone ? "gallery-shell-frame.html?page=chat" : "gallery-shell.html?controls=0&state=pinned";
    await page.goto(`${base}/dev-cards/${url}&pictures=1&theme=${theme}${query}`, { waitUntil: "load", timeout: 180_000 });
    if (phone) await page.locator("[data-sidebar-toggle]").click();
    await page.locator("[data-sidebar-chat-row]").first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const snap = async (shot) => {
      await sleep(600);
      await page.screenshot({ path: path.join(out, `${shot}-${width}-${theme}.png`), caret: "hide", animations: "disabled" });
      const { found, room } = await page.evaluate(look);
      console.log(`SHOT ${shot}-${width}-${theme}${room === null ? "" : `, the agent's name has ${room}px`}`);
      failures.push(...found.map((fault) => `${shot}-${width}-${theme}: ${fault}`));
    };
    await run(page, snap);
  } catch (error) {
    failures.push(`${name}: ${String(error).split("\n")[0]}`);
  } finally {
    await context.close();
  }
}

const chip = (page, name) => page.locator("[data-sidebar-quick-filter]").filter({ hasText: name });
const openMenu = (page) => page.locator("[data-sidebar-filter-trigger]").click();
async function pickAgent(page, name) {
  await openMenu(page);
  await page.locator("[data-sidebar-filter-agent]").click();
  await page.locator("[data-sidebar-agent-picker]").getByRole("button", { name }).click();
  await page.locator("[data-sidebar-agent-chip]").waitFor();
}

try {
  for (const size of [[1280, 800], [390, 844]]) {
    for (const theme of ["light", "dark"]) {
      await withList(`${size[0]}-${theme}`, size, theme, "", async (page, snap) => {
        const phone = size[0] < 768;
        const field = page.getByRole("searchbox", { name: "Search chats" });
        await snap("rest");
        if (!phone) {
          await chip(page, "All").hover();
          await snap("hover");
          await page.mouse.move(size[0] - 1, size[1] - 1);
        }
        await field.focus();
        await snap("box-focus");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await snap("chip-focus");
        await field.fill("studio");
        await page.locator("[data-sidebar-chat-search-row]").first().waitFor();
        await snap("typed");
        await page.getByRole("button", { name: "Clear search" }).click();

        await chip(page, "Unread").click();
        await sleep(800);
        const said = Number(/\d+/.exec((await chip(page, "Unread").textContent()) ?? "")?.[0] ?? 0);
        const listed = await page.locator("[data-sidebar-chat-body] [data-sidebar-chat-unread]").count();
        if (said !== listed) failures.push(`${size[0]}-${theme}: Unread says ${said} and lists ${listed}`);
        await snap("unread");
        await openMenu(page);
        await page.getByRole("radio", { name: "Helpers" }).waitFor();
        await snap("menu");
        await page.getByRole("radio", { name: "Helpers" }).click();
        await snap("no-chip");
        await chip(page, "My chats").click();

        await openMenu(page);
        await page.locator("[data-sidebar-filter-agent]").click();
        await page.locator("[data-sidebar-agent-picker]").waitFor();
        await snap("agents");
        await page.locator("[data-sidebar-agent-picker]").getByRole("button", { name: AGENT }).click();
        await page.locator("[data-sidebar-agent-chip]").waitFor();
        await snap("agent");
        await field.fill("studio");
        await snap("agent-typed");
        await page.getByRole("button", { name: "Clear search" }).click();
        await page.getByRole("button", { name: `Show all agents, not only ${AGENT}` }).click();

        const title = page.locator("[data-sidebar-chat-row]").getByText("Garden plan", { exact: true });
        if (phone) {
          await page.getByRole("button", { name: "Garden plan chat actions" }).tap();
          await page.getByRole("menuitem", { name: "Select" }).click();
        } else await title.click({ modifiers: ["ControlOrMeta"] });
        await page.locator('[data-selection-bar="sidebar"]').waitFor();
        await snap("selecting");
      });
    }
  }
  for (const list of [220, 420]) {
    await withList(`list-${list}`, [1280, 800], "light", `&list=${list}`, async (page, snap) => {
      await pickAgent(page, AGENT);
      await snap(`agent-list-${list}`);
    });
  }
} finally {
  await browser.close();
}
for (const failure of failures) console.log(`FAILED ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
