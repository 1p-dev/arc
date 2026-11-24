/**
 * Shots and checks of the Queues card, alone (gallery-queues.tsx) or on the real System page
 * (gallery-system-page.tsx, `--page`). Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3481 --strictPort --host 127.0.0.1`), then, from `ui/`:
 *
 *   node dev-cards/gallery-queues.shoot.mjs http://127.0.0.1:3481 <out-dir>          # the card gallery
 *   node dev-cards/gallery-queues.shoot.mjs http://127.0.0.1:3481 <out-dir> --page   # the System page
 *
 * The card gallery (`<out>/queues-check.json`):
 * - at 1280 wide, light and dark (the app's own theme: next-themes' `aa-theme` key, set before the page loads), each
 *   section to `queues-<section>-<theme>.png` and the poll section after its swap to `queues-poll-b-<theme>.png`,
 *   each shot 24px wider than its section on every side, so an edge clip cannot hide an overflow;
 * - the poll check, with motion allowed and with `reducedMotion: "reduce"`: each row's top in its table before and
 *   after the Swap, the rows added and removed, whether the rows that stayed kept their order and their DOM element,
 *   and every animation frame of the swap. With motion the arriving and leaving rows must fade; under reduced motion
 *   no frame may be mid-animation.
 *
 * The System page (`<out>/system-page-check.json`): at 1280x900 and 1440x900, light and dark, the whole page (the
 * window made as tall as the page's own scroller) to `system-page-<width>-<theme>.png`, and the window with the Queues
 * section scrolled to its top to `system-queues-<width>-<theme>.png`.
 *
 * Both measure every card they draw (`layout`): each table's scroller (`scrollWidth` against `clientWidth`; a table
 * may scroll inside its own scroller), the room left between its last column's text and the scroller's edge, any
 * number cell whose text runs past its cell, any element of the card past the card's right edge outside a scroller,
 * the card's right edge against its container's, and sideways overflow of the page. And the type (`fonts`): the
 * computed `font-family` of a table header, a name cell and a number cell beside the page's body and heading.
 *
 * A run fails (exit 1, `pass: false`) on any console or page error, the card or any of it past its container, a
 * number cut or spilling, text flush against a scroller's edge, the page scrolling sideways, a card label in another
 * family than the body's, or (card gallery) a failed poll check.
 *
 * Chromium is playwright-core's: on a runner `npx playwright install chromium` provides it; `CHROME_PATH` points at
 * another build. Launched keyring-free, as the repo requires. The runner has no network and no Inter, and its
 * `sans-serif` resolves to a monospace face, so every host but vite's is answered with an empty stub and the page's
 * sans is pinned to a real sans (`SANS`, as gallery-team-view.shoot.mjs does). With `SHOTS_AS_BASE64=1` each PNG is
 * also printed as `SHOT <name> <base64>`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3481";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/queues");
const PAGE_MODE = process.argv.includes("--page");
const THEMES = ["light", "dark"];
const MARGIN = 24;
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SANS = 'body, button, input, textarea { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';

const errors = [];
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--password-store=basic", "--use-mock-keychain", "--no-first-run", "--no-sandbox", "--disable-gpu"],
});

async function open(label, file, { theme, width, height, reducedMotion = "no-preference" }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion });
  // No network on the runner: the font stylesheet is an empty one, and anything else off vite's host a stub.
  await context.route(
    (url) => url.hostname !== new URL(BASE).hostname,
    (route) => {
      const host = new URL(route.request().url()).hostname;
      if (host === "fonts.googleapis.com") return route.fulfill({ status: 200, contentType: "text/css", body: "" });
      if (host === "fonts.gstatic.com") return route.fulfill({ status: 200, contentType: "font/woff2", body: "" });
      return route.fulfill({ status: 200, contentType: "text/plain", body: "" });
    },
  );
  await context.addInitScript((value) => window.localStorage.setItem("aa-theme", value), theme);
  await context.addInitScript((css) => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.appendChild(style);
    });
  }, SANS);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${label}: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => message.type() === "error" && errors.push(`${label}: ${message.text().slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${BASE}/dev-cards/${file}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000); // vite's first transform of a cold page
    }
  }
  await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60_000 });
  await sleep(400);
  return { context, page };
}

async function saved(name) {
  const file = path.join(OUT, `${name}.png`);
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  return `${name}.png`;
}

/** A shot of a gallery section with MARGIN all round, from the whole (scrolling) document. */
async function shootSection(page, section, name) {
  await page.locator(`[data-section="${section}"]`).scrollIntoViewIfNeeded();
  await sleep(150);
  const box = await page.evaluate((id) => {
    const r = document.querySelector(`[data-section="${id}"]`).getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
  }, section);
  const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  const x = Math.max(0, Math.floor(box.x - MARGIN));
  const y = Math.max(0, Math.floor(box.y - MARGIN));
  const clip = { x, y, width: Math.min(pageWidth - x, Math.ceil(box.width + 2 * MARGIN)), height: Math.ceil(box.height + 2 * MARGIN) };
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true, clip });
  return saved(name);
}

