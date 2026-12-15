/**
 * Shots and measurements of the canon-4b gallery (gallery-canon-4b.tsx) beside the demo it is measured against
 * (private-repo/1p/plans/ui-cards/): the flights' airline mark (`.airline` against Mark), the question's
 * cards with no footer (`#choice` against the question recipe's one tap), the compare's Choose under each column
 * (`.cmp` against `layout: "columns"`) and a place's details opened under its row (`.more` against `detail`), at
 * 1280 and 390 wide, light and dark. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3427 --strictPort --host 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-canon-4b.shoot.mjs http://127.0.0.1:3427 .local/cards-shots/canon-4b/gallery [widths] [themes]
 *
 * Writes `measure.json` (every size, gap, weight and colour read from the computed styles and the boxes, demo and
 * gallery side by side, each gallery number beside the demo's), the demo's sections and the gallery's sections as
 * PNGs, and pairs of the two. The demo loads React, htm and Motion from CDNs; its pictures and the gallery's
 * (images.example.com) are the parity lane's drawings of the demo's own. Chrome is the keyring-free launch the repo
 * requires (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] ?? "http://127.0.0.1:3427";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/canon-4b/gallery");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const PICTURES = process.env.CARDS_PICTURES ?? path.resolve(here, "../../.local/cards-shots/parity/pictures");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The pairs: a demo section, the gallery section set beside it, and what the pair is named. */
const PAIRS = [
  ["flights", "flights", "flights"],
  ["choice", "question", "question"],
  ["choice", "question-answered", "question-answered"],
  ["compare", "compare", "compare"],
  ["compare", "compare-answered", "compare-answered"],
  ["places", "places-open", "places-open"],
];

/** Runs in the page: boxes, type and colour of elements, rounded to a hundredth. */
const PROBE = () => {
  const round = (n) => Math.round(n * 100) / 100;
  window.__box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height), right: round(r.right), bottom: round(r.bottom) };
  };
  window.__probe = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      box: window.__box(el),
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight,
      color: cs.color,
      background: cs.backgroundColor,
      radius: cs.borderTopLeftRadius,
      shadow: cs.boxShadow,
      padding: cs.padding,
      gap: cs.columnGap,
    };
  };
  /** The box of the text run that holds `text` under `root`, glyphs only. */
  window.__text = (root, text) => {
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      return window.__box(range);
    }
    return null;
  };
  window.__rel = (inner, outer) => (inner && outer ? { dx: round(inner.x - outer.x), dy: round(inner.y - outer.y) } : null);
};

const servePictures = (context) =>
  context.route("https://images.example.com/**", (route) => {
    const file = path.join(PICTURES, path.basename(new URL(route.request().url()).pathname));
    return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
  });

/** The demo's flight rows: the airline square, and where the route starts, each from its row's box. */
const demoFlights = () =>
  [...document.querySelectorAll("section.turn#flights .flight")].map((row) => {
    const airline = row.querySelector(".airline");
    const leg = row.querySelector(".leg");
    const rowBox = window.__box(row);
    const a = window.__probe(airline);
    const legBox = window.__box(leg);
    return {
      row: rowBox,
      airline: a,
      airlineFromRow: window.__rel(a?.box, rowBox),
      airlineMidMinusRowMid: a ? Math.round((a.box.y + a.box.h / 2 - (rowBox.y + rowBox.h / 2)) * 100) / 100 : null,
      code: window.__text(airline, airline?.textContent ?? ""),
      legFromRow: window.__rel(legBox, rowBox),
    };
  });

/** The gallery's flight rows: the Mark, and where the Route starts, each from its row's box (the choice). */
const galleryFlights = () =>
  [...document.querySelectorAll('[data-section="flights"] .uc-choice')].map((row) => {
    const mark = row.querySelector(".uc-mark");
    const route = row.querySelector(".uc-route");
    const rowBox = window.__box(row);
    const m = window.__probe(mark);
    const mainBox = window.__box(mark?.nextElementSibling);
    return {
      row: rowBox,
      airline: m,
      airlineFromRow: window.__rel(m?.box, rowBox),
      airlineMidMinusMainMid: m && mainBox ? Math.round((m.box.y + m.box.h / 2 - (mainBox.y + mainBox.h / 2)) * 100) / 100 : null,
      code: window.__text(mark, mark?.textContent ?? ""),
      legFromRow: window.__rel(window.__box(route), rowBox),
    };
  });

