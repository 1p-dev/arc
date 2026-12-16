/**
 * The fan's motion measured (private-repo/1p/plans/ui-cards/ DECISIONS 83, lane cards-fan-motion): the deck of a card stored from
 * the fanned-cards recipe (retired since, DECISIONS 84) at 8, 12 and 20 cards (gallery-fan-motion.tsx), on a desktop
 * and on a phone, through the fan's open, its close and leafing between faces (a face opened to the reading surface
 * and put back), each under a Chrome performance trace. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3417 --strictPort --host 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-fan-motion.measure.mjs http://127.0.0.1:3417 .local/cards-shots/fan-motion/before
 *   node ui/dev-cards/gallery-fan-motion.measure.mjs http://127.0.0.1:3417 .local/cards-shots/fan-motion/before --shots
 *
 * Options: `--counts 8,12,20`, `--profiles desktop,phone`, `--runs 3`, `--save-traces` (keeps each full trace, to read
 * in DevTools), `--css <file>` (a stylesheet laid over the page's own, to attribute a cost before changing the code).
 *
 * Profiles: desktop is 1280 by 800 at 1x; phone is 390 by 844 at 3x, touch, with the main thread slowed 4x (the
 * DevTools mid-range phone). Every outside address (the pictures, the fonts) is answered from a cache under
 * `<out>/../net-cache`, filled on first use, so every run draws the same bytes; a repeat's `fan=` query is dropped
 * when it is looked up, so it costs no fetch but still decodes as a picture of its own.
 *
 * What is measured, per move (the median of the runs, and every run in `measure.json`):
 * - In the page, every frame's time and whether anything of the fan moved in it (the inline transform and opacity
 *   Motion writes on the anchor and the fan's cards, read as strings: no layout; or a running animation on the
 *   overlay, for a move the browser runs on the compositor). On the open, how far the fan's first frame draws each
 *   card from the deck card it stands in for (the largest difference in px or degrees; 0 is a seamless start).
 *   `shown` is the time from the press to the first frame that changed (for the open, the fan drawn over the deck);
 *   `hold` (the open only) is the time from that frame to the first frame of the move proper, while the fan stands
 *   where the deck lies; `start` is the time from the press to the move's first frame; the move runs from there to
 *   the last frame that moved; `dropped` counts the frames missed in it (each interval between two frames over 1.5
 *   frames counts the frames it skipped), and the long
 *   animation frames (over 50 ms) the page reported. These runs take only the compositor's frame events as a trace,
 *   which costs next to nothing: the frames it drew and the frames it dropped over the move.
 * - From one more run under the full trace (devtools.timeline and its frame and paint categories, and viz), over the
 *   press to the last moved frame:
 *   the long tasks on the page's main thread (over 50 ms), and per moved frame the time in style, layout, pre-paint,
 *   paint, layerize, commit and script on the main thread, raster on the raster threads, the number of paints and of
 *   layouts, how many layouts and style recalcs ran inside script (forced: a read of layout inside a frame), and the
 *   compositor's own drawing per frame (in this software compositor that is where the scrim's backdrop blur runs).
 *
 * The scrim's backdrop blur is recorded apart from the fan's move (DECISIONS 87, lane cards-scrim): per frame, whether
 * the scrim draws a blur (its computed backdrop filter is not `none`) and whether the blur's own transition runs. The
 * blur's transition is not the fan moving: `blurInMove` counts the frames of the move drawn over a blur (every frame
 * when the blur is always on), and `blurMs`, `blurFrames` and `blurDropped` the blur's own arrival or leaving (after
 * the open lands, before the close moves), with its dropped frames counted as the move's are. A move is settled once
 * neither the fan nor the blur has changed for 12 frames.
 *
 * `--starts` instead measures the open's start on a fresh page, as a person's first open of a deck is (lane
 * cards-fan-motion-2): per run a new page, a press on the deck held for `--press-ms` (a mouse on the desktop, a touch on
 * the phone), the fan's first frame, a close, and a second press the same way. For each open: `shown` is the frame that
 * starts with the fan visible (its rAF callback, as above) and `painted` the frame after it, by when the main thread has
 * drawn the fan's first frame; both from the pointer-down and from the click. A fan built ahead of the click and kept
 * hidden (`visibility: hidden` on the overlay) is not shown until the click makes it visible. Medians in
 * `starts.txt`, every run in `starts.json`. `--runs` is the number of fresh pages (default 5 here).
 *
 * `--shots` instead writes the parity shots at 8 cards: the deck at rest, the fan landed, and a face opened, at 1280
 * and 390, light and dark, `<out>/shots/<width>-<theme>-<state>.png`. Chrome is the keyring-free launch the repo
 * requires (DECISIONS 34).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const valued = new Set(["--counts", "--profiles", "--runs", "--css", "--press-ms"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = positional[0] ?? "http://127.0.0.1:3417";
const out = path.resolve(positional[1] ?? ".local/cards-shots/fan-motion/run");
const counts = arg("--counts", "8,12,20").split(",").map(Number);
const profiles = arg("--profiles", "desktop,phone").split(",");
const runs = Number(arg("--runs", process.argv.includes("--starts") ? "5" : "3"));
const shots = process.argv.includes("--shots");
const starts = process.argv.includes("--starts");
const pressMs = Number(arg("--press-ms", "0"));
// An experiment: a stylesheet laid over the page's own (`--css <file>`), to attribute a cost before changing the code.
const extraCss = arg("--css", "") ? readFileSync(arg("--css", ""), "utf8") : "";
// `--save-traces` keeps each full trace (`trace-<profile>-<n>-<move>-<time>.json`), to read in DevTools.
let saveTraces = "";
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const CACHE = path.resolve(out, "../net-cache");
mkdirSync(out, { recursive: true });
mkdirSync(CACHE, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PROFILES = {
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, throttle: 1 },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, throttle: 4 },
};

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

/** Every outside address from the cache, fetched once; a repeat's `fan=` query shares its original's bytes. */
async function cached(route) {
  const url = route.request().url();
  if (url.startsWith(base)) return route.continue();
  const key = url.replace(/([?&])fan=\d+(&|$)/, (_, lead, tail) => (tail ? lead : "")).replace(/[?&]$/, "");
  const file = path.join(CACHE, createHash("sha1").update(key).digest("hex"));
  if (existsSync(`${file}.json`)) {
    const meta = JSON.parse(readFileSync(`${file}.json`, "utf8"));
    return route.fulfill({ status: meta.status, headers: { "content-type": meta.type, "access-control-allow-origin": "*" }, body: readFileSync(file) });
  }
  try {
    const response = await route.fetch({ url: key, timeout: 20000 });
    const body = await response.body();
    const type = response.headers()["content-type"] ?? "application/octet-stream";
    if (response.ok()) {
      writeFileSync(file, body);
      writeFileSync(`${file}.json`, JSON.stringify({ url: key, status: response.status(), type }));
    }
    return route.fulfill({ status: response.status(), headers: { "content-type": type, "access-control-allow-origin": "*" }, body });
  } catch {
    return route.abort();
  }
}

