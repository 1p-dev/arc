/**
 * Shots and measurements of the layout-3 gallery (gallery-layout-3.tsx) at 1280 and 390 wide, light, and of the v3
 * demo's matching sections for the pairs. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3391 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-layout-3.shoot.mjs http://127.0.0.1:3391 .local/cards-shots/layout-3/after [--cases <dir>]
 *
 * It first writes `layout-3-cases.json` beside the page (into `--cases`, default this file's directory) from the live
 * check's records and the stats demo fixture. Per width: the grid and stats sections (how many columns the grid
 * draws, each cell's width), the update section (every frame's mount heights, placeholders and tags through an
 * answer and a close), the deck (the fan, the opened card, what shows of the fan under it, back, closed) and the head
 * (what heads a card shown before recipes). Writes result.json and PNGs. Chrome is the keyring-free launch (DECISIONS 34).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const base = process.argv[2] ?? "http://127.0.0.1:3391";
const out = path.resolve(process.argv[3] ?? ".local/cards-shots/layout-3/after");
const casesDir = path.resolve(arg("--cases", here));
const demo = `file://${path.join(repo, "..", "private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });

// The cases: the live check's records as they were before the agent's update, and the stats demo card.
const live = JSON.parse(readFileSync(path.join(repo, ".local/cards-shots/live-check-2/2026-10-08T10-56-48Z/card-records-deck.json"), "utf8"));
const byId = (id) => live[id].card;
const reset = (card) => ({ ...card, state: "open", revision: 1, round: 1, answeredEntryId: null });
const stats = JSON.parse(readFileSync(path.join(repo, "runtime/src/ui-cards/recipes/fixtures/figures.demo.json"), "utf8")).expected;
const turn1 = byId("ui_gnojzcyj2rjxidkfvclj");
const cases = {
  turn1: reset(turn1),
  status: byId("ui_ess3halbc7biqjpnimae"),
  deck: byId("ui_n6ecmbd7clifesz3lbxx"),
  form: reset(byId("ui_mcxisu646cpfpu5eg63b")),
  stats: {
    ...reset(turn1),
    uiId: "ui_statsstatsstatsstat",
    title: stats.data.title ?? "This week",
    summary: undefined,
    spec: stats.spec,
    data: stats.data,
    recipe: { name: "figures" },
    finalActions: [],
    wait: false,
  },
};
writeFileSync(path.join(casesDir, "layout-3-cases.json"), JSON.stringify(cases));

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

const SIZES = [
  ["desktop", 1280, 900],
  ["phone", 390, 844],
];
const url = (section) => `${base}/dev-cards/gallery-layout-3.html?only=${section}`;

async function open(page, section) {
  await page.goto(url(section), { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.waitForSelector(`[data-section="${section}"] [data-ui-cards="surface"]`);
  await page.evaluate(() => document.fonts.ready);
  // Pictures from the hotels' own sites: give them a moment, then settle.
  await page.waitForTimeout(2500);
}

/** How many columns a section's first grid draws, and each cell's width. */
const gridOf = (section) =>
  page0.evaluate((s) => {
    const grid = document.querySelector(`[data-section="${s}"] .uc-grid`);
    if (!grid) return null;
    const cells = [...grid.children].map((cell) => cell.getBoundingClientRect());
    const tops = [...new Set(cells.map((r) => Math.round(r.top)))];
    return {
      columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
      perRow: tops.map((top) => cells.filter((r) => Math.round(r.top) === top).length),
      cellWidths: [...new Set(cells.map((r) => Math.round(r.width)))],
      gridWidth: Math.round(grid.getBoundingClientRect().width),
    };
  }, section);