/** The demo's question: its cards, and what lies under the last one before the card's edge (no footer). */
const demoQuestion = () => {
  const shell = document.querySelector("section.turn#choice .card");
  const cards = [...shell.querySelectorAll(".choice")].map((card) => window.__probe(card));
  const shellBox = window.__box(shell);
  return {
    shell: shellBox,
    cards,
    gapCards: cards.length > 1 ? Math.round((cards[1].box.x - cards[0].box.right) * 100) / 100 : null,
    lastCardToEdge: Math.round((shellBox.bottom - cards[cards.length - 1].box.bottom) * 100) / 100,
    headToCards: Math.round((cards[0].box.y - window.__box(shell.querySelector(".card-head")).bottom) * 100) / 100,
    footer: Boolean(shell.querySelector(".form-foot")),
  };
};

/** The gallery's question: the same, in the frame. */
const galleryQuestion = (section) => {
  const frame = document.querySelector(`[data-section="${section}"] [data-ui-cards="mount"]`);
  const cards = [...frame.querySelectorAll(".uc-choice")].map((card) => window.__probe(card));
  const frameBox = window.__box(frame);
  return {
    shell: frameBox,
    cards,
    gapCards: cards.length > 1 ? Math.round((cards[1].box.x - cards[0].box.right) * 100) / 100 : null,
    lastCardToEdge: Math.round((frameBox.bottom - cards[cards.length - 1].box.bottom) * 100) / 100,
    headToCards: Math.round((cards[0].box.y - window.__box(frame.querySelector('[data-ui-cards="head"]')).bottom) * 100) / 100,
    footer: Boolean(frame.querySelector(".uc-foot")),
  };
};

/** The demo's compare: each column's last value cell and its Choose, and the row of buttons under the hairline. */
const demoCompare = () => {
  const table = document.querySelector("section.turn#compare .cmp");
  const rows = [...table.querySelectorAll("tbody tr")];
  const last = rows[rows.length - 1];
  const before = rows[rows.length - 2];
  const values = [...before.querySelectorAll("td")].slice(1).map((td) => window.__text(td, td.textContent.trim()));
  const buttons = [...last.querySelectorAll(".btn")].map((button) => window.__probe(button));
  const hairline = window.__box(last.querySelector("td")).y;
  return {
    buttons,
    valueX: values.map((value) => value?.x ?? null),
    buttonMinusValueX: buttons.map((button, index) => (values[index] ? Math.round((button.box.x - values[index].x) * 100) / 100 : null)),
    hairlineToButton: Math.round((buttons[0].box.y - hairline) * 100) / 100,
    label: buttons.map((button, index) => last.querySelectorAll(".btn")[index].textContent),
  };
};

/** The gallery's compare: the same, the buttons under the table's columns. */
const galleryCompare = (section) => {
  const scope = document.querySelector(`[data-section="${section}"]`);
  const list = scope.querySelector(".uc-list");
  const items = [...list.children];
  const last = items[items.length - 1];
  const before = items[items.length - 2];
  const values = [...before.querySelectorAll(".uc-row > .uc-text")].slice(1).map((cell) => window.__text(cell, cell.textContent.trim()));
  const buttons = [...last.querySelectorAll(".uc-btn")].map((button) => window.__probe(button));
  return {
    buttons,
    valueX: values.map((value) => value?.x ?? null),
    buttonMinusValueX: buttons.map((button, index) => (values[index] ? Math.round((button.box.x - values[index].x) * 100) / 100 : null)),
    hairlineToButton: buttons[0] ? Math.round((buttons[0].box.y - window.__box(last).y) * 100) / 100 : null,
    label: [...last.querySelectorAll(".uc-btn")].map((button) => `${button.textContent} (${button.getAttribute("aria-label")})`),
  };
};

/** The demo's places with its first row opened: where its `.more` sits from the row's words, its line and its buttons. */
const demoPlaces = () => {
  const row = document.querySelector("section.turn#places .row");
  const more = row.querySelector(".more");
  const inner = more?.querySelector(".more-inner");
  const name = window.__text(row.querySelector(".name"), row.querySelector(".name").textContent);
  const hoursEl = inner?.querySelector("span");
  const hours = hoursEl ? window.__text(hoursEl, hoursEl.textContent) : null;
  const buttons = inner ? [...inner.querySelectorAll(".btn")].map((button) => window.__probe(button)) : [];
  const above = window.__box(row.querySelector(".main > .line:last-of-type"));
  return {
    row: window.__box(row),
    more: window.__box(more),
    innerPadTop: inner ? getComputedStyle(inner).paddingTop : null,
    hoursMinusNameX: hours && name ? Math.round((hours.x - name.x) * 100) / 100 : null,
    hours: hoursEl ? window.__probe(hoursEl) : null,
    lineAboveToHours: hours && above ? Math.round((hours.y - above.bottom) * 100) / 100 : null,
    hoursToButtons: hours && buttons[0] ? Math.round((buttons[0].box.y - hours.bottom) * 100) / 100 : null,
    buttons,
    buttonGaps: buttons.slice(1).map((button, index) => Math.round((button.box.x - buttons[index].box.right) * 100) / 100),
    buttonText: inner ? [...inner.querySelectorAll(".btn")].map((button) => button.textContent) : [],
    rowBottomToButtons: buttons[0] ? Math.round((window.__box(row).bottom - buttons[0].box.bottom) * 100) / 100 : null,
  };
};

