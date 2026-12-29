/**
 * Plays the smooth chat's test page (gallery-smooth-chat.tsx) in a real browser and holds every frame to the limits: a
 * followed line never jumps, new text is never cut and never nearer to the line under the reply than in the finished
 * reply, the text box and a button under the pointer stay still, a queued message is always somewhere, and nothing is
 * left moving at rest. Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3451 --strictPort`):
 *
 *   node dev-cards/gallery-smooth-chat.check.mjs http://127.0.0.1:3451 <out dir> <label>
 *
 * `ONLY=page-light` runs one view; `PLAY=first,approval` plays only those scenes, in that order; `FAULT=cut` puts in the drawing's fault, which must fail on the gap; `STRIPS=1`
 * also writes a strip of consecutive frames at full size round a wrapped line, a list item and a card; `EXPECT=0`
 * records and expects nothing. Writes `<label>.json`, prints a summary and exits 1 on any failure.
 *
 * `TIMES=1` plays three scenes in real time instead and prints the time between frames, for comparing two builds on one
 * machine; `SLOW=4` with it has the browser run its page's code four times slower.
 *
 * "Today" is the same page over the code without the change: copy the `gallery-smooth-chat*` files into a checkout of
 * it and serve that.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3451";
const out = path.resolve(process.argv[3] ?? "smooth-chat-check");
const label = process.argv[4] ?? "check";
const { ONLY, PLAY, FAULT, STRIPS, EXPECT, TIMES, SLOW, CARDS_CHROME } = process.env;
mkdirSync(out, { recursive: true });

const PAGE = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const VIEWS = {
  "page-light": { ...PAGE, theme: "light" },
  "page-dark": { ...PAGE, theme: "dark" },
  "phone-light": { ...PHONE, theme: "light" },
  "phone-dark": { ...PHONE, theme: "dark" },
  "page-still": { ...PAGE, theme: "light", reducedMotion: "reduce" },
};
const SCENES = ["first", "take-on", "take-on-answered", "approval", "answer", "long", "queue", "join", "parts", "approval-2", "last", "answer-2", "list", "list-replaced", "two-lists", "two-lists-replaced", "short-rows", "tall-card", "tall-card-gone"];
/** Text streaming: a fixed limit a frame. A card, a message or a reply's first words coming in: a sixth of that move. */
const STREAM_PX = 8;
/** An arrival is over by then: the glide's whole curve is 400 ms. */
const ARRIVAL_FRAMES = 26;
const HALF_PIXEL = 0.5;
const STILL = 0.75;

const steps = (values) => values.slice(1).map((value, i) => (value === null || values[i] === null ? 0 : value - values[i]));
const largest = (values) => values.reduce((most, value) => Math.max(most, Math.abs(value)), 0);

/** The runs of frames in which the line moves, split where it rests for a tenth of a second. */
function movesOf(moved) {
  const moves = [];
  let quiet = Infinity;
  for (const by of moved) {
    if (Math.abs(by) < 0.01) {
      quiet += 1;
      continue;
    }
    if (quiet >= 6) moves.push([]);
    moves[moves.length - 1].push(by);
    quiet = 0;
  }
  return moves;
}

/** The frames in which something taller than a line of text comes into the newest reply, or its row or first words do. */
function arrivalsIn(samples) {
  const frames = [];
  samples.forEach((sample, i) => {
    const before = samples[i - 1];
    if (!before) return;
    const grew = sample.held.height - before.held.height;
    if (sample.held.rows > before.held.rows || (sample.held.reply !== before.held.reply && grew !== 0) || grew > 40) frames.push(i);
  });
  return frames;
}

