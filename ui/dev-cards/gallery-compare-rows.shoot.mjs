/**
 * Shots and measurements of the compare-rows gallery (gallery-compare-rows.tsx): the compare recipe whose rows come
 * from the data, beside the demo's compare (private-repo/1p/plans/ui-cards/, `.cmp`) and beside the recipe
 * as `main` shipped it (its five rows fixed components), at 1280 and 390 wide, light and dark. Run vite from `ui/` on a
 * free port first (`VITE_NO_HTTPS=1 npx vite --port 3481 --strictPort --host 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-compare-rows.shoot.mjs http://127.0.0.1:3481 <out dir> <main's compare.json> [widths] [themes]
 *
 * `main's compare.json` is `git show main:runtime/assets/ui-cards/recipes/spec-table.json` saved to a file; it is handed
 * to the gallery as `window.__COMPARE_MAIN` and drawn as the `before` case. Writes `measure.json` (the table read from
 * the boxes and computed styles: the head's pictures and names, every row's hairline, label and cells, the pitch from
 * row to row, the Choose buttons; demo, before and after side by side, and the pixels of before against after), the
 * demo's section and the gallery's cases as PNGs, and pairs. Chrome is the keyring-free launch the repo requires
 * (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] ?? "http://127.0.0.1:3481";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/compare-rows/gallery");
const MAIN = process.argv[4] ? JSON.parse(readFileSync(path.resolve(process.argv[4]), "utf8")) : null;
const WIDTHS = (process.argv[5] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[6] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs in the page: boxes, type and colour, rounded to a hundredth. */
const PROBE = () => {
  const round = (n) => Math.round(n * 100) / 100;
  window.__round = round;
  window.__box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height), right: round(r.right), bottom: round(r.bottom) };
  };
  window.__style = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight, color: cs.color };
  };
  /** The box of the glyphs of an element's words: its text nodes, never the block a paragraph inside it spans. */
  window.__glyphs = (el) => {
    if (!el) return null;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const boxes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.data.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      boxes.push(range.getBoundingClientRect());
    }
    if (!boxes.length) return null;
    const left = Math.min(...boxes.map((b) => b.left));
    const top = Math.min(...boxes.map((b) => b.top));
    const right = Math.max(...boxes.map((b) => b.right));
    const bottom = Math.max(...boxes.map((b) => b.bottom));
    return { x: round(left), y: round(top), w: round(right - left), h: round(bottom - top), bottom: round(bottom) };
  };
  /** A table read the same way from the demo and from a card: `rows` are the spec rows, top to bottom. */
  window.__table = ({ top, head, rows, buttons }) => {
    const rel = (box) => (box ? { x: round(box.x - top.x), y: round(box.y - top.y), w: box.w, h: box.h } : null);
    const out = {
      width: top.w,
      head: head.map((column) => ({ picture: rel(column.picture), pictureRadius: column.radius, name: rel(column.name), nameStyle: column.nameStyle })),
      rows: rows.map((row) => ({
        hairline: round(row.hairline - top.y),
        hairlineColour: row.hairlineColour,
        label: { text: row.label.text, at: rel(row.label.box), style: row.label.style },
        cells: row.cells.map((cell) => ({ text: cell.text, best: cell.best, at: rel(cell.box), style: cell.style })),
        labelBelowHairline: row.label.box ? round(row.label.box.y - row.hairline) : null,
      })),
      buttons: buttons.map((button) => ({ text: button.text, at: rel(button.box), style: button.style })),
    };
    out.pitch = out.rows.slice(1).map((row, index) => round(row.hairline - out.rows[index].hairline));
    out.headToFirstHairline = out.rows[0] && out.head[0]?.name ? round(out.rows[0].hairline - (out.head[0].name.y + out.head[0].name.h)) : null;
    out.lastHairlineToButtons = buttons[0] && rows.length ? round(buttons[0].box.y - top.y - out.rows[out.rows.length - 1].hairline) : null;
    return out;
  };
};

