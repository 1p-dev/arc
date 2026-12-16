/**
 * Frame-by-frame record of a card loading into the settle gallery (gallery-settle.tsx), adapted from the shell
 * session's probe (.local/shell-shots/card-settle/probe.mjs) for a local build with nothing of mai behind it.
 *
 * Build the gallery first (production React, as the app ships), under the test-runner lock:
 *
 *   cd ui && GALLERY=gallery-settle GALLERY_OUT=../.local/cards-shots/settle/gallery-<label> npx vite build --config dev-cards/vite.gallery.config.ts
 *
 * then, from the repo root:
 *
 *   node ui/dev-cards/gallery-settle.measure.mjs .local/cards-shots/settle/gallery-<label> .local/cards-shots/settle/measure-<label>.json
 *
 * The build is served from this process on a free port (no server outlives the run). For each card (`bare`, the
 * operator's card; `framed`, a form of the same height) and each width (1440 and 390), one browser context loads the
 * page cold (no remembered heights), then warm three times, then warm three times at 6x CPU, each with a cold card
 * chunk: the context's cache is off and the chunk's response is held `CHUNK_DELAY` ms (default 120) as a network
 * would. The page mounts its thread once Inter and Newsreader are in (time 0), so no font swap moves anything during
 * the load, as the probe found in the app. Per run it reports when the
 * record, the chunk and the surface arrived and when the thread revealed; every frame (after the thread's pin, as the
 * browser paints it) whose mount box differs from the final box; the movement of the reply's lines when the surface
 * replaced its placeholder; the frames that showed "Nothing to show yet."; and the placeholders and empty texts put
 * into the page.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const DIST = path.resolve(process.argv[2] ?? ".local/cards-shots/settle/gallery");
const OUT = path.resolve(process.argv[3] ?? `${DIST}/measure.json`);
const CHUNK_DELAY = Number(process.env.CHUNK_DELAY ?? 120);
const RECORD_DELAY = Number(process.env.RECORD_DELAY ?? 160);
const CARDS = (process.env.CARDS ?? "bare,framed").split(",");
const WIDTHS = (process.env.WIDTHS ?? "1440,390").split(",").map(Number);
const WARM = Number(process.env.WARM ?? 3);
const SLOW = Number(process.env.SLOW ?? 3);
const CAPTURE_MS = Number(process.env.CAPTURE_MS ?? 2600);
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const file = path.join(DIST, decodeURIComponent(url.pathname));
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

const r2 = (n) => (n == null ? n : Math.round(n * 1000) / 1000);
const same = (a, b) => Math.abs(a - b) < 0.001;

/** The run's frames, read the way the browser painted them. */
function analyse(data) {
  const frames = data.frames.filter((f) => f.mount);
  const last = frames.at(-1);
  const final = { h: last.mount.h, w: last.mount.w };
  const off = frames.filter((f) => !same(f.mount.h, final.h) || !same(f.mount.w, final.w));
  const offShown = off.filter((f) => f.revealed);
  const heights = [];
  for (const f of frames) {
    const h = r2(f.mount.h);
    const prev = heights.at(-1);
    if (prev && prev.h === h) prev.frames += 1;
    else heights.push({ h, from: Math.round(f.t - data.navStart), frames: 1, skeleton: f.skeleton, surface: f.surface, empty: f.empty });
  }
  // The frame the surface first drew, and the one before it: how far the reply's lines moved between the two.
  const first = frames.findIndex((f) => f.surface);
  const swap = first > 0 ? { before: r2(frames[first].before - frames[first - 1].before), after: r2(frames[first].after - frames[first - 1].after), notice: r2(frames[first].notice - frames[first - 1].notice), height: r2(frames[first].mount.h - frames[first - 1].mount.h) } : null;
  // After the thread revealed: every movement of the line before the card (the transcript above a bottom-pinned card).
  const shown = frames.filter((f) => f.revealed);
  let moves = 0;
  let maxMove = 0;
  for (let i = 1; i < shown.length; i += 1) {
    const d = Math.abs(shown[i].before - shown[i - 1].before);
    if (d > 0.001) {
      moves += 1;
      maxMove = Math.max(maxMove, d);
    }
  }
  const at = (t) => (t == null ? null : Math.round(t - data.navStart));
  return {
    final: { h: r2(final.h), w: r2(final.w) },
    remembered: data.remembered,
    times: { read: at(data.readAt), record: at(data.recordAt), chunkStart: at(data.chunk?.startTime), chunkEnd: at(data.chunk?.responseEnd), surface: first >= 0 ? at(frames[first].t) : null, reveal: at(data.revealAt) },
    framesOffFinal: off.length,
    framesOffFinalAfterReveal: offShown.length,
    maxOff: r2(Math.max(0, ...off.map((f) => Math.abs(f.mount.h - final.h)))),
    heights,
    swap,
    transcriptMovesAfterReveal: moves,
    transcriptMaxMoveAfterReveal: r2(maxMove),
    emptyFrames: frames.filter((f) => f.empty).length,
    inserted: { empty: data.inserted.empty.length, skeleton: data.inserted.skeleton.length, skeletonAfterRecord: data.inserted.skeleton.filter((t) => data.recordAt != null && t >= data.recordAt).length },
    layoutShifts: data.shifts.map((s) => ({ t: at(s.t), value: r2(s.value), sources: s.sources })),
  };
}