function judge(name, samples, reduced) {
  // The whole of a move counts, but a step only where the line can be seen.
  const all = steps(samples.map((sample) => sample.line));
  const moved = all.map((by, i) => (samples[i].inView && samples[i + 1].inView ? by : 0));
  const moves = movesOf(moved);
  const faults = [];
  if (name.endsWith("-replaced") && !samples.every((sample) => sample.inView)) faults.push("the text above the list is out of view, so it was not measured");
  const most = largest(moved);
  const whole = largest(movesOf(all).map((move) => move.reduce((sum, by) => sum + by, 0)));
  const streaming = ["first", "long", "parts", "last"].includes(name);
  // While text streams, a sixth of the move is allowed only round an arrival: the reply's row, its first words, or a
  // part (a table, code, a picture) that is taller than a line.
  const arrivals = streaming ? arrivalsIn(samples) : [];
  const limitAt = (i) => {
    if (!streaming) return whole / 6 + STILL;
    const near = arrivals.filter((from) => i >= from - 1 && i < from + ARRIVAL_FRAMES);
    if (near.length === 0) return STREAM_PX + STILL;
    const move = Math.abs(all.slice(near[0] - 1, near[near.length - 1] + ARRIVAL_FRAMES).reduce((sum, by) => sum + by, 0));
    return Math.max(STREAM_PX, move / 6) + STILL;
  };
  const over = moved.map((by, i) => ({ by, i, limit: limitAt(i) })).filter(({ by, limit }) => Math.abs(by) > limit);
  if (!reduced && (whole > 4 || name.endsWith("-replaced")) && over.length > 0) {
    const worst = over.reduce((a, b) => (Math.abs(b.by) - b.limit > Math.abs(a.by) - a.limit ? b : a));
    faults.push(`the line moves ${worst.by.toFixed(1)} px in frame ${worst.i} (limit ${worst.limit.toFixed(1)}; ${over.length} frames over)`);
  }
  if (!reduced && moves.some((move) => Math.min(...move) < -STILL && Math.max(...move) > STILL)) faults.push("the line turns back within a move");
  if (name.startsWith("answer") && !reduced) {
    // The card shrinks with the chat at its end: what is above comes down to it, and what is below stays.
    const up = steps(samples.map((sample) => sample.above));
    const total = Math.abs(up.reduce((sum, by) => sum + by, 0));
    if (samples[0].above === null || total < 4) faults.push("nothing above the card moved, so closing up was not measured");
    if (total > 4 && largest(up) > total / 6 + STILL) faults.push(`the row above the card moves ${largest(up).toFixed(1)} px in one frame of ${total.toFixed(0)}`);
    const down = largest(steps(samples.map((sample) => sample.below)));
    if (down > STILL) faults.push(`the line below the card moves ${down.toFixed(1)} px`);
    if (name === "answer-2" && samples[0].below === null) faults.push("nothing stood below the card, so that was not measured");
  }
  if (name === "tall-card-gone" && !reduced) {
    // Rows come down into view at the top while the chat's end closes up.
    const edge = Math.max(...samples.slice(1).map((sample) => sample.edge));
    if (whole < 200) faults.push(`the card was only ${whole.toFixed(0)} px tall, so few rows came into view`);
    if (edge > whole / 6 + STILL) faults.push(`a row at the top of the view moves ${edge.toFixed(1)} px in one frame of ${whole.toFixed(0)}`);
  }
  const boxes = steps(samples.map((sample) => sample.box));
  if (largest(boxes) > 0.01) faults.push(`the text box's bottom edge moves ${largest(boxes).toFixed(1)} px`);
  const cut = samples.filter((sample) => sample.cut > 0).length;
  if (cut > 0) faults.push(`new text is cut in ${cut} frames`);
  const overlap = Math.max(...samples.map((sample) => sample.overlap));
  if (overlap > 1) faults.push(`two parts of the chat lie ${overlap.toFixed(1)} px over each other`);
  const least = {};
  const last = samples[samples.length - 1];
  for (const sample of samples) for (const [id, gap] of Object.entries(sample.gaps)) least[id] = Math.min(least[id] ?? Infinity, gap);
  // A running reply can end under another id: the newest reply on screen at the end is the one that was written.
  // A list keeps more room under it than words do, and one that is replaced leaves words at the end for a moment.
  const restsAt = [last, ...(name.endsWith("-replaced") ? [samples[0]] : [])].flatMap((sample) => Object.values(sample.gaps).slice(-1));
  const finished = restsAt.length > 0 ? Math.min(...restsAt) : undefined;
  const nearest = Math.min(...Object.values(least));
  if (finished !== undefined && nearest < finished - HALF_PIXEL) faults.push(`text comes to ${nearest.toFixed(1)} px of the line under it (${finished.toFixed(1)} when finished)`);
  if (reduced && samples.some((sample) => sample.moving > 0)) faults.push("rows are eased with reduced motion on");
  if (last.moving > 0) faults.push(`${last.moving} rows still hold a transform at rest`);
  if (name === "join" || name === "queue") {
    const from = samples.findIndex((sample) => sample.queued);
    const nowhere = from < 0 ? samples.length : samples.slice(from).filter((sample) => !sample.queued).length;
    if (nowhere > 0) faults.push(`the queued message is nowhere for ${nowhere} frames`);
  }
  const at = moved.findIndex((by) => Math.abs(by) === most);
  const words = samples.findIndex((sample) => sample.held.words !== samples[0].held.words);
  return { scene: name, at, words, most: +most.toFixed(2), whole: +whole.toFixed(1), nearest: Number.isFinite(nearest) ? +nearest.toFixed(2) : null, finished: finished === undefined ? null : +finished.toFixed(2), cut, faults };
}