/** The demo's compare table. */
const demoTable = () => {
  const table = document.querySelector("section.turn#compare .cmp");
  const ths = [...table.querySelectorAll("thead th")].slice(1);
  const trs = [...table.querySelectorAll("tbody tr")];
  const cell = (td) => {
    const text = td.textContent.trim();
    return { text, best: td.classList.contains("best"), box: window.__glyphs(td.firstChild ? td : null), style: window.__style(td) };
  };
  return window.__table({
    top: window.__box(table),
    head: ths.map((th) => {
      const picture = th.querySelector(".col-pic");
      const name = th.querySelector(".colhead > div:last-child");
      return { picture: window.__box(picture), radius: getComputedStyle(picture).borderTopLeftRadius, name: window.__glyphs(name), nameStyle: window.__style(name) };
    }),
    rows: trs.slice(0, -1).map((tr) => {
      const tds = [...tr.querySelectorAll("td")];
      return {
        hairline: window.__box(tds[0]).y,
        hairlineColour: getComputedStyle(tds[0]).borderTopColor,
        label: cell(tds[0]),
        cells: tds.slice(1).map(cell),
      };
    }),
    buttons: [...trs[trs.length - 1].querySelectorAll(".btn")].map((button) => ({ text: button.textContent, box: window.__box(button), style: window.__style(button) })),
  });
};

/** A gallery case's table: the List of the head, the rows (each its own item, or a List of them drawn from the data) and the pick. */
const galleryTable = (section) => {
  const scope = document.querySelector(`[data-section="${section}"]`);
  const table = scope.querySelector(".uc-list");
  const items = [...table.children];
  const headRow = items[0].querySelector(":scope > .uc-row");
  const rowItems = [];
  for (const item of items.slice(1)) {
    const nested = item.querySelector(":scope > .uc-list");
    if (nested) [...nested.children].forEach((li, index) => rowItems.push({ li, hair: index === 0 ? item : li }));
    else if (item.querySelector(":scope > .uc-row")) rowItems.push({ li: item, hair: item });
  }
  const pick = items.find((item) => item.querySelector(":scope > .uc-choices-wrap"));
  const text = (el) => ({ text: el.textContent.trim(), best: el.getAttribute("data-tone") === "success", box: window.__glyphs(el), style: window.__style(el) });
  return {
    ...window.__table({
      top: window.__box(table),
      head: [...headRow.children].slice(1).map((column) => {
        const picture = column.querySelector(".uc-img-box");
        const name = column.querySelector('.uc-text[data-variant="h5"]');
        return { picture: window.__box(picture), radius: picture ? getComputedStyle(picture).borderTopLeftRadius : null, name: window.__glyphs(name), nameStyle: window.__style(name) };
      }),
      rows: rowItems.map(({ li, hair }) => {
        const texts = [...li.querySelector(":scope > .uc-row").children].filter((el) => el.textContent.trim());
        return { hairline: window.__box(hair).y, hairlineColour: getComputedStyle(hair).borderTopColor, label: text(texts[0]), cells: texts.slice(1).map(text) };
      }),
      buttons: pick ? [...pick.querySelectorAll(".uc-btn")].map((button) => ({ text: button.textContent, box: window.__box(button), style: window.__style(button) })) : [],
    }),
    rowCount: rowItems.length,
    mount: window.__box(scope.querySelector('[data-ui-cards="mount"]')),
  };
};