/**
 * The page's frame recorder: every animation frame's time, and whether the fan moved in it, from the inline styles
 * Motion writes (strings only, so the recorder adds no style or layout work to the frame it reads).
 */
const RECORDER = () => {
  const sig = () => {
    let s = "";
    for (const el of document.querySelectorAll(".uc-fan-anchor, .uc-fan-card, .uc-overlay-scrim")) s += `${el.style.transform}|${el.style.opacity}|${el.style.width};`;
    return s;
  };
  const state = { on: false, frames: [], last: "", sig, loaf: [], firstOff: null };
  window.__fan = state;
  // Long animation frames (over 50 ms) while recording: their length and the forced style and layout in their scripts.
  try {
    new PerformanceObserver((list) => {
      if (!state.on) return;
      for (const e of list.getEntries()) state.loaf.push({ t: e.startTime, dur: e.duration, forced: (e.scripts ?? []).reduce((s, x) => s + (x.forcedStyleAndLayoutDuration ?? 0), 0) });
    }).observe({ type: "long-animation-frame", buffered: false });
  } catch {
    // no long-animation-frame entries in this browser
  }
  // A move on the compositor (a transform or opacity Motion handed to the browser) writes no inline style per frame:
  // it shows as a running animation on an element of the overlay. The scrim's blur transition is not the fan moving.
  const isBlur = (a) => String(a.transitionProperty ?? "").includes("backdrop-filter");
  const running = () => document.getAnimations().some((a) => a.playState === "running" && !isBlur(a) && a.effect?.target?.closest?.(".uc-overlay"));
  const blurring = () => document.getAnimations().some((a) => a.playState === "running" && isBlur(a));
  // Whether the scrim draws a blur in this frame (a style read of one element; no layout).
  const blurOn = () => {
    const scrim = document.querySelector(".uc-overlay-scrim");
    return scrim ? getComputedStyle(scrim).backdropFilter !== "none" : false;
  };
  // The pose of a card, from the transform Motion wrote: translate (or translateX and translateY) and rotate (absent is 0).
  const pose = (t) => {
    const num = (re) => Number((t.match(re) ?? [])[1] ?? 0);
    const both = t.match(/translate\((-?[\d.e-]+)px,\s*(-?[\d.e-]+)px\)/);
    return [both ? Number(both[1]) : num(/translateX\((-?[\d.e-]+)/), both ? Number(both[2]) : num(/translateY\((-?[\d.e-]+)/), num(/rotate\((-?[\d.e-]+)/)];
  };
  const tick = (now) => {
    if (state.on) {
      const s = sig();
      // The fan's first frame: how far each fan card is drawn from the deck card it stands in for (they should match).
      if (s && !state.last && state.firstOff === null) {
        const deck = [...document.querySelectorAll(".uc-deck .uc-rcard")];
        let off = 0;
        document.querySelectorAll(".uc-fan-card").forEach((el, i) => {
          const a = pose(el.style.transform);
          const b = pose(deck[i]?.style.transform ?? "");
          off = Math.max(off, ...a.map((v, k) => Math.abs(v - b[k])));
        });
        state.firstOff = Math.round(off * 10) / 10;
      }
      state.frames.push({ t: now, cb: performance.now(), moved: s !== state.last || running(), present: s.length > 0, blur: blurOn(), blurring: blurring() });
      state.last = s;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

async function ready(page) {
  await page.waitForSelector("body[data-gallery-ready='true']", { timeout: 30000 });
  await page.evaluate(async () => {
    const settle = (img) => (img.complete && img.naturalWidth > 0 ? null : new Promise((res) => { img.onload = img.onerror = res; setTimeout(res, 15000); }));
    for (const img of document.querySelectorAll("img")) img.loading = "eager";
    await Promise.all([...document.querySelectorAll("img")].map(settle));
    await document.fonts.ready;
  });
  await sleep(400);
}

/** Waits until nothing of the fan has moved for 12 frames (or 3 s), and returns the frames since the press. */
async function settle(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const began = performance.now();
        const check = () => {
          const frames = window.__fan.frames;
          const lastMoved = frames.findLastIndex((f) => f.moved || f.blurring);
          if ((lastMoved >= 0 && frames.length - 1 - lastMoved >= 12) || performance.now() - began > 3000) {
            window.__fan.on = false;
            resolve({ frames, loaf: window.__fan.loaf, firstOff: window.__fan.firstOff });
          } else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
  );
}

const MAIN = {
  style: ["UpdateLayoutTree", "RecalculateStyles"],
  layout: ["Layout"],
  prePaint: ["PrePaint"],
  paint: ["Paint"],
  layerize: ["Layerize", "UpdateLayer", "UpdateLayerTree", "CompositeLayers"],
  commit: ["Commit"],
  script: ["FunctionCall", "FireAnimationFrame", "EventDispatch", "TimerFire", "RunMicrotasks", "V8.Execute"],
  decode: ["Decode Image", "ImageDecodeTask", "Decode LazyPixelRef", "DecodeImage"],
};
const SCRIPT = new Set(MAIN.script);

/** The trace's events over the move: long tasks, work per frame on the main thread, raster, forced layouts. */
function analyse(trace, markName, startPerf, endPerf) {
  const events = trace.traceEvents ?? trace;
  const mark = events.find((e) => e.name === markName && e.cat?.includes("user_timing"));
  if (!mark) return { error: `no ${markName} in the trace` };
  const pid = mark.pid;
  const threads = new Map();
  for (const e of events) if (e.ph === "M" && e.name === "thread_name" && e.pid === pid) threads.set(e.tid, e.args.name);
  const mainTid = [...threads].find(([, name]) => name === "CrRendererMain")?.[0] ?? mark.tid;
  const t0 = mark.ts;
  const t1 = t0 + (endPerf - startPerf) * 1000;
  const inWindow = (e) => e.ts >= t0 && e.ts <= t1;
  const complete = events.filter((e) => e.ph === "X" && typeof e.dur === "number" && inWindow(e));
  const main = complete.filter((e) => e.pid === pid && e.tid === mainTid);
  const sum = (list) => list.reduce((s, e) => s + e.dur, 0) / 1000;
  const result = { longTasks: [], main: {}, counts: {}, forced: { layout: 0, style: 0, layoutMs: 0 } };
  for (const e of main) if (e.name === "RunTask" && e.dur > 50000) result.longTasks.push(Math.round(e.dur / 100) / 10);
  // Top-level work only: an event inside another of the same family is not counted twice.
  for (const [key, names] of Object.entries(MAIN)) {
    const list = main.filter((e) => names.includes(e.name));
    const top = list.filter((e) => !list.some((o) => o !== e && o.ts <= e.ts && o.ts + o.dur >= e.ts + e.dur && (o.ts < e.ts || o.dur > e.dur)));
    result.main[key] = Math.round(sum(top) * 10) / 10;
    result.counts[key] = top.length;
  }
  const scripts = main.filter((e) => SCRIPT.has(e.name));
  for (const e of main) {
    if (e.name !== "Layout" && e.name !== "UpdateLayoutTree") continue;
    const inside = scripts.some((s) => s.ts <= e.ts && s.ts + s.dur >= e.ts + e.dur);
    if (!inside) continue;
    if (e.name === "Layout") {
      result.forced.layout += 1;
      result.forced.layoutMs += e.dur / 1000;
    } else result.forced.style += 1;
  }
  result.forced.layoutMs = Math.round(result.forced.layoutMs * 10) / 10;
  const raster = complete.filter((e) => e.pid === pid && /RasterTask|Rasterize/.test(e.name) && threads.get(e.tid) !== "CrRendererMain");
  result.raster = Math.round(sum(raster) * 10) / 10;
  // The compositor's own drawing of each frame (software here: the scrim's backdrop blur is applied in it).
  result.draw = Math.round(sum(complete.filter((e) => e.name === "DirectRenderer::DrawFrame")) * 10) / 10;
  // Frames as the compositor saw them: begun, drawn, and the ones DevTools marks dropped.
  const instant = events.filter((e) => inWindow(e) && e.pid === pid);
  result.compositor = {
    begin: instant.filter((e) => e.name === "BeginFrame").length,
    draw: instant.filter((e) => e.name === "DrawFrame").length,
    dropped: instant.filter((e) => e.name === "DroppedFrame").length,
  };
  return result;
}

const CATEGORIES = [
  "-*",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "toplevel",
  "blink.user_timing",
  "viz",
].join(",");

/** The light trace of a frames run: only the compositor's frame events, which cost the page next to nothing. */
const FRAME_CATEGORIES = ["-*", "disabled-by-default-devtools.timeline.frame", "blink.user_timing"];

/**
 * One move: the press, the frames until it settles. `traced` runs it under the full trace (the work per frame);
 * otherwise under the light one (the compositor's frames).
 */
async function measure(page, name, press, traced) {
  const markName = `fan:${name}:${Date.now()}`;
  await page.evaluate(() => {
    window.__fan.frames = [];
    window.__fan.loaf = [];
    window.__fan.firstOff = null;
    window.__fan.last = window.__fan.sig();
    window.__fan.on = true;
  });
  await browser.startTracing(page, { categories: traced ? CATEGORIES.split(",") : FRAME_CATEGORIES });
  const startPerf = await page.evaluate((m) => performance.mark(m).startTime, markName);
  await press();
  const { frames, loaf, firstOff } = await settle(page);
  await sleep(150);
  const raw = await browser.stopTracing();
  const trace = JSON.parse(raw.toString("utf8"));
  if (traced && saveTraces) writeFileSync(path.join(out, `trace-${saveTraces}-${name}-${Date.now()}.json`), raw);
  const moved = frames.filter((f) => f.moved);
  // The open's first moved frame is the fan drawn over the deck where the deck lies; the move proper starts at the next
  // frame that moves. Between the two the fan holds still (the frames it took to draw it): `hold`, not counted as drops.
  const first = name === "open" && moved.length > 1 ? moved[1] : moved[0];
  const shown = moved[0];
  const lastMoved = moved[moved.length - 1];
  const inMove = first ? frames.filter((f) => f.t >= first.t && f.t <= lastMoved.t) : [];
  let dropped = 0;
  let worst = 0;
  for (let i = 1; i < inMove.length; i += 1) {
    const dt = inMove[i].t - inMove[i - 1].t;
    worst = Math.max(worst, dt);
    if (dt > 25) dropped += Math.round(dt / 16.667) - 1;
  }
  // The blur's own arrival or leaving: the frames its transition runs in, and the frames it dropped.
  const blurIdx = frames.flatMap((f, i) => (f.blurring ? [i] : []));
  const blurSpan = blurIdx.length ? frames.slice(blurIdx[0], blurIdx[blurIdx.length - 1] + 2) : [];
  let blurDropped = 0;
  for (let i = 1; i < blurSpan.length; i += 1) {
    const dt = blurSpan[i].t - blurSpan[i - 1].t;
    if (dt > 25) blurDropped += Math.round(dt / 16.667) - 1;
  }
  const endPerf = lastMoved ? lastMoved.cb + 17 : startPerf + 500;
  const found = analyse(trace, markName, startPerf, endPerf);
  const frameCount = Math.max(1, inMove.length);
  const perFrame = {};
  if (found.main) for (const [k, v] of Object.entries(found.main)) perFrame[k] = Math.round((v / frameCount) * 100) / 100;
  return {
    name,
    traced,
    shown: shown ? Math.round(shown.cb - startPerf) : null,
    hold: shown && first ? Math.round(first.cb - shown.cb) : null,
    frameLog: frames.map((f) => [Math.round((f.t - startPerf) * 10) / 10, Math.round((f.cb - startPerf) * 10) / 10, f.moved ? 1 : 0, f.blur ? 1 : 0, f.blurring ? 1 : 0]),
    start: first ? Math.round(first.cb - startPerf) : null,
    moveMs: first ? Math.round(lastMoved.t - first.t) : 0,
    frames: inMove.length,
    dropped,
    worstFrame: Math.round(worst * 10) / 10,
    blurInMove: inMove.filter((f) => f.blur).length,
    blurFrames: blurSpan.length ? blurSpan.length - 1 : 0,
    blurMs: blurSpan.length ? Math.round(blurSpan[blurSpan.length - 1].t - blurSpan[0].t) : 0,
    blurDropped,
    firstOff,
    longFrames: loaf.filter((e) => e.t >= startPerf - 5).map((e) => Math.round(e.dur)),
    loafForcedMs: Math.round(loaf.filter((e) => e.t >= startPerf - 5).reduce((s, e) => s + e.forced, 0) * 10) / 10,
    ...found,
    perFrame,
    rasterPerFrame: found.raster !== undefined ? Math.round((found.raster / frameCount) * 100) / 100 : null,
    drawPerFrame: found.draw !== undefined ? Math.round((found.draw / frameCount) * 100) / 100 : null,
    paintsPerFrame: found.counts ? Math.round(((found.counts.paint ?? 0) / frameCount) * 10) / 10 : null,
  };
}

async function openPage(profileName, n, theme = "light") {
  const profile = PROFILES[profileName];
  const context = await browser.newContext({ viewport: profile.viewport, deviceScaleFactor: profile.deviceScaleFactor, isMobile: profile.isMobile ?? false, hasTouch: profile.hasTouch ?? false, colorScheme: theme, reducedMotion: "no-preference" });
  await context.route("**/*", cached);
  const page = await context.newPage();
  await page.addInitScript(RECORDER);
  await page.goto(`${base}/dev-cards/gallery-fan-motion.html?n=${n}&theme=${theme}`);
  await ready(page);
  if (extraCss) await page.addStyleTag({ content: extraCss });
  const cdp = await context.newCDPSession(page);
  if (profile.throttle > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.throttle });
  return { context, page, cdp };
}

/** The fan card that leafing opens: the middle one, then the next. */
const faceClick = (page, which) =>
  page.evaluate((k) => {
    const cards = [...document.querySelectorAll(".uc-fan-card")];
    cards[Math.min(cards.length - 1, Math.floor(cards.length / 2) + k)]?.click();
  }, which);

async function measureAll() {
  const all = [];
  for (const profileName of profiles) {
    for (const n of counts) {
      const { context, page } = await openPage(profileName, n);
      saveTraces = process.argv.includes("--save-traces") ? `${profileName}-${n}` : "";
      const runsOut = [];
      // The frames come from runs under the light trace (a full trace slows the page it records); the last run takes
      // the full trace, for the work per frame.
      for (let run = 0; run <= runs; run += 1) {
        const traced = run === runs;
        const moves = [];
        moves.push(await measure(page, "open", () => page.click(".uc-deck"), traced));
        await sleep(600);
        moves.push(await measure(page, "face", () => faceClick(page, 0), traced));
        await sleep(300);
        moves.push(await measure(page, "back", () => page.keyboard.press("Escape"), traced));
        await sleep(300);
        moves.push(await measure(page, "face", () => faceClick(page, 1), traced));
        await sleep(300);
        moves.push(await measure(page, "back", () => page.keyboard.press("Escape"), traced));
        await sleep(300);
        moves.push(await measure(page, "close", () => page.keyboard.press("Escape"), traced));
        await sleep(700);
        runsOut.push(moves);
        console.log(profileName, n, traced ? "traced:" : `run ${run + 1}:`, moves.map((m) => `${m.name} start ${m.start} move ${m.moveMs} frames ${m.frames} dropped ${m.dropped} worst ${m.worstFrame} long [${m.longTasks}] forced ${m.forced?.layout}`).join(" | "));
      }
      all.push({ profile: profileName, n, runs: runsOut });
      await context.close();
    }
  }
  writeFileSync(path.join(out, "measure.json"), `${JSON.stringify(all, null, 1)}\n`);
  writeFileSync(path.join(out, "summary.txt"), summarise(all));
  console.log(summarise(all));
}

const median = (values) => {
  const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};

/** One table: per profile, count and move, the median over runs (and over both faces for leafing). */
function summarise(all) {
  const rows = [["profile", "n", "move", "first frame off deck (px or deg)", "shown ms", "hold ms", "start ms", "move ms", "frames", "dropped", "worst ms", "long frames", "forced ms", "long tasks (traced)", "forced layouts (traced)", "style/f", "layout/f", "prepaint/f", "paint/f", "paints/f", "layerize/f", "commit/f", "script/f", "raster/f", "draw/f", "compositor drawn", "compositor dropped", "blur in move", "blur ms", "blur frames", "blur dropped"]];
  for (const entry of all) {
    for (const name of ["open", "face", "back", "close"]) {
      const all = entry.runs.flatMap((moves) => moves.filter((m) => m.name === name));
      const list = all.filter((m) => !m.traced);
      const traced = all.filter((m) => m.traced);
      const pf = (k) => median(traced.map((m) => m.perFrame?.[k]));
      rows.push([
        entry.profile,
        entry.n,
        name,
        name === "open" ? median(list.map((m) => m.firstOff)) : "",
        median(list.map((m) => m.shown)),
        name === "open" ? median(list.map((m) => m.hold)) : "",
        median(list.map((m) => m.start)),
        median(list.map((m) => m.moveMs)),
        median(list.map((m) => m.frames)),
        median(list.map((m) => m.dropped)),
        median(list.map((m) => m.worstFrame)),
        list.map((m) => m.longFrames.join("+") || "0").join(" "),
        median(list.map((m) => m.loafForcedMs)),
        traced.map((m) => (m.longTasks ?? []).join("+") || "0").join(" "),
        median(traced.map((m) => m.forced?.layout)),
        pf("style"),
        pf("layout"),
        pf("prePaint"),
        pf("paint"),
        median(traced.map((m) => m.paintsPerFrame)),
        pf("layerize"),
        pf("commit"),
        pf("script"),
        median(traced.map((m) => m.rasterPerFrame)),
        median(traced.map((m) => m.drawPerFrame)),
        median(list.map((m) => m.compositor?.draw)),
        median(list.map((m) => m.compositor?.dropped)),
        median(list.map((m) => m.blurInMove)),
        median(list.map((m) => m.blurMs)),
        median(list.map((m) => m.blurFrames)),
        median(list.map((m) => m.blurDropped)),
      ]);
    }
  }
  return `${rows.map((r) => r.join("\t")).join("\n")}\n`;
}

async function shootAll() {
  const dir = path.join(out, "shots");
  mkdirSync(dir, { recursive: true });
  for (const profileName of profiles) {
    for (const theme of ["light", "dark"]) {
      const { context, page } = await openPage(profileName, 8, theme);
      const width = PROFILES[profileName].viewport.width;
      await page.locator("[data-ui-cards='mount']").screenshot({ path: path.join(dir, `${width}-${theme}-deck.png`), animations: "disabled" });
      await page.click(".uc-deck");
      await sleep(1500);
      await page.screenshot({ path: path.join(dir, `${width}-${theme}-fan.png`) });
      await faceClick(page, 0);
      await sleep(1200);
      await page.screenshot({ path: path.join(dir, `${width}-${theme}-face.png`) });
      await page.keyboard.press("Escape");
      await sleep(800);
      await page.screenshot({ path: path.join(dir, `${width}-${theme}-back.png`) });
      await page.keyboard.press("Escape");
      await sleep(1200);
      await page.locator("[data-ui-cards='mount']").screenshot({ path: path.join(dir, `${width}-${theme}-closed.png`), animations: "disabled" });
      await context.close();
    }
  }
  console.log(`shots in ${dir}`);
}

/**
 * The open's start, armed before each press: the pointer-down, the click, the first frame that starts with the fan
 * visible, and the frame after it. Strings and the overlay's own inline style only: no layout read.
 */
const START_RECORDER = () => {
  window.__armStart = () => {
    const s = { down: null, click: null, shown: null, painted: null };
    window.__start = s;
    addEventListener("pointerdown", () => (s.down ??= performance.now()), { capture: true, once: true });
    addEventListener("click", () => (s.click ??= performance.now()), { capture: true, once: true });
    const visible = () => {
      const o = document.querySelector(".uc-overlay");
      return o !== null && o.style.visibility !== "hidden" && o.querySelector(".uc-rcard") !== null;
    };
    const tick = () => {
      if (s.shown === null) {
        if (visible()) s.shown = performance.now();
        requestAnimationFrame(tick);
      } else if (s.painted === null) s.painted = performance.now();
    };
    requestAnimationFrame(tick);
  };
};

/**
 * A press on the deck held for `ms`: a mouse button on the desktop, a finger on the phone. The release is sent `ms`
 * after the press whatever the page is doing, as a hand lets go: the press is not awaited first (CDP answers an input
 * event once the page has handled it, so awaiting it would hold the button down for as long as the page works on it).
 */
async function pressDeck(page, cdp, profileName, ms) {
  const box = await page.locator(".uc-deck").boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const touch = PROFILES[profileName].hasTouch;
  if (!touch) await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const down = touch
    ? cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
    : cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await sleep(ms);
  const up = touch
    ? cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    : cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await Promise.all([down, up]);
}

async function oneStart(page, cdp, profileName) {
  await page.evaluate(() => window.__armStart());
  await pressDeck(page, cdp, profileName, pressMs);
  const s = await page.waitForFunction(() => (window.__start.painted !== null ? window.__start : null), null, { timeout: 5000, polling: 50 }).then((h) => h.jsonValue());
  const ms = (a, b) => (a === null || b === null ? null : Math.round(b - a));
  return { pressToClick: ms(s.down, s.click), downShown: ms(s.down, s.shown), downPainted: ms(s.down, s.painted), clickShown: ms(s.click, s.shown), clickPainted: ms(s.click, s.painted) };
}

async function startsAll() {
  const all = [];
  const rows = [["profile", "n", "open", "press ms", "down→shown", "down→painted", "click→shown", "click→painted"]];
  for (const profileName of profiles) {
    for (const n of counts) {
      const opens = [[], []];
      for (let run = 0; run < runs; run += 1) {
        const { context, page, cdp } = await openPage(profileName, n);
        await page.evaluate(START_RECORDER);
        for (const k of [0, 1]) {
          opens[k].push(await oneStart(page, cdp, profileName));
          await sleep(700);
          await page.keyboard.press("Escape");
          await sleep(1200);
        }
        await context.close();
      }
      all.push({ profile: profileName, n, pressMs, opens });
      opens.forEach((list, k) => {
        rows.push([profileName, n, k + 1, median(list.map((r) => r.pressToClick)), ...["downShown", "downPainted", "clickShown", "clickPainted"].map((key) => median(list.map((r) => r[key])))]);
      });
      console.log(profileName, n, opens.map((list, k) => `open ${k + 1}: ${list.map((r) => `${r.downShown}/${r.downPainted}`).join(" ")}`).join(" | "));
    }
  }
  writeFileSync(path.join(out, "starts.json"), `${JSON.stringify(all, null, 1)}\n`);
  const text = `${rows.map((r) => r.join("\t")).join("\n")}\n`;
  writeFileSync(path.join(out, "starts.txt"), text);
  console.log(text);
}

try {
  if (shots) await shootAll();
  else if (starts) await startsAll();
  else await measureAll();
} finally {
  await browser.close();
}