/** What arrives in each strip: the scene to play and what grows in the frame it comes. */
const ARRIVALS = [
  { name: "wrapped-line", scene: "first", grows: "words", from: 3 },
  { name: "card", scene: "approval", grows: "cards", from: 1 },
  { name: "list-item", scene: "long", grows: "items", from: 3 },
];
const BEFORE = 4;
const AFTER = 20;

/**
 * Consecutive frames round each arrival, side by side at full size. Animations the browser runs by itself keep real
 * time, and a picture takes longer than a frame, so a card's own fade looks quicker here than it is.
 */
async function strips(context, view, theme) {
  const page = await openPage(context, theme);
  const { width, height } = page.viewportSize();
  const clip = { x: 0, y: Math.round(height * 0.4), width, height: Math.round(height * 0.6) };
  for (const { name, scene, grows, from } of ARRIVALS) {
    const shots = [];
    let seen = 0;
    let arrivedAt = null;
    let last = await page.evaluate((key) => window.__smoothChat.sampler.samples.at(-1).held[key], grows);
    await page.evaluate((one) => {
      window.__sceneDone = false;
      void window.__smoothChat.play(one).then(() => (window.__sceneDone = true));
    }, scene);
    for (let frame = 0; frame < 1500; frame += 1) {
      const { now, done } = await page.evaluate(async (key) => {
        await window.__smoothChat.clock.step(1);
        return { now: window.__smoothChat.sampler.samples.at(-1).held[key], done: window.__sceneDone };
      }, grows);
      if (arrivedAt === null) {
        // A new reply starts again from its first line, which is not an arrival in it.
        if (now > last) seen += 1;
        last = now;
        shots.push(await page.screenshot({ clip }));
        if (seen >= from) arrivedAt = shots.length - 1;
        else if (shots.length > BEFORE) shots.shift();
      } else if (shots.length <= arrivedAt + AFTER) {
        shots.push(await page.screenshot({ clip }));
      }
      if (done) break;
    }
    if (arrivedAt === null) throw new Error(`${view}: no ${name} arrived`);
    const sheet = await context.newPage();
    const cells = shots.map((shot, i) => `<figure><img width="${width}" src="data:image/png;base64,${shot.toString("base64")}"><figcaption>${i - arrivedAt}</figcaption></figure>`);
    await sheet.setContent(`<style>body{margin:0;display:grid;grid-template-columns:repeat(${width > 600 ? 2 : 5},${width}px);gap:8px;width:max-content;font:14px sans-serif}figure{margin:0}</style>${cells.join("")}`);
    await sheet.locator("body").screenshot({ path: path.join(out, `${label}-${view}-${name}.png`) });
    await sheet.close();
  }
  await page.close();
}

