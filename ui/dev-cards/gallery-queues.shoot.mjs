/**
 * Shots and the poll check of the Queues card gallery (gallery-queues.tsx). Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3481 --strictPort --host 127.0.0.1`), then, from `ui/`:
 *
 *   node dev-cards/gallery-queues.shoot.mjs http://127.0.0.1:3481 <out-dir>
 *
 * - Shots: at 1280 wide, light and dark (the app's own theme: next-themes' `aa-theme` key, set before the page
 *   loads), each section to `<out>/queues-<section>-<theme>.png`, and the poll section after its swap to
 *   `queues-poll-b-<theme>.png`.
 * - The poll check, once with motion allowed and once with `reducedMotion: "reduce"`: each row's top in its table
 *   before and after the Swap, the rows added and removed, whether the rows that stayed kept their order and their
 *   DOM element (updated in place), and every animation frame of the swap (rows mid-fade or mid-slide). With motion
 *   the arriving and leaving rows must fade; under reduced motion no frame may be mid-animation.
 * - `<out>/queues-check.json` holds all of it with every console and page error and a `pass` flag; the run exits 1
 *   when `pass` is false.
 *
 * Chromium is playwright-core's: on a runner `npx playwright install chromium` provides it; `CHROME_PATH` points at
 * another build. Launched keyring-free, as the repo requires. The runner has no network, so the Google Fonts hosts
 * (and any other host) are answered with empty stubs; the card then draws in the fallback sans. With
 * `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3481";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/queues");
const THEMES = ["light", "dark"];
const SECTIONS = ["busy", "empty", "poll"];
const WIDTH = 1280;
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const errors = [];
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--password-store=basic", "--use-mock-keychain", "--no-first-run", "--no-sandbox", "--disable-gpu"],
});

async function open(label, theme, reducedMotion) {
  const context = await browser.newContext({ viewport: { width: WIDTH, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion });
  // No network on the runner: the font stylesheet is an empty one, and anything else off this host a stub.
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
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${label}: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => message.type() === "error" && errors.push(`${label}: ${message.text().slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${BASE}/dev-cards/gallery-queues.html`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000); // vite's first transform of a cold page
    }
  }
  await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60_000 });
  await sleep(300);
  return { context, page };
}

async function shoot(page, section, name) {
  const locator = page.locator(`[data-section="${section}"]`);
  await locator.scrollIntoViewIfNeeded();
  await sleep(150);
  const file = path.join(OUT, `${name}.png`);
  await locator.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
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

const result = { startedAt: new Date().toISOString(), base: BASE, width: WIDTH, shots: [], poll: {}, errors };

try {
  for (const theme of THEMES) {
    const { context, page } = await open(`shots-${theme}`, theme, "no-preference");
    result[`htmlClass-${theme}`] = await page.evaluate(() => document.documentElement.className);
    for (const section of SECTIONS) {
      await shoot(page, section, `queues-${section}-${theme}`);
      result.shots.push(`queues-${section}-${theme}.png`);
    }
    await page.locator("[data-swap]").click();
    await sleep(700);
    await shoot(page, "poll", `queues-poll-b-${theme}`);
    result.shots.push(`queues-poll-b-${theme}.png`);
    await context.close();
  }

  for (const reducedMotion of ["no-preference", "reduce"]) {
    const { context, page } = await open(`poll-${reducedMotion}`, "light", reducedMotion);
    await page.locator('[data-section="poll"]').scrollIntoViewIfNeeded();
    await sleep(200);
    result.poll[reducedMotion] = judge(await page.evaluate(swapAndWatch));
    await context.close();
  }
} catch (error) {
  errors.push(`shooter: ${String(error?.stack ?? error).slice(0, 600)}`);
} finally {
  await browser.close();
}

const motion = result.poll["no-preference"];
const reduce = result.poll.reduce;
const queuesTable = (run) => run?.tables["Queues, last minute"];
result.checks = {
  noErrors: errors.length === 0,
  bothRunsSwapped: motion?.swappedTo === "b" && reduce?.swappedTo === "b",
  orderKept: [motion, reduce].every((run) => run && Object.values(run.tables).every((t) => t.orderKept)),
  updatedInPlace: [motion, reduce].every((run) => run && Object.values(run.tables).every((t) => t.inPlace)),
  queueAddedAndRemoved: [motion, reduce].every(
    (run) => JSON.stringify(queuesTable(run)?.added) === '["lane:subagent"]' && JSON.stringify(queuesTable(run)?.removed) === '["session-input"]',
  ),
  fadedWithMotion: (motion?.animatedFrames ?? 0) > 0,
  noAnimationReduced: reduce?.animatedFrames === 0,
};
result.pass = Object.values(result.checks).every(Boolean);
result.endedAt = new Date().toISOString();
writeFileSync(path.join(OUT, "queues-check.json"), JSON.stringify(result, null, 1));

console.log(JSON.stringify({ pass: result.pass, checks: result.checks, motion: motion && { animatedFrames: motion.animatedFrames, animatedRows: motion.animatedRows, settledAtMs: motion.settledAtMs }, reduce: reduce && { animatedFrames: reduce.animatedFrames, settledAtMs: reduce.settledAtMs } }));
console.log(`console and page errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
process.exit(result.pass ? 0 : 1);