/**
 * Runs in the page: every Queues card's geometry, and the problems in it. The container is the card's parent (the
 * page's section, or the gallery's stand-in for it); its content edge is where the card must end.
 */
const measureLayout = () => {
  const px = (n) => Math.round(n * 10) / 10;
  const clips = (el) => /(auto|scroll|hidden|clip)/.test(getComputedStyle(el).overflowX);
  const textRight = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()];
    return rects.length ? Math.max(...rects.map((r) => r.right)) : null;
  };
  const cards = [...document.querySelectorAll("[data-queues-card]")].map((card) => {
    const container = card.parentElement;
    const cs = getComputedStyle(container);
    const containerRight = container.getBoundingClientRect().right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
    const cardRight = card.getBoundingClientRect().right;
    // Anything of the card past its right edge that no scroller inside the card holds.
    const spills = [];
    for (const el of card.querySelectorAll("*")) {
      let held = false;
      for (let up = el.parentElement; up && up !== card; up = up.parentElement) if (clips(up)) held = true;
      if (held) continue;
      const right = el.getBoundingClientRect().right;
      if (right > cardRight + 0.5) spills.push({ el: `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`, past: px(right - cardRight) });
    }
    const tables = [...card.querySelectorAll("table")].map((table) => {
      const scroller = table.parentElement;
      const scrolls = scroller.scrollWidth > scroller.clientWidth;
      const edge = scroller.getBoundingClientRect().right;
      // A cut cell (a long name, the suspect) is laid out past its box and clipped there on purpose; only text that
      // is never cut can meet the scroller's edge.
      const lastCells = [...table.querySelectorAll("tr > :last-child")].filter((cell) => getComputedStyle(cell).textOverflow !== "ellipsis");
      const rights = lastCells.map(textRight).filter((r) => r !== null);
      // A number cell (not cut on purpose) whose text runs past its own content box.
      const spilling = [...table.querySelectorAll("td, th")]
        .filter((cell) => getComputedStyle(cell).textOverflow !== "ellipsis")
        .filter((cell) => {
          const right = textRight(cell);
          const box = cell.getBoundingClientRect();
          const inner = box.right - parseFloat(getComputedStyle(cell).paddingRight);
          return right !== null && right > inner + 0.5;
        })
        .map((cell) => cell.textContent);
      const cut = [...table.querySelectorAll("td, th")]
        .filter((cell) => getComputedStyle(cell).textOverflow === "ellipsis" && cell.scrollWidth > cell.clientWidth)
        .map((cell) => cell.textContent);
      return {
        caption: table.querySelector("caption")?.textContent ?? "",
        scrollWidth: scroller.scrollWidth,
        clientWidth: scroller.clientWidth,
        scrolls,
        tableWidth: px(table.getBoundingClientRect().width),
        // Room between the last column's text and the scroller's edge (only meaningful when it does not scroll).
        rightGap: rights.length ? px(edge - Math.max(...rights)) : null,
        spilling,
        cut,
      };
    });
    return {
      container: `${container.tagName.toLowerCase()}#${container.id || ""}`,
      cardRight: px(cardRight),
      containerRight: px(containerRight),
      overflow: px(cardRight - containerRight),
      spills,
      tables,
    };
  });
  const scroller = document.querySelector("#queues")?.closest(".overflow-auto");
  return {
    cards,
    pageSideways: document.documentElement.scrollWidth > window.innerWidth,
    shellSideways: scroller ? scroller.scrollWidth > scroller.clientWidth : null,
  };
};

/** Runs in the page: the families the card's labels are drawn in, beside the page's own. */
const measureFonts = () => {
  const family = (el) => (el ? getComputedStyle(el).fontFamily : null);
  const card = document.querySelector("[data-queues-card]");
  const table = card?.querySelector("table");
  return {
    body: family(document.body),
    heading: family(document.querySelector("h1") ?? document.querySelector("h2")),
    header: family(table?.querySelector("th")),
    name: family(table?.querySelector("td.font-medium")),
    number: family(table?.querySelector("td:nth-child(2)")),
    caption: family(card?.querySelector("h3 + span")),
  };
};