/** Pixels of two PNGs (data URIs) of the same size, compared in a canvas: how many differ, and by how much at most. */
const comparePixels = async ([a, b]) => {
  const load = (src) =>
    new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = src;
    });
  const [left, right] = await Promise.all([load(a), load(b)]);
  if (left.width !== right.width || left.height !== right.height) return { sameSize: false, left: [left.width, left.height], right: [right.width, right.height] };
  const read = (image) => {
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, image.width, image.height).data;
  };
  const [p, q] = [read(left), read(right)];
  let differ = 0;
  let most = 0;
  for (let i = 0; i < p.length; i += 4) {
    const delta = Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2]), Math.abs(p[i + 3] - q[i + 3]));
    if (delta > 0) differ += 1;
    most = Math.max(most, delta);
  }
  return { sameSize: true, size: [left.width, left.height], pixels: p.length / 4, differ, most };
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, demo: DEMO, runs: {} };
const uri = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    const key = `${width}-${theme}`;
    const run = (result.runs[key] = { demo: null, gallery: {} });

    const demoContext = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
    const demo = await demoContext.newPage();
    await demo.goto(DEMO, { waitUntil: "networkidle" });
    await demo.waitForSelector("section.turn#compare .cmp", { timeout: 30000 });
    await demo.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await demo.evaluate(PROBE);
    await sleep(800);
    run.demo = await demo.evaluate(demoTable);
    const section = demo.locator("section.turn#compare");
    await section.scrollIntoViewIfNeeded();
    await sleep(300);
    await section.screenshot({ path: path.join(OUT, `demo-compare-${key}.png`) });
    await demoContext.close();

    const context = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
    if (MAIN) await context.addInitScript((recipe) => (window.__COMPARE_MAIN = recipe), MAIN);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
    page.on("response", (response) => response.status() >= 400 && errors.push(`${response.status()} ${response.url()}`));
    await page.goto(`${BASE}/dev-cards/gallery-compare-rows.html?theme=${theme}`, { waitUntil: "networkidle" });
    await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
    await page.evaluate(PROBE);
    await sleep(600);
    const sections = await page.locator("[data-section]").evaluateAll((all) => all.map((el) => el.getAttribute("data-section")));
    for (const id of sections) {
      const reply = page.locator(`[data-section="${id}"] [data-reply]`);
      await reply.scrollIntoViewIfNeeded();
      // The case's pictures (lazy, so loaded once in view) before anything is read or shot.
      await page.waitForFunction((at) => [...document.querySelectorAll(`[data-section="${at}"] img`)].every((image) => image.complete && image.naturalWidth > 0), id, { timeout: 30000 });
      await sleep(300);
      run.gallery[id] = await page.evaluate(galleryTable, id);
      await reply.screenshot({ path: path.join(OUT, `gallery-${id}-${key}.png`) });
    }
    run.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    // Before against after, pixel by pixel: the recipe as main shipped it and the recipe filled with the same cars,
    // each alone on the page (a case lower down sits at a fraction of a pixel and rasterises a little differently).
    if (sections.includes("before")) {
      for (const id of ["before", "demo"]) {
        await page.goto(`${BASE}/dev-cards/gallery-compare-rows.html?theme=${theme}&only=${id}`, { waitUntil: "networkidle" });
        await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
        await page.waitForFunction(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0), null, { timeout: 30000 });
        await sleep(400);
        await page.locator(`[data-section="${id}"] [data-reply]`).screenshot({ path: path.join(OUT, `alone-${id}-${key}.png`) });
      }
      run.beforeAfterPixels = await page.evaluate(comparePixels, [uri(path.join(OUT, `alone-before-${key}.png`)), uri(path.join(OUT, `alone-demo-${key}.png`))]);
    }
    run.errors = errors;
    await context.close();
  }
}

// Pairs: the demo's section beside the gallery's demo case, and before beside after, at each width and theme.
const pairPage = await browser.newPage({ viewport: { width: 3000, height: 2400 }, deviceScaleFactor: 1 });
for (const key of Object.keys(result.runs)) {
  for (const [left, right, name] of [
    [`demo-compare-${key}.png`, `gallery-demo-${key}.png`, `pair-demo-${key}.png`],
    [`alone-before-${key}.png`, `alone-demo-${key}.png`, `pair-before-after-${key}.png`],
    [`gallery-demo-${key}.png`, `gallery-eight-${key}.png`, `pair-five-eight-${key}.png`],
  ]) {
    if (!existsSync(path.join(OUT, left)) || !existsSync(path.join(OUT, right))) continue;
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#e9e9ee;font:600 13px Inter,system-ui,sans-serif;color:#333}.w{display:inline-flex;gap:16px;padding:16px;align-items:flex-start}.c{background:#fff;padding:10px;border-radius:8px}.c p{margin:0 0 8px}img{display:block;max-width:none}</style><div class="w"><div class="c"><p>${left}</p><img src="${uri(path.join(OUT, left))}"></div><div class="c"><p>${right}</p><img src="${uri(path.join(OUT, right))}"></div></div>`;
    await pairPage.setContent(html);
    await sleep(150);
    await pairPage.locator(".w").screenshot({ path: path.join(OUT, name) });
  }
}
await browser.close();
result.endedAt = new Date().toISOString();
writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
console.log(
  JSON.stringify(
    Object.fromEntries(Object.entries(result.runs).map(([key, run]) => [key, { errors: run.errors, scrollWidth: run.scrollWidth, rows: Object.fromEntries(Object.entries(run.gallery).map(([id, table]) => [id, table.rowCount])), beforeAfterPixels: run.beforeAfterPixels }])),
  ),
);