/** The time between frames, in milliseconds, while a reply streams and a card comes in and is answered. */
async function frameTimes(context, view, theme) {
  const page = await context.newPage();
  await page.goto(`${base}/dev-cards/gallery-smooth-chat.html?older=4&theme=${theme}&clock=real`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector(".chat-thread-reveal", { timeout: 120_000 });
  await page.waitForTimeout(3_000);
  const slower = Number(SLOW) || 1;
  if (slower > 1) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: slower });
  const { times, atOnce } = await page.evaluate(async () => {
    const { play, frameTimes: at, atOnce: placed } = window.__smoothChat;
    at.length = 0;
    placed.frames = 0;
    for (const scene of ["first", "approval", "long"]) await play(scene);
    return { times: at.slice(1).map((time, i) => time - at[i]), atOnce: placed.frames };
  });
  await page.close();
  const sorted = [...times].sort((a, b) => a - b);
  const round = (ms) => +ms.toFixed(1);
  const summary = {
    slower,
    frames: times.length,
    median: round(sorted[Math.floor(sorted.length / 2)]),
    p95: round(sorted[Math.floor(sorted.length * 0.95)]),
    longest: round(sorted[sorted.length - 1]),
    over34: times.filter((ms) => ms > 34).length,
    late: times.filter((ms) => ms > 25).length,
    atOnce,
  };
  console.log(`${view} frame times: ${JSON.stringify(summary)}`);
  return summary;
}

/**
 * The device falls behind in the very frame in which a finished reply grows while its room closes: moves are placed at
 * once from that frame on, and the reply's last line must still come into view. The frames are made late on the page's
 * own clock, and the words are put into the reply by hand in the same task as the late frame, so all three fall together.
 */
async function lateGrowth(context, theme) {
  const page = await openPage(context, theme);
  const result = await page.evaluate(async () => {
    const { clock, play, placesAtOnce, sampler } = window.__smoothChat;
    const viewport = document.querySelector("[data-thread-spacer]").parentElement;
    const roomNow = () => [...viewport.querySelectorAll("[data-glide-room]")].pop()?.offsetHeight ?? 0;
    const grow = (lines) => {
      const words = document.createElement("p");
      words.style.whiteSpace = "pre-line";
      words.textContent = Array.from({ length: lines }, (_, i) => `Line ${i + 1} that came late`).join("\n");
      [...viewport.querySelectorAll("[data-message-id] .prose")].pop().append(words);
      return words;
    };
    void play("first");
    let open = 0;
    for (let i = 0; i < 900; i += 1) {
      await clock.step(1);
      const room = roomNow();
      if (open > 0 && room > 0 && room < open) break;
      open = Math.max(open, room);
    }
    // Something has to be moving for the device to be late with it.
    grow(3);
    await clock.step(1);
    await clock.step(3, 26);
    const before = { room: roomNow(), atOnce: placesAtOnce(), moving: sampler.samples.at(-1).moving };
    // On the page's own timer, so that the words come at the start of the late frame. Put in from here they would still be
    // handled in the frame before: a step ends inside its resize callbacks, and the browser looks once more after them.
    let words = null;
    window.setTimeout(() => (words = grow(10)), 0);
    await clock.step(1, 26);
    const after = { room: roomNow(), atOnce: placesAtOnce() };
    // Looked at from that frame on: left below the view, the line may come up by itself once something else resizes.
    const belows = [];
    for (let i = 0; i < 90; i += 1) {
      belows.push(words.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom);
      await clock.step(1);
    }
    return { before, after, there: words.isConnected, below: Math.max(...belows), frames: belows.filter((by) => by > 0.5).length, eased: sampler.samples.at(-1).moving };
  });
  await page.close();
  const { before, after } = result;
  const together = result.there && before.moving > 0 && !before.atOnce && after.atOnce && before.room > 0 && after.room < before.room;
  return { ...result, together };
}

/**
 * Somebody scrolls up inside a long reply that is still being written, then touches nothing until it has ended and been
 * written down. The line they read is followed by its words, since the reply may be drawn afresh at its end. With
 * `later`, that scene plays once they have scrolled up: a list above the line leaves the reply. `inList`: the top of the
 * view is inside that very list, and the line followed is the first one under it. `leaves`: a list above goes by itself.
 */