/** The gallery's places with Ember & Rye picked: the same reading of its detail. */
const galleryPlaces = (section) => {
  const row = document.querySelector(`[data-section="${section}"] .uc-choice[aria-checked="true"]`) ?? document.querySelector(`[data-section="${section}"] .uc-choice`);
  const detail = row.querySelector(".uc-detail");
  const nameEl = row.querySelector('.uc-text[data-variant="h4"]');
  const name = window.__text(nameEl, nameEl.textContent);
  const hoursEl = detail?.querySelector('.uc-text[data-variant="caption"]');
  const hours = hoursEl ? window.__text(hoursEl, hoursEl.textContent) : null;
  const links = detail ? [...detail.querySelectorAll(".uc-link")].map((link) => window.__probe(link)) : [];
  const above = window.__box([...row.querySelectorAll(".uc-choice-slot .uc-link")].pop());
  return {
    row: window.__box(row),
    more: window.__box(detail),
    innerPadTop: detail ? getComputedStyle(detail.querySelector(".uc-detail-inner")).paddingTop : null,
    hoursMinusNameX: hours && name ? Math.round((hours.x - name.x) * 100) / 100 : null,
    hours: hoursEl ? window.__probe(hoursEl) : null,
    lineAboveToHours: hours && above ? Math.round((hours.y - above.bottom) * 100) / 100 : null,
    hoursToButtons: hours && links[0] ? Math.round((links[0].box.y - hours.bottom) * 100) / 100 : null,
    buttons: links,
    buttonGaps: links.slice(1).map((link, index) => Math.round((link.box.x - links[index].box.right) * 100) / 100),
    buttonText: detail ? [...detail.querySelectorAll(".uc-link")].map((link) => link.textContent) : [],
    rowBottomToButtons: links[0] ? Math.round((window.__box(row).bottom - links[0].box.bottom) * 100) / 100 : null,
    detailHeightStyle: detail?.style.height ?? null,
  };
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, demo: DEMO, runs: {} };

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    const key = `${width}-${theme}`;
    const run = (result.runs[key] = { demo: {}, gallery: {} });

    // The demo.
    const demoContext = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
    const demo = await demoContext.newPage();
    await demo.goto(DEMO, { waitUntil: "networkidle" });
    await demo.waitForSelector("section.turn#flights .flight", { timeout: 30000 });
    await demo.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await demo.evaluate(PROBE);
    await sleep(800);
    run.demo.flights = await demo.evaluate(demoFlights);
    run.demo.question = await demo.evaluate(demoQuestion);
    run.demo.compare = await demo.evaluate(demoCompare);
    // The places: the first row picked, which opens its details (instant under reduced motion).
    await demo.locator("section.turn#places .row").first().click();
    await sleep(400);
    run.demo.places = await demo.evaluate(demoPlaces);
    for (const id of [...new Set(PAIRS.map(([demoId]) => demoId))]) {
      const section = demo.locator(`section.turn#${id}`);
      await section.scrollIntoViewIfNeeded();
      await sleep(300);
      await section.screenshot({ path: path.join(OUT, `demo-${id}-${key}.png`) });
    }
    await demoContext.close();

    // The gallery.
    const context = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
    await servePictures(context);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
    page.on("response", (response) => response.status() >= 400 && !response.url().includes("no-such-logo") && errors.push(`${response.status()} ${response.url()}`));
    await page.goto(`${BASE}/dev-cards/gallery-canon-4b.html?theme=${theme}`, { waitUntil: "networkidle" });
    await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
    await page.evaluate(PROBE);
    await sleep(600);
    run.gallery.flights = await page.evaluate(galleryFlights);
    run.gallery.question = await page.evaluate(galleryQuestion, "question");
    run.gallery.questionAnswered = await page.evaluate(galleryQuestion, "question-answered");
    run.gallery.compare = await page.evaluate(galleryCompare, "compare");
    run.gallery.compareAnswered = await page.evaluate(galleryCompare, "compare-answered");
    run.gallery.places = await page.evaluate(galleryPlaces, "places-open");
    run.gallery.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    for (const section of await page.locator("[data-section]").evaluateAll((all) => all.map((el) => el.getAttribute("data-section")))) {
      const locator = page.locator(`[data-section="${section}"]`);
      await locator.scrollIntoViewIfNeeded();
      await sleep(200);
      await locator.screenshot({ path: path.join(OUT, `gallery-${section}-${key}.png`) });
    }
    run.errors = errors;
    await context.close();
  }
}