let page0;
const result = { base, sizes: {} };
for (const [name, width, height] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await context.newPage();
  page0 = page;
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const r = (result.sizes[name] = { errors });

  // Fault 1: the grid, and the stat tiles as the control.
  for (const section of ["grid", "stats"]) {
    await open(page, section);
    r[section] = await gridOf(section);
    await page.locator(`[data-section="${section}"]`).screenshot({ path: path.join(out, `${section}-${name}.png`) });
  }

  // Fault 2: the answer and the close, frame by frame.
  await page.goto(url("update"), { waitUntil: "domcontentloaded" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.waitForSelector("body[data-closed]", { timeout: 20000 });
  await page.waitForTimeout(2000);
  const frames = await page.evaluate(() => window.__frames ?? []);
  writeFileSync(path.join(out, `update-${name}-frames.json`), JSON.stringify(frames));
  const summary = {};
  for (const frame of frames) {
    for (const m of frame.mounts) {
      const s = (summary[m.uiId] ??= { drawnAt: null, heights: [], placeholdersAfterDraw: 0, hiddenAfterDraw: 0, surfaceReplaced: 0, tags: [] });
      if (s.drawnAt === null && m.surfaceShown) s.drawnAt = frame.t;
      if (s.drawnAt === null) continue;
      if (!s.heights.includes(m.height)) s.heights.push(m.height);
      if (m.skeleton) s.placeholdersAfterDraw += 1;
      if (!m.surfaceShown) s.hiddenAfterDraw += 1;
      if (m.sameSurface === false) s.surfaceReplaced += 1;
      if (m.tag && !s.tags.includes(m.tag)) s.tags.push(m.tag);
      s.lastState = m.state;
    }
  }
  r.update = { frames: frames.length, mounts: summary };
  await page.locator('[data-section="update"]').screenshot({ path: path.join(out, `update-${name}.png`) });

  // Faults 3 and 4: the deck, its head, opened and closed.
  await open(page, "deck");
  const deckSection = page.locator('[data-section="deck"]');
  await deckSection.screenshot({ path: path.join(out, `deck-${name}-card.png`) });
  r.deckHead = await page.evaluate(() => {
    const mount = document.querySelector('[data-section="deck"] [data-ui-cards="mount"]');
    const title = mount.querySelector(".uc-text[data-variant='h3']");
    const line = title?.nextElementSibling;
    return { title: title?.textContent ?? null, line: line?.textContent ?? null };
  });
  await page.getByRole("button", { name: /^Open / }).click();
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(out, `deck-${name}-fan.png`) });
  // The middle card, as the live check opened it; a pointer's click, which the cards over its edge would catch.
  await page.getByRole("button", { name: /^Card 3 of / }).dispatchEvent("click");
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(out, `deck-${name}-reading.png`) });
  r.deckReading = await page.evaluate(() => {
    const opened = document.querySelector('.uc-fan-card[aria-pressed="true"]')?.getBoundingClientRect();
    const others = [...document.querySelectorAll('.uc-fan-card:not([aria-pressed="true"])')];
    return {
      opened: opened ? { left: Math.round(opened.left), top: Math.round(opened.top), width: Math.round(opened.width), bottom: Math.round(opened.bottom) } : null,
      others: others.map((el) => {
        const rect = el.getBoundingClientRect();
        return { opacity: Number(getComputedStyle(el).opacity), hidden: el.getAttribute("aria-hidden"), bottom: Math.round(rect.bottom), left: Math.round(rect.left), right: Math.round(rect.right) };
      }),
    };
  });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(out, `deck-${name}-fan-after.png`) });
  r.deckBack = await page.evaluate(() => [...document.querySelectorAll(".uc-fan-card")].map((el) => Number(getComputedStyle(el).opacity)));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(out, `deck-${name}-closed.png`) });

  // Fault 4: the head of a card shown before recipes.
  await open(page, "head");
  r.head = await page.evaluate(() => {
    const section = document.querySelector('[data-section="head"]');
    const mount = section.querySelector('[data-ui-cards="mount"]');
    const text = section.querySelector("[data-reply] > .prose");
    const title = mount.querySelector(".uc-text[data-variant='h3']");
    const line = title?.nextElementSibling;
    const box = (el) => el.getBoundingClientRect();
    const style = (el) => getComputedStyle(el);
    return {
      title: title?.textContent ?? null,
      titleSize: title ? style(title).fontSize : null,
      titleWeight: title ? style(title).fontWeight : null,
      line: line?.textContent ?? null,
      lineSize: line ? style(line).fontSize : null,
      lineColour: line ? style(line).color : null,
      titleToLine: title && line ? Math.round(box(line).top - box(title).bottom) : null,
      mountFromText: Math.round(box(mount).top - box(text).bottom),
      secondHead: mount.querySelector('[data-ui-cards="head"]') !== null,
    };
  });
  await page.locator('[data-section="head"]').screenshot({ path: path.join(out, `head-${name}.png`) });
  await context.close();

  // The demo's matching sections, at rest (reduced motion), for the pairs.
  const demoPage = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce" });
  await demoPage.goto(demo, { waitUntil: "networkidle" });
  await demoPage.waitForSelector("section.turn#hotels", { timeout: 30000 });
  await demoPage.waitForTimeout(1200);
  for (const id of ["hotels", "status"]) {
    const sec = demoPage.locator(`section.turn#${id}`);
    await sec.scrollIntoViewIfNeeded();
    await demoPage.waitForTimeout(id === "status" ? 9000 : 400);
    await sec.screenshot({ path: path.join(out, `demo-${id}-${name}.png`) });
  }
  r.demoHotels = await demoPage.evaluate(() => {
    const cells = [...document.querySelectorAll("section.turn#hotels .two-up > .hotel")].map((el) => el.getBoundingClientRect());
    const head = document.querySelector("section.turn#hotels .card-title");
    const sub = document.querySelector("section.turn#hotels .card-sub");
    return {
      perRow: [...new Set(cells.map((c) => Math.round(c.top)))].length === 1 ? cells.length : 1,
      cellWidths: [...new Set(cells.map((c) => Math.round(c.width)))],
      titleSize: head ? getComputedStyle(head).fontSize : null,
      subSize: sub ? getComputedStyle(sub).fontSize : null,
      titleToSub: head && sub ? Math.round(sub.getBoundingClientRect().top - head.getBoundingClientRect().bottom) : null,
    };
  });
  await demoPage.close();
}
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 1));
