/**
 * How smoothly the Add an account dialog's cards scroll (`gallery-add-account.html`), measured with a Chrome trace.
 * For each case it opens the chooser on All providers, reads how the card list is composited (its layers and why, the
 * scroll listeners on the document), then scrolls the list down and back up while tracing, and prints one JSON line:
 *
 * - `frames`: the DevTools frame track's drawn and dropped frames in the scroll (`devtools`, the Performance panel's
 *   count), and the pipeline's own reports (`PipelineReporter`): presented, dropped and the share dropped.
 * - `raf`: the page's own frames (requestAnimationFrame): intervals over 20, 33 and 50 ms, the 95th centile and the
 *   longest, and frames in which the list did not move while the scroll was still going.
 * - `scrollLatency`: from each scroll update's input to the frame that showed it (`EventLatency`).
 * - `main`, `paints`, `invalidations` and `threadsPerFrame`: milliseconds per presented frame on the renderer's main
 *   thread by event (paint, pre-paint, layerize, events) and on every other thread (the compositor, the raster
 *   workers, the GPU process's), the main thread's long tasks (over 50 ms), and what was painted and invalidated.
 *
 * The cases are a desktop at 100 % (`dsf1`, scrolled by wheel notches as a mouse does and by a touchpad-like
 * gesture), the same with Chrome preferring sharp text to compositing as Windows does at 100 % (`lcd`), a desktop at
 * 200 %, and a phone at 390 px by touch. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-add-account.scroll.mjs http://127.0.0.1:3434 [case ...]
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Vite serves React's development
 * build, so main-thread numbers are higher than a production build's; compare runs with each other, not with mai.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const only = new Set(process.argv.slice(3));
const PREFER_LCD = "--disable-prefer-compositing-to-lcd-text";
const PHONE_FLAGS = "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1";
const CASES = [
  { name: "desktop-dsf1-wheel", width: 1280, height: 860, dsf: 1, input: "wheel", args: [] },
  { name: "desktop-dsf1-gesture", width: 1280, height: 860, dsf: 1, input: "mouse", args: [] },
  { name: "desktop-lcd-wheel", width: 1280, height: 860, dsf: 1, input: "wheel", args: [PREFER_LCD] },
  { name: "desktop-lcd-gesture", width: 1280, height: 860, dsf: 1, input: "mouse", args: [PREFER_LCD] },
  { name: "desktop-dsf2-wheel", width: 1280, height: 860, dsf: 2, input: "wheel", args: [] },
  { name: "phone-touch", width: 390, height: 844, dsf: 3, input: "touch", touch: true, args: [PHONE_FLAGS] },
].filter((entry) => only.size === 0 || only.has(entry.name));
/**
 * Experiments, as `SCROLL_VARIANTS=as-is,opaque,...`: each one a stylesheet laid over the dialog once it is open, so
 * one run shows which property costs the frames. `as-is` is the dialog as it ships.
 */
const LIST = "[data-add-account-results]";
const VARIANT_CSS = {
  "as-is": "",
  opaque: `:has(> ${LIST}) { background-color: hsl(var(--background)) !important; }`,
  "no-mask": `:has(> ${LIST}) { mask-image: none !important; -webkit-mask-image: none !important; }`,
  "opaque-no-mask": `:has(> ${LIST}) { background-color: hsl(var(--background)) !important; mask-image: none !important; -webkit-mask-image: none !important; }`,
  "no-shadow": `[data-provider-card] { box-shadow: none !important; transition: none !important; }`,
  "no-isolate": `:has(> ${LIST}) { isolation: auto !important; }`,
  clear: `:has(> ${LIST}) { background-color: transparent !important; }`,
  "clear-no-isolate": `:has(> ${LIST}) { background-color: transparent !important; isolation: auto !important; }`,
};
const VARIANTS = (process.env.SCROLL_VARIANTS ?? "as-is").split(",").filter((name) => name in VARIANT_CSS);