function layoutProblems(label, layout, fonts) {
  const problems = [];
  if (layout.cards.length === 0) problems.push(`${label}: no Queues card drawn`);
  for (const card of layout.cards) {
    if (card.overflow > 0.5) problems.push(`${label}: card ends ${card.overflow}px past its container`);
    for (const s of card.spills) problems.push(`${label}: ${s.el} ${s.past}px past the card`);
    for (const t of card.tables) {
      for (const text of t.spilling) problems.push(`${label}: "${text}" runs past its cell in ${t.caption}`);
      if (!t.scrolls && t.rightGap !== null && t.rightGap < 2) problems.push(`${label}: text ${t.rightGap}px from the edge of ${t.caption}`);
    }
  }
  if (layout.pageSideways) problems.push(`${label}: the page scrolls sideways`);
  if (layout.shellSideways) problems.push(`${label}: the page's scroller scrolls sideways`);
  for (const part of ["header", "name", "number", "caption"]) {
    if (fonts[part] && fonts[part] !== fonts.body) problems.push(`${label}: the ${part} is drawn in ${fonts[part]}, the body in ${fonts.body}`);
  }
  return problems;
}

/** Runs in the page: press Swap in the poll section and watch every frame until the rows settle. */
const swapAndWatch = async () => {
  const scope = document.querySelector('[data-section="poll"]');
  const rows = () =>
    [...scope.querySelectorAll("tr[data-row]")].map((tr) => {
      const table = tr.closest("table");
      return {
        table: table.querySelector("caption")?.textContent ?? "",
        key: tr.getAttribute("data-row"),
        top: Math.round(tr.getBoundingClientRect().top - table.getBoundingClientRect().top),
      };
    });
  // An opacity strictly between 0 and 1, or a transform other than none: a row mid-fade or mid-slide.
  const moving = (tr) => {
    const style = getComputedStyle(tr);
    const opacity = Number(style.opacity);
    const still = style.transform === "none" || style.transform === "matrix(1, 0, 0, 1, 0, 0)";
    return (opacity > 0.001 && opacity < 0.999) || !still;
  };
  const before = rows();
  for (const tr of scope.querySelectorAll("tr[data-row]")) tr.setAttribute("data-probe", "before");
  const frames = [];
  const start = performance.now();
  scope.querySelector("[data-swap]").click();
  await new Promise((resolve) => {
    const tick = () => {
      const trs = [...scope.querySelectorAll("tr[data-row]")];
      frames.push({ t: Math.round(performance.now() - start), rows: trs.length, moving: trs.filter(moving).map((tr) => tr.getAttribute("data-row")) });
      if (performance.now() - start < 1200) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  const after = rows();
  const sameElement = [...scope.querySelectorAll('tr[data-row][data-probe="before"]')].map((tr) => tr.getAttribute("data-row"));
  return { state: scope.querySelector("[data-poll-state]")?.getAttribute("data-poll-state"), before, after, sameElement, frames };
};

/** Per table: what came and went, and whether the rows that stayed kept their order and their element. */
function judge(watch) {
  const tables = {};
  for (const table of new Set([...watch.before, ...watch.after].map((r) => r.table))) {
    const before = watch.before.filter((r) => r.table === table);
    const after = watch.after.filter((r) => r.table === table);
    const beforeKeys = before.map((r) => r.key);
    const afterKeys = after.map((r) => r.key);
    const stayed = beforeKeys.filter((key) => afterKeys.includes(key));
    const stayedAfter = afterKeys.filter((key) => beforeKeys.includes(key));
    tables[table] = {
      before: before.map((r) => `${r.key}@${r.top}`),
      after: after.map((r) => `${r.key}@${r.top}`),
      added: afterKeys.filter((key) => !beforeKeys.includes(key)),
      removed: beforeKeys.filter((key) => !afterKeys.includes(key)),
      orderKept: JSON.stringify(stayed) === JSON.stringify(stayedAfter),
      inPlace: stayed.every((key) => watch.sameElement.includes(key)),
    };
  }
  const animated = watch.frames.filter((f) => f.moving.length > 0);
  const finalRows = watch.frames.at(-1)?.rows ?? 0;
  const settled = watch.frames.find((f, i) => f.rows === finalRows && f.moving.length === 0 && watch.frames.slice(i).every((g) => g.moving.length === 0));
  return {
    swappedTo: watch.state,
    tables,
    frames: watch.frames.length,
    animatedFrames: animated.length,
    animatedRows: [...new Set(animated.flatMap((f) => f.moving))],
    settledAtMs: settled?.t ?? null,
  };
}

async function runCardGallery(result) {
  const problems = [];
  for (const theme of THEMES) {
    const label = `card-${theme}`;
    const { context, page } = await open(label, "gallery-queues.html", { theme, width: 1280, height: 1000 });
    const layout = await page.evaluate(measureLayout);
    const fonts = await page.evaluate(measureFonts);
    result.themes[theme] = { htmlClass: await page.evaluate(() => document.documentElement.className), layout, fonts };
    problems.push(...layoutProblems(label, layout, fonts));
    for (const section of ["busy", "empty", "poll"]) result.shots.push(await shootSection(page, section, `queues-${section}-${theme}`));
    await page.locator("[data-swap]").click();
    await sleep(700);
    const afterSwap = await page.evaluate(measureLayout);
    problems.push(...layoutProblems(`${label}-after-swap`, afterSwap, fonts));
    result.shots.push(await shootSection(page, "poll", `queues-poll-b-${theme}`));
    await context.close();
  }

  for (const reducedMotion of ["no-preference", "reduce"]) {
    const { context, page } = await open(`poll-${reducedMotion}`, "gallery-queues.html", { theme: "light", width: 1280, height: 1000, reducedMotion });
    await page.locator('[data-section="poll"]').scrollIntoViewIfNeeded();
    await sleep(200);
    result.poll[reducedMotion] = judge(await page.evaluate(swapAndWatch));
    await context.close();
  }

  const motion = result.poll["no-preference"];
  const reduce = result.poll.reduce;
  const queuesTable = (run) => run?.tables["Queues, last minute"];
  return {
    layout: problems.length === 0,
    bothRunsSwapped: motion?.swappedTo === "b" && reduce?.swappedTo === "b",
    orderKept: [motion, reduce].every((run) => run && Object.values(run.tables).every((t) => t.orderKept)),
    updatedInPlace: [motion, reduce].every((run) => run && Object.values(run.tables).every((t) => t.inPlace)),
    queueAddedAndRemoved: [motion, reduce].every(
      (run) => JSON.stringify(queuesTable(run)?.added) === '["lane:subagent"]' && JSON.stringify(queuesTable(run)?.removed) === '["session-input"]',
    ),
    fadedWithMotion: (motion?.animatedFrames ?? 0) > 0,
    noAnimationReduced: reduce?.animatedFrames === 0,
    problems,
  };
}

async function runSystemPage(result) {
  const problems = [];
  for (const width of [1280, 1440]) {
    for (const theme of THEMES) {
      const label = `page-${width}-${theme}`;
      const { context, page } = await open(label, "gallery-system-page.html", { theme, width, height: 900 });
      const layout = await page.evaluate(measureLayout);
      const fonts = await page.evaluate(measureFonts);
      result.runs[label] = { htmlClass: await page.evaluate(() => document.documentElement.className), layout, fonts };
      problems.push(...layoutProblems(label, layout, fonts));

      // The Queues section at the top of the window, as the operator scrolls to it.
      await page.evaluate(() => document.getElementById("queues")?.scrollIntoView({ block: "start" }));
      await sleep(300);
      await page.screenshot({ path: path.join(OUT, `system-queues-${width}-${theme}.png`) });
      result.shots.push(await saved(`system-queues-${width}-${theme}`));

      // The whole page: the window made as tall as the page's own scroller, which then has nothing to scroll.
      const tall = await page.evaluate(() => {
        const scroller = document.getElementById("queues")?.closest(".overflow-auto");
        if (scroller) scroller.scrollTop = 0;
        return Math.ceil(scroller?.scrollHeight ?? document.documentElement.scrollHeight);
      });
      await page.setViewportSize({ width, height: Math.min(Math.max(tall, 900), 12_000) });
      await sleep(400);
      await page.screenshot({ path: path.join(OUT, `system-page-${width}-${theme}.png`) });
      result.shots.push(await saved(`system-page-${width}-${theme}`));
      const tallLayout = await page.evaluate(measureLayout);
      problems.push(...layoutProblems(`${label}-tall`, tallLayout, fonts));
      await context.close();
    }
  }
  return { layout: problems.length === 0, problems };
}

const result = { startedAt: new Date().toISOString(), base: BASE, mode: PAGE_MODE ? "page" : "card", shots: [], themes: {}, runs: {}, poll: {}, errors };
try {
  result.checks = PAGE_MODE ? await runSystemPage(result) : await runCardGallery(result);
} catch (error) {
  errors.push(`shooter: ${String(error?.stack ?? error).slice(0, 600)}`);
  result.checks = { shooterFinished: false, problems: [] };
} finally {
  await browser.close();
}
result.checks.noErrors = errors.length === 0;
result.pass = Object.entries(result.checks).every(([key, value]) => key === "problems" || value === true);
result.endedAt = new Date().toISOString();
const report = PAGE_MODE ? "system-page-check.json" : "queues-check.json";
writeFileSync(path.join(OUT, report), JSON.stringify(result, null, 1));

const { problems = [], ...flags } = result.checks;
console.log(JSON.stringify({ pass: result.pass, checks: flags }));
for (const p of problems.slice(0, 30)) console.log(` ! ${p}`);
console.log(`console and page errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
console.log(`wrote ${path.join(OUT, report)}`);
process.exit(result.pass ? 0 : 1);
