/**
 * Shots and measurements of the responsive gallery (gallery-responsive.tsx) at 1280, 768 and 390 wide, light. Run vite
 * from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3394 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-responsive.shoot.mjs http://127.0.0.1:3394 .local/cards-shots/responsive/gallery-before
 *
 * It first writes `responsive-cases.json` beside the page from the live records the lane captured on mai
 * (`.local/cards-shots/responsive/live-before/records.json`, `--records` to override), layout-3's picture tiles from
 * the second live check, the stored cards' fixtures and the composed cases below. Per width and case: a screenshot of the
 * section and the lane's measure (responsive-measure.mjs: feature pictures beside or above their text, each fact's
 * label and value baselines and columns, thin text columns, a heading's badge, grid columns). Writes result.json.
 * Chrome is the keyring-free launch (DECISIONS 34).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { measureMount } from "./responsive-measure.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const shared = process.env.CARDS_SHOTS_DIR ?? path.join(repo, ".local/cards-shots");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const base = process.argv[2] ?? "http://127.0.0.1:3394";
const out = path.resolve(process.argv[3] ?? `${shared}/responsive/gallery`);
const recordsPath = arg("--records", `${shared}/responsive/live-before/records.json`);
const widths = (arg("--widths", "1280,768,390") ?? "").split(",").map(Number);
const only = arg("--only", null)?.split(",");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });

// ── The cases ────────────────────────────────────────────────────────────────────────────────────────────────────
const live = JSON.parse(readFileSync(recordsPath, "utf8"));
const check2 = JSON.parse(readFileSync(`${shared}/live-check-2/2026-10-08T10-56-48Z/card-records-deck.json`, "utf8"));
const fixtures = path.join(repo, "runtime/src/ui-cards/recipes/fixtures");
const open = (card) => ({ ...card, state: "open", revision: 1, round: 1, answeredEntryId: null });
let serial = 0;
function record(spec, data, extra = {}) {
  serial += 1;
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: `ui_responsive${String(serial).padStart(7, "0")}`,
    sessionKey: "agent:main:aa:gallery-responsive",
    projectId: null,
    title: "A card",
    spec: Array.isArray(spec) ? { version: "v0.9.1", root: "root", components: spec } : spec,
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    updatedAt: "2026-10-09T00:00:00.000Z",
    answeredEntryId: null,
    ...extra,
  };
}
/** The fixtures' pictures are placeholders on images.example.com, which draw nothing in a browser: real ones stand in. */
function withPictures(data) {
  let n = 0;
  return JSON.parse(JSON.stringify(data), (_key, value) => (typeof value === "string" && value.startsWith("https://images.example.com/") ? pic(n++) : value));
}
function fixture(name) {
  const f = JSON.parse(readFileSync(path.join(fixtures, `${name}.json`), "utf8"));
  const e = f.expected;
  return record(e.spec, withPictures(e.data), { title: e.title ?? name, recipe: { name: f.input.name }, finalActions: e.finalActions ?? [], wait: e.wait ?? false });
}

const operator = live.ui_zxofcxsg2jnceff4pbu4;
const pics = (operator?.data?.hotels ?? operator?.data?.pictured ?? Object.values(operator?.data ?? {}).find(Array.isArray) ?? []).map((h) => h.image).filter(Boolean);
const pic = (i) => pics[i % Math.max(pics.length, 1)] ?? "https://images.example.com/none.jpg";
const LONG =
  "A quiet farmhouse on the edge of the village, with a shaded courtyard, a small pool and rooms that open onto the fields. Breakfast is served late, and the square with its two cafés is a five-minute walk.";
const LONG2 =
  "The harbour hotel is the easy choice without a car: the ferry, the buses and a dozen restaurants are at the door, and the rooms at the back look over the bay rather than the road.";