async function run(page, cdp, opts) {
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: opts.cpu });
  if (opts.clear) await page.evaluate(() => localStorage.clear()).catch(() => {});
  const url = `${BASE}/dev-cards/gallery-settle.html?card=${opts.card}&delay=${RECORD_DELAY}`;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.__t0 === "number", null, { timeout: 15000 });
  await sleep(CAPTURE_MS * Math.max(1, opts.cpu / 2));
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const data = await page.evaluate(() => {
    const chunk = performance.getEntriesByType("resource").find((entry) => entry.name.includes("cards-chunk"));
    let remembered = null;
    try {
      remembered = localStorage.getItem("aa:ui-cards:heights");
    } catch {}
    return {
      frames: window.__frames,
      inserted: window.__inserted,
      shifts: window.__shifts,
      readAt: window.__readAt,
      recordAt: window.__recordAt,
      revealAt: window.__revealAt,
      navStart: window.__t0,
      chunk: chunk ? { startTime: chunk.startTime, responseEnd: chunk.responseEnd } : null,
      remembered,
    };
  });
  return analyse(data);
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--use-mock-keychain"] });
const results = [];
try {
  for (const width of WIDTHS) {
    for (const card of CARDS) {
      const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 }, deviceScaleFactor: 1, colorScheme: "light" });
      await context.route(/cards-chunk-[^/]*\.js$/, async (route) => {
        await sleep(CHUNK_DELAY);
        await route.continue();
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      const plan = [{ label: "cold", clear: true, cpu: 1 }, ...Array.from({ length: WARM }, (_, i) => ({ label: `warm${i + 1}`, cpu: 1 })), ...Array.from({ length: SLOW }, (_, i) => ({ label: `warm-6x-${i + 1}`, cpu: 6 }))];
      // The page must exist before its storage can be cleared.
      await page.goto(`${BASE}/dev-cards/gallery-settle.html?card=${card}&delay=${RECORD_DELAY}`, { waitUntil: "domcontentloaded" });
      for (const step of plan) {
        const result = await run(page, cdp, { ...step, card });
        results.push({ width, card, run: step.label, cpu: step.cpu, ...result });
        const s = results.at(-1);
        console.log(
          `${width} ${card} ${step.label}: final ${s.final.h}x${s.final.w} remembered=${s.remembered} | record ${s.times.record} chunk ${s.times.chunkStart}-${s.times.chunkEnd} surface ${s.times.surface} reveal ${s.times.reveal} | off-final ${s.framesOffFinal} (after reveal ${s.framesOffFinalAfterReveal}, max ${s.maxOff}) | swap ${JSON.stringify(s.swap)} | moves after reveal ${s.transcriptMovesAfterReveal} (max ${s.transcriptMaxMoveAfterReveal}) | empty frames ${s.emptyFrames} inserted ${JSON.stringify(s.inserted)}`,
        );
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ chunkDelay: CHUNK_DELAY, recordDelay: RECORD_DELAY, results }, null, 1));
console.log(`wrote ${OUT}`);