async function insideReply(context, theme, scene, { later, inList = false, leaves = later !== undefined } = {}) {
  const page = await openPage(context, theme);
  const result = await page.evaluate(async ({ name, next, inside, goes }) => {
    const { clock, play } = window.__smoothChat;
    const viewport = document.querySelector("[data-thread-spacer]").parentElement;
    const blocks = () => [...viewport.querySelectorAll(".prose p, .prose li")];
    let ended = false;
    void play(name).then(() => (ended = true));
    for (let i = 0; i < 1500 && !(next ? ended : blocks().some((el) => el.textContent.startsWith("Point 17."))); i += 1) await clock.step(1);
    const top = viewport.getBoundingClientRect().top;
    const list = [...viewport.querySelectorAll(".todo-list")].at(-1)?.getBoundingClientRect();
    const by = inside ? list.top + list.height / 2 - top : -500;
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: by, bubbles: true }));
    viewport.scrollTop += by;
    await clock.step(2);
    const words = blocks().find((el) => el.getBoundingClientRect().top >= top && (!inside || el.textContent.startsWith("Point "))).textContent.slice(0, 10);
    const place = () => blocks().find((el) => el.textContent.startsWith(words))?.getBoundingClientRect().top ?? NaN;
    const listAbove = () => {
      const read = blocks().find((el) => el.textContent.startsWith(words));
      return [...viewport.querySelectorAll(".todo-list")].filter((list) => list.compareDocumentPosition(read) & Node.DOCUMENT_POSITION_FOLLOWING).length;
    };
    const lists = listAbove();
    if (next) {
      ended = false;
      void play(next).then(() => (ended = true));
    }
    const running = !ended && words.startsWith("Point ");
    const height = viewport.scrollHeight;
    const places = [];
    for (let rest = 0; rest < 60 && places.length < 4000; rest += ended ? 1 : 0) {
      places.push(place());
      await clock.step(1);
    }
    return { by: Math.max(...places) - Math.min(...places), measured: running && ended && (goes ? listAbove() === lists - 1 : viewport.scrollHeight - height > 200) };
  }, { name: scene, next: later, inside: inList, goes: leaves });
  await page.close();
  return result;
}

/**
 * A queued message whose bubble lands one frame earlier than usual (the frame right after the 300 ms reconcile timer,
 * before the following animation frame) because React's commit and `@assistant-ui/store`'s MessageChannel publish finish
 * in time. Giving the page a brief real-time pause between frames in the join window reproduces that earlier join on
 * every run; the line must stay under the limit at 1280 and 390, never turn back, never lose the message, and under
 * reduced motion land the bubble and closing panel in the same frame.
 */
async function earlyJoin(context, theme, reduced, errors) {
  const page = await openPage(context, theme, errors, 8);
  await page.evaluate(async () => {
    const { clock, play } = window.__smoothChat;
    let queued = false;
    void play("queue").then(() => (queued = true));
    for (let rest = 0; rest < 30; rest += queued ? 1 : 0) await clock.step(1);
  });
  const baseRows = await page.evaluate(async () => {
    const { sampler, clock, play } = window.__smoothChat;
    sampler.samples.length = 0;
    sampler.follow("last");
    await clock.step(1);
    window.__earlyJoinDone = false;
    void play("join").then(() => (window.__earlyJoinDone = true));
    return sampler.samples.at(-1).held.rows;
  });
  let frame = 0;
  for (let rest = 0; rest < 60; ) {
    // gallery-smooth-chat-clock patches window.setTimeout, so the real-time pause runs in Node outside the page.
    if (frame >= 16 && frame <= 24) await new Promise((resolve) => setTimeout(resolve, 15));
    const done = await page.evaluate(async () => {
      await window.__smoothChat.clock.step(1);
      return Boolean(window.__earlyJoinDone);
    });
    frame += 1;
    if (done) rest += 1;
  }
  const samples = await page.evaluate(() => window.__smoothChat.sampler.samples.slice());
  await page.close();
  const timerFrame = samples.findIndex((sample) => sample.at - samples[0].at >= 300);
  const joinFrame = samples.findIndex((sample) => sample.held.rows > baseRows);
  const verdict = judge("join", samples, reduced);
  if (timerFrame < 0 || joinFrame < 0 || joinFrame > timerFrame + 1) {
    verdict.faults.push(`expected an early join by frame ${timerFrame + 1}, saw frame ${joinFrame}`);
  }
  if (reduced) {
    const all = steps(samples.map((sample) => sample.line));
    const moved = all.map((by, i) => (samples[i].inView && samples[i + 1].inView ? by : 0));
    if (movesOf(moved).some((move) => Math.min(...move) < -STILL && Math.max(...move) > STILL)) {
      verdict.faults.push("reduced motion splits the bubble and closing queue across frames");
    }
  }
  return { ...verdict, joinFrame };
}