const composed = {
  // A Row of a feature picture after its text (the picture should still lead on a phone).
  "picture-after": record(
    [
      { id: "root", component: "Card", child: "row" },
      { id: "row", component: "Row", align: "center", children: ["text", "pic"] },
      { id: "text", component: "Column", children: ["name", "about"] },
      { id: "name", component: "Text", variant: "h4", text: "Ta' Cenc Hotel & Spa" },
      { id: "about", component: "Text", text: LONG },
      { id: "pic", component: "Image", url: pic(1), description: "The hotel's pool", variant: "largeFeature" },
    ],
    {},
    { title: "A picture after its text" },
  ),
  // A Row of two text columns, weighted as agents write them.
  "two-columns": record(
    [
      { id: "root", component: "Card", child: "row" },
      { id: "row", component: "Row", children: ["left", "right"] },
      { id: "left", component: "Column", weight: 1, children: ["left-head", "left-body"] },
      { id: "left-head", component: "Text", variant: "h4", text: "Staying in the country" },
      { id: "left-body", component: "Text", text: LONG },
      { id: "right", component: "Column", weight: 1, children: ["right-head", "right-body"] },
      { id: "right-head", component: "Text", variant: "h4", text: "Staying by the harbour" },
      { id: "right-body", component: "Text", text: LONG2 },
    ],
    {},
    { title: "Two text columns" },
  ),
  // Small picture tiles: a picture and a short label each, which stay two-up on a phone (layout-3's rule).
  "small-tiles": record(
    [
      { id: "root", component: "Grid", columns: 2, children: { componentId: "tile", path: "/tiles" } },
      { id: "tile", component: "Card", child: "tile-body" },
      { id: "tile-body", component: "Column", children: ["tile-pic", "tile-name", "tile-price"] },
      { id: "tile-pic", component: "Image", url: { path: "image" }, description: { path: "name" }, variant: "mediumFeature" },
      { id: "tile-name", component: "Text", variant: "h4", text: { path: "name" } },
      { id: "tile-price", component: "Text", variant: "caption", text: { path: "price" } },
    ],
    {
      tiles: [
        { name: "Santa Lucia", price: "From €140", image: pic(0) },
        { name: "The Segond", price: "From €120", image: pic(1) },
        { name: "Pietro", price: "From €180", image: pic(2) },
        { name: "Ta' Cenc", price: "From €210", image: pic(3) },
      ],
    },
    { title: "Small picture tiles" },
  ),
  // A FactList with room for two columns at a wide reply, with long values, an icon, a tone and booleans.
  "facts-wide": record(
    [
      { id: "root", component: "Card", child: "body" },
      { id: "body", component: "Column", children: ["head", "facts"] },
      { id: "head", component: "Text", variant: "h3", text: "Dar ta' Betta" },
      {
        id: "facts",
        component: "FactList",
        columns: 2,
        facts: [
          { label: "Style", value: "5-star · 74 rooms" },
          { label: "On site", value: "Spa · three restaurants · two pools" },
          { label: "Best for", value: "A slow weekend with a long lunch and nowhere to drive to" },
          { label: "Check-in", value: "From 15:00", icon: "clock" },
          { label: "Parking", value: true },
          { label: "Pets", value: false },
          { label: "Rating", value: "4.7 of 5", tone: "success" },
          { label: "Know before going", value: "Coin-operated air conditioning" },
        ],
      },
    ],
    {},
    { title: "Facts with room for two columns" },
  ),
  // A heading and its badge in a Row, on a top-level card and on a row card in a List.
  "heading-badge": record(
    [
      { id: "root", component: "Column", children: ["card", "list"] },
      { id: "card", component: "Card", child: "card-head" },
      { id: "card-head", component: "Row", justify: "spaceBetween", align: "center", children: ["card-name", "card-badge"] },
      { id: "card-name", component: "Text", variant: "h4", text: "Kempinski Hotel San Lawrenz Resort & Spa" },
      { id: "card-badge", component: "Badge", label: "Nature escape", tone: "brand" },
      { id: "list", component: "List", direction: "vertical", children: ["row-card"] },
      { id: "row-card", component: "Card", child: "row-body" },
      { id: "row-body", component: "Column", children: ["row-head", "row-area"] },
      { id: "row-head", component: "Row", justify: "spaceBetween", align: "center", children: ["row-name", "row-badge"] },
      { id: "row-name", component: "Text", variant: "h4", text: "Kempinski Hotel San Lawrenz Resort & Spa" },
      { id: "row-badge", component: "Badge", label: "Harbour views", tone: "info" },
      { id: "row-area", component: "Text", variant: "caption", text: "Mġarr · by the ferry" },
    ],
    {},
    { title: "A heading and its badge" },
  ),
};

