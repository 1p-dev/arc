/**
 * Screenshots of the New chat project chooser (`gallery-new-chat-project.html`), light and dark, at a desktop width
 * beside the sidebar and at 390 px on a touch device: the chooser, the blank chat after a pick (the sidebar on the
 * chosen project) and the empty state. Each shot logs the page's sideways overflow, touch targets under 44 px on the
 * phone and page errors. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-new-chat-project.shoot.mjs http://127.0.0.1:3436 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3436";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 820, false],
  ["wide", 1920, 1000, false],
  ["phone", 390, 844, true],
];
const url = (theme, query = "") => `${base}/dev-cards/gallery-new-chat-project.html?theme=${theme}${query}`;
let failures = 0;

async function measure(page, touch) {
  return page.evaluate((touch) => {
    const list = document.querySelector("[data-new-chat-project-list]");
    const column = document.querySelector("[data-new-chat-column]")?.getBoundingClientRect();
    const main = document.querySelector("[data-shell-page-column]")?.getBoundingClientRect();
    const heading = document.querySelector("[data-new-chat-column] > :first-child")?.getBoundingClientRect();
    const search = list?.querySelector("input")?.getBoundingClientRect();
    const card = list?.getBoundingClientRect();
    const small = [];
    if (touch && list) {
      for (const el of list.querySelectorAll("button, input")) {
        const box = el.getBoundingClientRect();
        if (box.width && box.height < 44) small.push(`${el.textContent?.trim().slice(0, 30) || el.getAttribute("aria-label")}: ${Math.round(box.height)}`);
      }
    }
    return {
      list: list ? Math.round(list.getBoundingClientRect().width) : null,
      // The column's centre against the page column's: 0 when centred.
      offCentre: column && main ? Math.round(column.left + column.width / 2 - (main.left + main.width / 2)) : null,
      // The heading's text block and the card share the column's left edge.
      headingLeft: heading && column ? Math.round(heading.left - column.left) : null,
      cardLeft: card && column ? Math.round(card.left - column.left) : null,
      // The search field is the card's first row.
      searchTop: search && card ? Math.round(search.top - card.top) : null,
      // The page scrolls a long list (the page column's own scroller, not the card).
      pageScrolls: (() => { const s = document.querySelector(".page-backdrop"); return s ? s.scrollHeight > s.clientHeight : null; })(),
      rows: list ? list.querySelectorAll("[data-project-tree-depth]").length : 0,
      sidebarProject: document.querySelector("[data-testid='project-selector-trigger']")?.getAttribute("aria-label") ?? null,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      small,
    };
  }, touch);
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({
      viewport: { width, height },
      hasTouch: touch,
      isMobile: touch,
      colorScheme: theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    const shoot = async (label) => {
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(out, `${tag}-${label}.png`) });
      const facts = await measure(page, touch);
      if (facts.pageOverflow > 0 || facts.small.length > 0) failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-${label}`, ...facts, errors: errors.splice(0) }));
    };
    try {
      await page.goto(url(theme, "&projects=6"), { waitUntil: "networkidle" });
      await page.locator("[data-new-chat-project-list]").waitFor();
      await shoot("chooser");
      // A long list: the page scrolls it, the search field at the card's top.
      await page.goto(url(theme, "&projects=40"), { waitUntil: "networkidle" });
      await page.locator("[data-new-chat-project-list]").waitFor();
      await shoot("long");
      await page.goto(url(theme, "&projects=6"), { waitUntil: "networkidle" });
      await page.locator("[data-new-chat-project-list]").waitFor();
      await page.getByRole("button", { name: "Garden", exact: true }).click();
      await page.locator("[data-gallery-blank-chat]").waitFor();
      await shoot("picked");
      await page.goto(url(theme, "&empty=1"), { waitUntil: "networkidle" });
      await page.getByText("No projects yet").waitFor();
      await shoot("empty");
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-failed`, error: String(error), errors }));
      await page.screenshot({ path: path.join(out, `${tag}-failed.png`) }).catch(() => {});
    }
    await context.close();
  }
}

await browser.close();
await phoneBrowser.close();
console.log(JSON.stringify({ failures }));