async function openPage(context, theme, errors = [], older = 4) {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  await page.goto(`${base}/dev-cards/gallery-smooth-chat.html?older=${older}&theme=${theme}${FAULT ? `&fault=${FAULT}` : ""}`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector(".chat-thread-reveal", { timeout: 120_000 });
  // Past the two seconds in which late cards still count as opening the chat.
  await page.evaluate(() => window.__smoothChat.clock.step(180));
  return page;
}

const browser = await chromium.launch(CARDS_CHROME ? { executablePath: CARDS_CHROME } : {});
const results = {};
const raw = {};
let failures = 0;
for (const [view, { theme, ...options }] of Object.entries(VIEWS)) {
  if (ONLY && ONLY !== view) continue;
  const context = await browser.newContext({ ...options, colorScheme: theme });
  if (TIMES) {
    results[view] = options.reducedMotion ? null : await frameTimes(context, view, theme);
    await context.close();
    continue;
  }
  const errors = [];
  const page = await openPage(context, theme, errors);

  const play = (scene) =>
    page.evaluate(async (name) => {
      const { sampler, clock, play: start } = window.__smoothChat;
      sampler.samples.length = 0;
      // As a list is replaced, what matters is the text above it, which has no reason to move.
      sampler.follow(name.endsWith("-replaced") ? "first" : "last");
      // Where the line rests before the scene: without it, a jump in the scene's first frame has nothing to be seen against.
      await clock.step(1);
      let done = false;
      const press = async () => {
        const once = [...document.querySelectorAll("[data-exec-approval-state='requested'] button")].find((button) => button.textContent?.trim() === "Once");
        if (!once) throw new Error("no Once button");
        once.click();
      };
      void (name.startsWith("answer") ? press() : start(name)).then(() => (done = true));
      // At least a second at rest after the scene, so what is left moving shows.
      for (let rest = 0; rest < 60; rest += done ? 1 : 0) await clock.step(1);
      return sampler.samples.slice();
    }, scene);

  results[view] = [];
  for (const scene of PLAY ? PLAY.split(",") : SCENES) {
    const samples = await play(scene);
    const verdict = judge(scene, samples, options.reducedMotion === "reduce");
    results[view].push(verdict);
    raw[`${view} ${scene}`] = samples.map(({ line, above, below, held, gaps }) => ({ line, above, below, ...held, gap: Object.values(gaps).pop() }));
    failures += verdict.faults.length;
    console.log(`${view} ${scene}: ${verdict.most} px a frame of ${verdict.whole} (frame ${verdict.at}, first words ${verdict.words}), gap ${verdict.nearest} (${verdict.finished})${verdict.faults.map((fault) => `\n  FAIL ${fault}`).join("")}`);
  }
  if (!options.isMobile && !options.reducedMotion) {
    // A pointer resting on a button in the chat while a reply arrives below it.
    await play("ask");
    await page.locator("[data-message-id] [data-progress-slot] button").last().hover();
    const tops = await page.evaluate(async () => {
      const { sampler, clock, play: start } = window.__smoothChat;
      sampler.followButton();
      sampler.samples.length = 0;
      void start("first");
      await clock.step(300);
      return sampler.samples.map((sample) => sample.button);
    });
    const by = tops.includes(null) ? NaN : Math.max(...tops) - Math.min(...tops);
    console.log(`${view} pointer: the button under it moves ${by} px`);
    if (!(by < 0.01)) {
      failures += 1;
      console.log("  FAIL");
    }
  }
  // Somebody scrolls up in the middle of a move, and reads on while the reply is written below.
  await page.mouse.move(2, 2);
  const reading = await page.evaluate(async () => {
    const { sampler, clock, play: start } = window.__smoothChat;
    await clock.step(60);
    const viewport = document.querySelector("[data-thread-spacer]").parentElement;
    void start("last");
    for (let i = 0; i < 400 && sampler.samples.at(-1).moving === 0; i += 1) await clock.step(1);
    const moving = sampler.samples.at(-1).moving;
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
    viewport.scrollTop -= 400;
    await clock.step(2);
    const view = viewport.getBoundingClientRect();
    const line = [...viewport.querySelectorAll(".prose p, .prose li")].find((el) => el.getBoundingClientRect().top > view.top + 40);
    const tops = [];
    for (let i = 0; i < 300; i += 1) {
      tops.push(line.getBoundingClientRect().top);
      await clock.step(1);
    }
    return { moving, eased: sampler.samples.at(-1).moving, by: Math.max(...tops) - Math.min(...tops) };
  });
  console.log(`${view} scrolled up in a move (${reading.moving} rows moving): the line read moves ${reading.by.toFixed(2)} px`);
  if (reading.by > 1 || reading.eased > 0 || (reading.moving === 0 && !options.reducedMotion)) {
    failures += 1;
    console.log("  FAIL");
  }
  for (const [what, scene, how] of [
    ["paragraphs", "reading"],
    ["one long list", "reading-list"],
    ["a list above is replaced", "reading-under-list", { later: "list-above-moves" }],
    ["the list at the top edge is replaced", "reading-under-list", { later: "list-above-moves", inList: true }],
    ["a list above is replaced as the reply ends", "ends-with-list", { leaves: true }],
    ["a list in the reply before is replaced as this one gets its id", "reading-after-list", { later: "first-row-moves-list" }],
  ]) {
    const inside = await insideReply(context, theme, scene, how);
    console.log(`${view} scrolled up inside a running reply (${what}): the line read moves ${inside.by.toFixed(2)} px`);
    if (!(inside.by <= 1) || !inside.measured) {
      failures += 1;
      console.log(inside.measured ? "  FAIL" : "  FAIL the reply did not change round the reader as it should, so nothing was measured");
    }
  }
  const early = await earlyJoin(context, theme, options.reducedMotion === "reduce", errors);
  results[view].push({ ...early, scene: "join-early" });
  failures += early.faults.length;
  console.log(
    `${view} join-early (frame ${early.joinFrame}): ${early.most} px a frame of ${early.whole} (frame ${early.at}), gap ${early.nearest} (${early.finished})${early.faults.map((fault) => `\n  FAIL ${fault}`).join("")}`,
  );
  if (!options.reducedMotion) {
    const late = await lateGrowth(context, theme);
    console.log(`${view} fallback in the frame a reply grows: the last line is at most ${late.below.toFixed(1)} px below the view's end, out of view in ${late.frames} frames`);
    if (!late.together || late.below > HALF_PIXEL || late.eased > 0) {
      failures += 1;
      console.log(late.together ? "  FAIL" : `  FAIL the three did not fall in one frame, so nothing was measured: ${JSON.stringify(late)}`);
    }
  }
  if (STRIPS && !options.reducedMotion) await strips(context, view, theme);
  if (errors.length > 0) {
    failures += 1;
    console.log(`${view} page errors:\n  ${errors.join("\n  ")}`);
  }
  results[`${view}-errors`] = errors;
  await context.close();
}
await browser.close();
writeFileSync(path.join(out, `${label}-frames.json`), JSON.stringify(raw));
writeFileSync(path.join(out, `${label}.json`), JSON.stringify(results, null, 2));
console.log(failures === 0 ? "PASS" : `${failures} failures`);
process.exit(failures > 0 && EXPECT !== "0" ? 1 : 0);