const cases = [
  live.ui_zxofcxsg2jnceff4pbu4 && { id: "operator", label: "the operator's booking-style rows (chat bc30294b)", record: open(live.ui_zxofcxsg2jnceff4pbu4) },
  live.ui_wozbeotdbb4mr7i53tg3 && { id: "operator-grid", label: "a grid of hotel tiles with text (chat bc30294b)", record: open(live.ui_wozbeotdbb4mr7i53tg3) },
  live.ui_oflgynspubknuxfdaeuy && { id: "atlas", label: "the accommodation reference: Stay Atlas (chat 27907325)", record: open(live.ui_oflgynspubknuxfdaeuy) },
  live.ui_n4knjcnehnuypkhkfmrd && { id: "gozo-stays", label: "the accommodation reference: Gozo stays (chat 27907325)", record: open(live.ui_n4knjcnehnuypkhkfmrd) },
  { id: "valletta-tiles", label: "layout-3's picture tiles with descriptions (live-check-2 turn 1)", record: open(check2.ui_gnojzcyj2rjxidkfvclj.card) },
  ...Object.entries(composed).map(([id, rec]) => ({ id, label: rec.title, record: rec })),
  { id: "hotels-strip", label: "list rows with a thumbnail and a strip (picture-tiles.strip)", record: fixture("picture-tiles.strip") },
  { id: "hotels-rows", label: "list rows without pictures (picture-tiles.to-read)", record: fixture("picture-tiles.to-read") },
  { id: "restaurants-rows", label: "list rows (rows-that-open.restaurants-to-read)", record: fixture("rows-that-open.restaurants-to-read") },
  { id: "detail", label: "the detail card's facts (one-thing.demo)", record: fixture("one-thing.demo") },
  { id: "compare", label: "the compare table (spec-table.demo)", record: fixture("spec-table.demo") },
  { id: "flights", label: "the flights grid (route-rows.to-read)", record: fixture("route-rows.to-read") },
  { id: "stats", label: "stat tiles (figures.demo)", record: fixture("figures.demo") },
  { id: "cooking", label: "the cooking card's time tiles (method-card.demo)", record: fixture("method-card.demo") },
  { id: "steps", label: "numbered steps (checklist.numbered)", record: fixture("checklist.numbered") },
].filter(Boolean);
const shot = only ? cases.filter((c) => only.includes(c.id)) : cases;
writeFileSync(path.join(here, "responsive-cases.json"), JSON.stringify(cases));

// ── The shots ────────────────────────────────────────────────────────────────────────────────────────────────────
const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { base, widths: {} };
for (const width of widths) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  await page.goto(`${base}/dev-cards/gallery-responsive.html${only ? `?only=${only.join(",")}` : ""}`, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
  // Pictures from the hotels' own sites: scroll each into view so the lazy ones load, then settle.
  for (const c of shot) {
    await page.locator(`[data-section="${c.id}"]`).scrollIntoViewIfNeeded();
    await page.locator(`[data-section="${c.id}"]`).evaluate(async (e) => {
      await Promise.all([...e.querySelectorAll("img")].map((img) => (img.complete ? null : new Promise((res) => { img.onload = img.onerror = res; setTimeout(res, 5000); }))));
    });
  }
  await page.waitForTimeout(800);
  const r = (result.widths[width] = { errors, cases: {} });
  for (const c of shot) {
    const section = page.locator(`[data-section="${c.id}"]`);
    await section.screenshot({ path: path.join(out, `${c.id}-${width}.png`) });
    r.cases[c.id] = await section.locator('[data-ui-cards="mount"]').evaluate(measureMount);
  }
  await context.close();
}
await browser.close();
writeFileSync(path.join(out, only ? `result-${only.join("_")}.json` : "result.json"), JSON.stringify(result, null, 1));

// A short summary per case and width, for the report.
for (const c of shot) {
  const line = widths.map((w) => {
    const m = result.widths[w].cases[c.id];
    const pics = m.pictures.map((p) => `${p.stacked ? "above" : "beside"}:${p.figure.w}/${p.text?.w ?? "-"}`).join(" ");
    const facts = m.facts.filter((f) => f.width > 0).map((f) => `${f.columns}c Δ${Math.max(0, ...f.pairs.map((p) => Math.abs(p.baselineDelta ?? 0)))}`).join(" ");
    const heads = m.heads.map((h) => `${h.badgeUnder ? "under" : "beside"}:${h.headingWidth}/${h.headingLines}`).join(" ");
    const grids = m.grids.map((g) => `${g.columns}x${g.cells[0] ?? 0}`).join(" ");
    return `${w}: pics[${pics}] facts[${facts}] thin ${m.thin.length} heads[${heads}] grids[${grids}]`;
  });
  console.log(`${c.id}\n  ${line.join("\n  ")}`);
}