const CATEGORIES = [
  "-*",
  "toplevel",
  "benchmark",
  "cc",
  "viz",
  "input",
  "blink.user_timing",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "disabled-by-default-devtools.timeline.invalidationTracking",
];
/** Main-thread work that a scroll should not need. */
const MAIN_WORK = ["Paint", "PrePaint", "Layout", "UpdateLayoutTree", "Layerize", "UpdateLayer", "EventDispatch", "FunctionCall", "FireAnimationFrame", "HitTest"];

const round = (value, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const centile = (values, p) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

/** How the card list is drawn before it moves: its styles, its compositor layers and the scroll listeners. */
async function inspect(page, cdp) {
  const styles = await page.evaluate(() => {
    const list = document.querySelector("[data-add-account-results]")?.parentElement;
    if (!list) return null;
    const style = getComputedStyle(list);
    const card = document.querySelector("[data-provider-card]");
    return {
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
      box: [list.offsetWidth, list.offsetHeight],
      cards: document.querySelectorAll("[data-provider-card]").length,
      overflowY: style.overflowY,
      overscroll: style.overscrollBehaviorY,
      background: style.backgroundColor,
      mask: style.maskImage || style.webkitMaskImage,
      contain: style.contain,
      cardShadow: card ? getComputedStyle(card).boxShadow : null,
    };
  });
  await cdp.send("DOM.enable");
  await cdp.send("DOM.getDocument", { depth: 0 });
  const { result } = await cdp.send("Runtime.evaluate", {
    expression: "document.querySelector('[data-add-account-results]').parentElement",
  });
  const { node } = await cdp.send("DOM.describeNode", { objectId: result.objectId });
  const layers = await new Promise((resolve) => {
    const done = (event) => event.layers && resolve(event.layers);
    cdp.on("LayerTree.layerTreeDidChange", done);
    void cdp.send("LayerTree.enable").then(() =>
      // A settled page commits nothing, so nothing would report the layers: nudge the list a pixel and back.
      page.evaluate(() => {
        const list = document.querySelector("[data-add-account-results]").parentElement;
        list.scrollTop = 1;
        requestAnimationFrame(() => (list.scrollTop = 0));
      }),
    );
    setTimeout(() => resolve([]), 4000);
  });
  // The list's own scroll layer: one that names the list, or (a layer often carries no node) one composited for
  // overflow scrolling at the list's size.
  const [width, height] = styles?.box ?? [0, 0];
  const own = [];
  const reasons = [];
  for (const layer of layers) {
    const answer = await cdp.send("LayerTree.compositingReasons", { layerId: layer.layerId }).catch(() => ({}));
    const ids = answer.compositingReasonIds ?? answer.compositingReasons ?? [];
    const sized = Math.abs(layer.width - width) <= 2 && Math.abs(layer.height - height) <= 2;
    if (layer.backendNodeId === node.backendNodeId || (sized && ids.includes("OverflowScrolling"))) {
      own.push(layer);
      reasons.push(...ids);
    }
  }
  await cdp.send("LayerTree.disable");
  const listeners = [];
  for (const expression of ["document", "window"]) {
    const target = await cdp.send("Runtime.evaluate", { expression });
    const { listeners: found } = await cdp.send("DOMDebugger.getEventListeners", { objectId: target.result.objectId });
    for (const entry of found) {
      if (["wheel", "mousewheel", "touchmove", "touchstart", "scroll"].includes(entry.type)) {
        listeners.push(`${expression}:${entry.type}${entry.passive ? ":passive" : ""}`);
      }
    }
  }
  // Where the compositor has to ask the main thread: regions that repaint on scroll, and blocking input handlers.
  const mainThreadRegions = {};
  for (const layer of layers) {
    for (const rect of layer.scrollRects ?? []) {
      const key = `${rect.type}:${Math.round(rect.rect.width)}x${Math.round(rect.rect.height)}`;
      mainThreadRegions[key] = (mainThreadRegions[key] ?? 0) + 1;
    }
  }
  return {
    ...styles,
    layers: layers.length,
    mainThreadRegions,
    listComposited: own.length > 0,
    listLayerReasons: [...new Set(reasons)],
    listeners,
  };
}

/**
 * Scrolls the card list down and back up: by wheel notches 60 ms apart (a quick turn of a mouse wheel), by a
 * touchpad-like gesture (`mouse`), or on a phone by finger drags (`touch`), each a flick of 600 px.
 */
async function scroll(page, cdp, input, box) {
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  if (input === "wheel") {
    await page.mouse.move(x, y);
    for (const direction of [1, -1]) {
      for (let notch = 0; notch < 24; notch += 1) {
        await page.mouse.wheel(0, 100 * direction);
        await page.waitForTimeout(60);
      }
      await page.waitForTimeout(400);
    }
    return;
  }
  if (input === "touch") {
    for (const direction of [1, 1, 1, -1, -1, -1]) {
      const from = direction > 0 ? y + 200 : y - 200;
      const point = (dy) => [{ x, y: Math.round(from + dy), id: 1 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) });
      for (let step = 1; step <= 30; step += 1) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(-direction * step * 13) });
        await page.waitForTimeout(16);
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(500);
    }
    return;
  }
  for (const direction of [1, -1]) {
    await cdp.send("Input.synthesizeScrollGesture", {
      x,
      y,
      xDistance: 0,
      yDistance: -2400 * direction,
      speed: 1600,
      gestureSourceType: input,
      preventFling: true,
    });
    await page.waitForTimeout(300);
  }
}