// The detail's motion, with motion on and with reduced motion: a pick on the second place's row unfolds its detail,
// the frames of its height read on every animation frame; then a pick on the third folds the second's and unfolds its
// own. Every frame's height a whole pixel, the move over in about 270 ms, `auto` at rest, nothing animating after.
async function detailMotion(reducedMotion) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 1, reducedMotion });
  await servePictures(context);
  const page = await context.newPage();
  await page.goto(`${BASE}/dev-cards/gallery-canon-4b.html?only=places`, { waitUntil: "networkidle" });
  await page.waitForSelector('body[data-gallery-ready="true"]');
  await sleep(300);
  const sample = (index) =>
    page.evaluate(
      (index) =>
        new Promise((resolve) => {
          const rows = [...document.querySelectorAll('[data-section="places"] .uc-choice')];
          const details = rows.map((row) => row.querySelector(".uc-detail"));
          const frames = [];
          const start = performance.now();
          rows[index].click();
          const tick = () => {
            frames.push({ t: Math.round(performance.now() - start), heights: details.map((detail) => detail.style.height) });
            if (performance.now() - start < 700) requestAnimationFrame(tick);
            else resolve({ frames, animations: document.getAnimations().length });
          };
          requestAnimationFrame(tick);
        }),
      index,
    );
  const open = await sample(1);
  await sleep(200);
  const swap = await sample(2);
  await sleep(300);
  const rest = await page.evaluate(() => ({
    heights: [...document.querySelectorAll('[data-section="places"] .uc-detail')].map((detail) => detail.style.height),
    collapsed: [...document.querySelectorAll('[data-section="places"] .uc-detail')].map((detail) => detail.getAttribute("data-collapsed")),
    animations: document.getAnimations().length,
  }));
  await context.close();
  const settledAt = (frames, at) => frames.find((frame) => frame.heights[at] === "auto" || frame.heights[at] === "0px")?.t ?? null;
  const whole = (frames, at) => frames.every((frame) => frame.heights[at] === "auto" || /^\d+px$/.test(frame.heights[at]));
  return {
    reducedMotion,
    openSettledMs: settledAt(open.frames.slice(1), 1),
    openWholePixels: whole(open.frames, 1),
    openFrames: open.frames.map((frame) => `${frame.t}:${frame.heights[1]}`),
    foldSettledMs: settledAt(swap.frames.slice(1), 1),
    foldWholePixels: whole(swap.frames, 1),
    unfoldThirdWholePixels: whole(swap.frames, 2),
    swapFrames: swap.frames.map((frame) => `${frame.t}:${frame.heights[1]}|${frame.heights[2]}`),
    rest,
  };
}
result.motion = [await detailMotion("no-preference"), await detailMotion("reduce")];

// Pairs: the demo's section beside the gallery's, at each width and theme.
const pairPage = await browser.newPage({ viewport: { width: 3000, height: 2400 }, deviceScaleFactor: 1 });
const uri = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;
for (const key of Object.keys(result.runs)) {
  for (const [demoId, galleryId, name] of PAIRS) {
    const left = path.join(OUT, `demo-${demoId}-${key}.png`);
    const right = path.join(OUT, `gallery-${galleryId}-${key}.png`);
    if (!existsSync(left) || !existsSync(right)) continue;
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#e9e9ee;font:600 13px Inter,system-ui,sans-serif;color:#333}.w{display:inline-flex;gap:16px;padding:16px;align-items:flex-start}.c{background:#fff;padding:10px;border-radius:8px}.c p{margin:0 0 8px}img{display:block;max-width:none}</style><div class="w"><div class="c"><p>demo · ${demoId} · ${key}</p><img src="${uri(left)}"></div><div class="c"><p>gallery · ${galleryId} · ${key}</p><img src="${uri(right)}"></div></div>`;
    await pairPage.setContent(html);
    await sleep(150);
    await pairPage.locator(".w").screenshot({ path: path.join(OUT, `pair-${name}-${key}.png`) });
  }
}
await browser.close();
result.endedAt = new Date().toISOString();
writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
console.log(JSON.stringify(Object.fromEntries(Object.entries(result.runs).map(([key, run]) => [key, { errors: run.errors, scrollWidth: run.gallery?.scrollWidth }]))));
