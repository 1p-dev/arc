/**
 * Shots and measurements of the table gallery (gallery-table.tsx) beside the demo's compare table, the nearest kin of a
 * Table in the reference page (private-repo/1p/plans/ui-cards/, `.cmp`: its cells, hairlines and head), at
 * 1280 and 390 wide, light and dark. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3437 --strictPort --host 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-table.shoot.mjs http://127.0.0.1:3437 .local/cards-shots/table/gallery [widths] [themes]
 *
 * Writes `measure.json` (per width and theme: the demo's compare cells and the gallery's tables, read from the computed
 * styles and the boxes; whether each table drew as columns or stacked; the page's overflow; any page error), the demo's
 * compare section and each gallery section as PNGs, and pairs of the demo's compare beside the league and the
 * statement. The demo loads React, htm and Motion from CDNs; pictures under images.example.com are the parity lane's
 * drawings. Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] ?? "http://127.0.0.1:3437";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/table/gallery");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const PICTURES = process.env.CARDS_PICTURES ?? path.resolve(here, "../../.local/cards-shots/parity/pictures");
const SECTIONS = ["league", "statement", "scores"];
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const servePictures = (context) =>
  context.route("https://images.example.com/**", (route) => {
    const file = path.join(PICTURES, path.basename(new URL(route.request().url()).pathname));
    return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
  });

/** Runs in the page: a cell's type, padding and rule, rounded to a hundredth. */
const PROBE = () => {
  const round = (n) => Math.round(n * 100) / 100;
  window.__cell = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      w: round(r.width),
      h: round(r.height),
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight,
      color: cs.color,
      padding: `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`,
      borderTop: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
      textAlign: cs.textAlign,
      numeric: cs.fontVariantNumeric,
    };
  };
};

/** The demo's compare table: a head cell, a label cell and a value cell of its second row, and the table's box. */
const demoCompare = () => {
  const table = document.querySelector("section.turn#compare .cmp");
  const row = table.querySelectorAll("tbody tr")[1];
  return {
    table: window.__cell(table),
    head: window.__cell(table.querySelector("thead th:nth-child(2)")),
    label: window.__cell(row.querySelector("td:first-child")),
    value: window.__cell(row.querySelector("td:nth-child(2)")),
    rowHeight: Math.round(row.getBoundingClientRect().height * 100) / 100,
  };
};

/** A gallery table: how it drew (columns or stacked), its room and width, a head cell, a name cell, a figure, the caption. */
const galleryTable = (section) => {
  const scope = document.querySelector(`[data-section="${section}"]`);
  const box = scope?.querySelector(".uc-table");
  if (!box) return null;
  const table = box.querySelector("table");
  const rows = [...table.querySelectorAll("tbody tr")];
  const second = rows[1] ?? rows[0];
  const lead = second.querySelectorAll("td[data-lead]");
  const figure = second.querySelector('td[data-align="end"]:not([data-lead])');
  const reply = scope.querySelector("[data-reply] p");
  return {
    layout: box.getAttribute("data-layout") ?? "columns",
    room: box.clientWidth,
    tableWidth: table.offsetWidth,
    scrolls: box.scrollWidth > box.clientWidth,
    rows: rows.length,
    leftEdge: Math.round((table.getBoundingClientRect().left - (reply?.getBoundingClientRect().left ?? 0)) * 100) / 100,
    head: window.__cell(table.querySelector("thead th:nth-child(2)")),
    name: window.__cell(lead[lead.length - 1]),
    figure: window.__cell(figure),
    caption: window.__cell(table.querySelector("caption")),
    rowHeight: Math.round(second.getBoundingClientRect().height * 100) / 100,
    labels: [...second.querySelectorAll(".uc-table-label")].map((label) => label.textContent),
    texts: [...second.querySelectorAll("td")].map((td) => td.textContent),
    pills: [...table.querySelectorAll(".uc-badge")].map((pill) => [pill.textContent, pill.getAttribute("data-tone"), Math.round(pill.getBoundingClientRect().height * 100) / 100]),
    marks: [...table.querySelectorAll(".uc-mark")].slice(0, 2).map((mark) => [mark.textContent, Math.round(mark.getBoundingClientRect().width * 100) / 100]),
  };
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, demo: DEMO, runs: {} };

try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const key = `${width}-${theme}`;
      const run = (result.runs[key] = { demo: null, gallery: {} });

      // The demo's compare table.
      const demoContext = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
      await servePictures(demoContext);
      const demo = await demoContext.newPage();
      try {
        await demo.goto(DEMO, { waitUntil: "networkidle", timeout: 45000 });
        await demo.waitForSelector("section.turn#compare .cmp", { timeout: 30000 });
        await demo.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await demo.evaluate(PROBE);
        await sleep(600);
        run.demo = await demo.evaluate(demoCompare);
        const section = demo.locator("section.turn#compare");
        await section.scrollIntoViewIfNeeded();
        await sleep(200);
        await section.screenshot({ path: path.join(OUT, `demo-compare-${key}.png`) });
      } catch (error) {
        run.demo = { error: String(error).slice(0, 300) };
      }
      await demoContext.close();

      // The gallery.
      const context = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
      await servePictures(context);
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
      page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
      await page.goto(`${BASE}/dev-cards/gallery-table.html?theme=${theme}`, { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
      await page.evaluate(PROBE);
      await sleep(500);
      for (const section of SECTIONS) {
        run.gallery[section] = await page.evaluate(galleryTable, section);
        const locator = page.locator(`[data-section="${section}"]`);
        await locator.scrollIntoViewIfNeeded();
        await sleep(150);
        await locator.screenshot({ path: path.join(OUT, `${section}-${key}.png`) });
      }
      run.overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      run.diagnostics = await page.evaluate(() => document.querySelectorAll('[data-ui-cards="diagnostics"], [role="alert"]').length);
      run.errors = errors;
      await context.close();
    }
  }

  // Pairs: the demo's compare beside the league and the statement, at each width and theme.
  const pairPage = await browser.newPage({ viewport: { width: 3000, height: 2400 }, deviceScaleFactor: 1 });
  const uri = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;
  for (const key of Object.keys(result.runs)) {
    for (const section of ["league", "statement"]) {
      const left = path.join(OUT, `demo-compare-${key}.png`);
      const right = path.join(OUT, `${section}-${key}.png`);
      if (!existsSync(left) || !existsSync(right)) continue;
      const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#e9e9ee;font:600 13px Inter,system-ui,sans-serif;color:#333}.w{display:inline-flex;gap:16px;padding:16px;align-items:flex-start}.c{background:#fff;padding:10px;border-radius:8px}.c p{margin:0 0 8px}img{display:block;max-width:none}</style><div class="w"><div class="c"><p>demo · compare · ${key}</p><img src="${uri(left)}"></div><div class="c"><p>gallery · ${section} · ${key}</p><img src="${uri(right)}"></div></div>`;
      await pairPage.setContent(html);
      await sleep(150);
      await pairPage.locator(".w").screenshot({ path: path.join(OUT, `pair-${section}-${key}.png`) });
    }
  }
} finally {
  await browser.close();
}
result.endedAt = new Date().toISOString();
writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
console.log(
  JSON.stringify(
    Object.fromEntries(
      Object.entries(result.runs).map(([key, run]) => [
        key,
        { errors: run.errors, overflow: run.overflow, diagnostics: run.diagnostics, layouts: Object.fromEntries(Object.entries(run.gallery).map(([id, t]) => [id, t && `${t.layout} ${t.tableWidth}/${t.room}`])) },
      ]),
    ),
  ),
);