/** An async slice's key: begin and end share it. */
const sliceKey = (event) => `${event.pid}:${event.cat}:${event.name}:${event.id ?? event.id2?.local ?? event.id2?.global ?? ""}`;

/** Async slices of one name in the window, begin and end paired, with both halves' arguments merged. */
function slices(events, name, inWindow) {
  const open = new Map();
  const done = [];
  for (const event of events) {
    if (event.name !== name) continue;
    if (event.ph === "b") open.set(sliceKey(event), event);
    else if (event.ph === "e") {
      const begin = open.get(sliceKey(event));
      if (!begin || !inWindow(begin)) continue;
      open.delete(sliceKey(event));
      done.push({ ms: (event.ts - begin.ts) / 1000, args: { ...begin.args, ...event.args } });
    }
  }
  return done;
}

const tally = (table, key, by = 1) => {
  table[key] = (table[key] ?? 0) + by;
};
const top = (table, count, scale = 1) =>
  Object.fromEntries(
    Object.entries(table)
      .sort((a, b) => b[1] - a[1])
      .slice(0, count)
      .map(([name, value]) => [name, round(value / scale)]),
  );

function summarise(trace, samples) {
  const events = trace.traceEvents ?? trace;
  const marks = Object.fromEntries(
    events.filter((event) => event.name === "scroll-start" || event.name === "scroll-end").map((event) => [event.name, event.ts]),
  );
  const from = marks["scroll-start"];
  const to = marks["scroll-end"];
  const inWindow = (event) => event.ts >= from && event.ts <= to;
  const threads = new Map();
  const processes = new Map();
  for (const event of events) {
    if (event.ph === "M" && event.name === "thread_name") threads.set(`${event.pid}:${event.tid}`, event.args.name);
    if (event.ph === "M" && event.name === "process_name") processes.set(event.pid, event.args.name);
  }
  const rendererPid = events.find((event) => event.name === "scroll-start")?.pid;
  const threadOf = (event) => (threads.get(`${event.pid}:${event.tid}`) ?? "?").replace(/\d+$/, "");

  // The compositor's frames: PipelineReporter's slices, each ending presented or dropped (the state is on the end).
  // The pipeline's own reports, forks aside (headless marks few frames as affecting smoothness, so all are kept).
  const states = {};
  const scrollStates = {};
  for (const frame of slices(events, "PipelineReporter", inWindow)) {
    const reporter = frame.args.frame_reporter ?? frame.args.chrome_frame_reporter ?? {};
    if (reporter.frame_type === "FORKED") continue;
    tally(states, reporter.state ?? "unknown");
    if (reporter.scroll_state) tally(scrollStates, reporter.scroll_state);
  }
  // The DevTools frame track's events, by name, as a second count of frames.
  const frameEvents = {};
  for (const event of events) {
    if (event.cat?.includes("devtools.timeline.frame") && inWindow(event)) tally(frameEvents, `${event.name}:${event.ph}`);
  }
  const reporterSample = events.filter((event) => event.name === "PipelineReporter" && inWindow(event)).slice(0, 3);
  const presented = (states.STATE_PRESENTED_ALL ?? 0) + (states.STATE_PRESENTED_PARTIAL ?? 0);
  const dropped = states.STATE_DROPPED ?? 0;
  const drawn = frameEvents["DrawFrame:I"] ?? 0;
  // Input to the frame that showed it, for each scroll update (EventLatency).
  const latency = {};
  for (const slice of slices(events, "EventLatency", inWindow)) {
    const type = slice.args.event_latency?.event_type ?? slice.args.data?.type ?? "unknown";
    if (!/SCROLL_UPDATE/.test(type)) continue;
    (latency[type] ??= []).push(slice.ms);
  }
  const latencyOf = Object.fromEntries(
    Object.entries(latency).map(([type, list]) => [
      type,
      { count: list.length, p50: round(centile(list, 50), 1), p95: round(centile(list, 95), 1), max: round(Math.max(...list), 1) },
    ]),
  );

  // Work per thread: the renderer's main thread by event, its other threads and the GPU process by thread.
  const main = {};
  const paintTargets = {};
  const invalidations = {};
  const byThread = {};
  const longTasks = [];
  let mainBusy = 0;
  for (const event of events) {
    if (!inWindow(event)) continue;
    if (event.cat?.includes("invalidationTracking") && event.pid === rendererPid) {
      const data = event.args?.data ?? {};
      tally(invalidations, `${event.name}:${data.reason ?? data.cause?.reason ?? "?"}:${data.nodeName ?? ""}`.slice(0, 90));
      continue;
    }
    if (event.ph !== "X") continue;
    const ms = (event.dur ?? 0) / 1000;
    const thread = threadOf(event);
    if (event.pid === rendererPid && thread === "CrRendererMain") {
      if (event.name === "ThreadControllerImpl::RunTask") {
        mainBusy += ms;
        if (ms > 50) longTasks.push(round(ms, 1));
      }
      if (MAIN_WORK.includes(event.name)) tally(main, event.name === "EventDispatch" ? `EventDispatch:${event.args?.data?.type ?? "?"}` : event.name, ms);
      if (event.name === "Paint") tally(paintTargets, String(event.args?.data?.nodeName ?? event.args?.data?.nodeId ?? "?").slice(0, 60));
    } else if (event.name === "ThreadControllerImpl::RunTask" || event.name === "TaskGraphRunner::RunTask") {
      const owner = event.pid === rendererPid ? "renderer" : (processes.get(event.pid) ?? String(event.pid));
      tally(byThread, `${owner}/${thread}`, ms);
    }
  }
  // Per frame drawn: the DevTools frame track's DrawFrame, which counts each frame the compositor drew.
  const frames = Math.max(1, drawn || presented);

  // The page's own frames while the list moved.
  const moving = samples.filter((sample, index) => index > 0 && sample.top !== samples[index - 1].top);
  const first = moving.length ? samples.indexOf(moving[0]) : 0;
  const last = moving.length ? samples.indexOf(moving.at(-1)) : 0;
  const span = samples.slice(Math.max(0, first - 1), last + 1);
  const intervals = span.slice(1).map((sample, index) => sample.t - span[index].t);
  const still = span.slice(1).filter((sample, index) => sample.top === span[index].top).length;
  return {
    frames: {
      presented,
      dropped,
      droppedShare: round(dropped / Math.max(1, presented + dropped), 3),
      scrollStates,
      devtools: { drawn, dropped: frameEvents["DroppedFrame:I"] ?? 0 },
    },
    ...(process.env.SCROLL_DEBUG ? { reporterSample } : {}),
    scrollLatency: latencyOf,
    raf: {
      frames: intervals.length,
      over20: intervals.filter((ms) => ms > 20).length,
      over33: intervals.filter((ms) => ms > 33.4).length,
      over50: intervals.filter((ms) => ms > 50).length,
      p95: round(centile(intervals, 95), 1),
      max: round(Math.max(0, ...intervals), 1),
      stillWhileScrolling: still,
    },
    main: { busyPerFrame: round(mainBusy / frames), longTasks, ...top(main, 12, frames) },
    paints: { count: Object.values(paintTargets).reduce((sum, n) => sum + n, 0), targets: top(paintTargets, 6) },
    invalidations: top(invalidations, 10),
    threadsPerFrame: top(byThread, 10, frames),
  };
}

let failures = 0;
for (const entry of CASES.flatMap((one) => VARIANTS.map((variant) => ({ ...one, variant })))) {
  const browser = await chromium.launch({ args: ["--no-first-run", ...entry.args] });
  try {
    const context = await browser.newContext({
      viewport: { width: entry.width, height: entry.height },
      deviceScaleFactor: entry.dsf,
      hasTouch: Boolean(entry.touch),
      isMobile: Boolean(entry.touch),
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.goto(`${base}/dev-cards/gallery-add-account.html?theme=light`, { waitUntil: "networkidle" });
    await page.waitForSelector("body[data-gallery-ready]");
    await page.getByRole("button", { name: "Add an account" }).first().click();
    await page.locator("[data-provider-card]").first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (VARIANT_CSS[entry.variant]) await page.addStyleTag({ content: VARIANT_CSS[entry.variant] });
    await page.waitForTimeout(900);
    const cdp = await context.newCDPSession(page);
    const before = await inspect(page, cdp);
    // SCROLL_SHOTS=<dir>: the top of the list at rest and scrolled 120 px, where the edge fade shows, to compare looks.
    if (process.env.SCROLL_SHOTS && !entry.touch && entry.variant === "as-is") {
      const list = page.locator("[data-add-account-results]").locator("..");
      const rect = await list.boundingBox();
      const clip = { x: rect.x, y: rect.y - 8, width: rect.width, height: 140 };
      for (const theme of ["light", "dark"]) {
        await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
        for (const top of [0, 120]) {
          await list.evaluate((el, value) => (el.scrollTop = value), top);
          await page.waitForTimeout(250);
          await page.screenshot({ path: `${process.env.SCROLL_SHOTS}/${entry.name}-${theme}-top${top}.png`, clip });
        }
      }
      await page.evaluate(() => document.documentElement.classList.remove("dark"));
      await list.evaluate((el) => (el.scrollTop = 0));
      await page.waitForTimeout(250);
    }
    const box = await page.locator("[data-add-account-results]").evaluate((el) => {
      const rect = el.parentElement.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: Math.min(rect.height, window.innerHeight - rect.y) };
    });
    // The page's frames, sampled with the list's scroll position, from before the first notch to after the last.
    await page.evaluate(() => {
      const list = document.querySelector("[data-add-account-results]").parentElement;
      window.__scrollSamples = [];
      const tick = (t) => {
        window.__scrollSamples.push({ t, top: list.scrollTop });
        if (!window.__scrollSamplesDone) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await browser.startTracing(page, { categories: CATEGORIES });
    await page.evaluate(() => performance.mark("scroll-start"));
    await scroll(page, cdp, entry.input, box);
    await page.evaluate(() => performance.mark("scroll-end"));
    const trace = JSON.parse((await browser.stopTracing()).toString("utf8"));
    const samples = await page.evaluate(() => {
      window.__scrollSamplesDone = true;
      return window.__scrollSamples;
    });
    const reached = Math.max(...samples.map((sample) => sample.top));
    console.log(JSON.stringify({ case: entry.name, variant: entry.variant, list: before, reached, ...summarise(trace, samples), errors }));
    await context.close();
  } catch (error) {
    failures += 1;
    console.log(JSON.stringify({ case: entry.name, variant: entry.variant, error: String(error?.stack ?? error) }));
  }
  await browser.close();
}
console.log(JSON.stringify({ failures }));
process.exit(failures > 0 ? 1 : 0);
