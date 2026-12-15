/**
 * Shots, measurements and frame recordings of the settle-69 gallery (gallery-settle-69.tsx) beside the demo it is
 * measured against (private-repo/1p/plans/ui-cards/), for rulings 69 and 70:
 *
 * - The status card's turning phase: the demo's `.status-list li.run .spin-wrap` against the gallery's current mark
 *   (`.uc-steplist-mark .uc-spin`): the wrapper's size and place in its ring, the arc's geometry and stroke, its
 *   colour, the animation's name, duration, easing and count, and the angle read on every frame for 1.6 s (the
 *   measured turn). With reduced motion too, and the settled card's arc (it must not turn).
 * - The fold after the answer: the demo's `.more` height on every frame from Book a table, and the gallery's detail
 *   on every frame from Answer, with the place of everything above the card in its short thread (`places-thread`):
 *   the earlier lines, the reply's first line, the card's top and the scroller's offset. Then Reopen. With reduced
 *   motion too.
 * - The product tile against the demo's stays tile (`.hotel`): surface, radius, padding, type, and the picture's box.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3469 --strictPort --host 127.0.0.1`):
 *
 *   node ui/dev-cards/gallery-settle-69.shoot.mjs http://127.0.0.1:3469 .local/cards-shots/settle-69/gallery [widths] [themes]
 *
 * Writes `measure.json`, the demo's and the gallery's sections as PNGs and pairs of the two. The demo loads React, htm
 * and Motion from CDNs; its pictures are drawn in the page. The places recipe's pictures (images.example.com) are the
 * parity lane's drawings of the demo's own, served here; the products recipe's are the makers' own, from the web.
 * Chrome is the keyring-free launch (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] ?? "http://127.0.0.1:3469";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/settle-69/gallery");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
/** The parity lane's drawings of the demo's own pictures, which the places recipe names on images.example.com. */
const PICTURES = process.env.CARDS_PICTURES ?? path.resolve(here, "../../.local/cards-shots/parity/pictures");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The pairs: a demo shot, the gallery shot set beside it, and what the pair is named. */
const PAIRS = [
  ["status", "status-running", "status"],
  ["status", "status-settled", "status-settled"],
  ["places-open", "places-open", "places-open"],
  ["places-answered", "places-answered", "places-answered"],
  ["hotels", "products", "products"],
];

/** Runs in the page: boxes and computed styles, rounded to a hundredth, and the spinner and fold samplers. */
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
    return { box: window.__box(el), fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight, color: cs.color, background: cs.backgroundColor, radius: cs.borderTopLeftRadius, shadow: cs.boxShadow, padding: cs.padding };
  };
  /** The spinner's measures: its wrapper in its ring, the arc, the stroke drawn, the colour, the animation. */
  window.__spinner = (wrap) => {
    if (!wrap) return null;
    const ring = wrap.parentElement;
    const svg = wrap.querySelector("svg");
    const circle = svg?.querySelector("circle");
    const w = window.__box(wrap);
    const r = window.__box(ring);
    const cs = getComputedStyle(svg);
    const ringCs = getComputedStyle(ring);
    const scale = w.w / 16;
    return {
      wrapper: { w: w.w, h: w.h },
      ring: { w: r.w, h: r.h, shadow: ringCs.boxShadow, radius: ringCs.borderTopLeftRadius },
      centreOffset: { dx: round(w.x + w.w / 2 - (r.x + r.w / 2)), dy: round(w.y + w.h / 2 - (r.y + r.h / 2)) },
      viewBox: svg.getAttribute("viewBox"),
      arc: Object.fromEntries(["cx", "cy", "r", "stroke-width", "stroke-linecap", "stroke-dasharray", "stroke-dashoffset"].map((name) => [name, circle.getAttribute(name) ?? circle.getAttribute(name.replace(/-(\w)/g, (_, c) => c.toUpperCase()))])),
      drawn: { diameterPx: round(Number(circle.getAttribute("r")) * 2 * scale), strokePx: round(2 * scale) },
      colour: cs.color,
      animation: { name: cs.animationName, duration: cs.animationDuration, easing: cs.animationTimingFunction, count: cs.animationIterationCount, play: cs.animationPlayState },
    };
  };
  /** The arc's angle on every frame for `ms`: degrees from the computed transform. */
  window.__turn = (svg, ms) =>
    new Promise((resolve) => {
      const frames = [];
      const start = performance.now();
      const tick = () => {
        const t = getComputedStyle(svg).transform;
        let angle = 0;
        if (t && t !== "none") {
          const [a, b] = t.match(/matrix\(([^)]+)\)/)[1].split(",").map(Number);
          angle = (Math.atan2(b, a) * 180) / Math.PI;
        }
        frames.push({ t: round(performance.now() - start), angle: round((angle + 360) % 360) });
        if (performance.now() - start < ms) requestAnimationFrame(tick);
        else resolve(frames);
      };
      requestAnimationFrame(tick);
    });
};

/** The measured turn: degrees per second from the unwrapped angles, and the period it makes. */
function period(frames) {
  if (!frames || frames.length < 3) return null;
  let total = 0;
  for (let i = 1; i < frames.length; i++) {
    let step = frames[i].angle - frames[i - 1].angle;
    if (step < -180) step += 360;
    total += step;
  }
  const seconds = (frames.at(-1).t - frames[0].t) / 1000;
  const degPerS = total / seconds;
  // Constant speed (linear): the spread of each frame's speed, in degrees per second.
  const speeds = frames.slice(1).map((f, i) => {
    let step = f.angle - frames[i].angle;
    if (step < -180) step += 360;
    return step / ((f.t - frames[i].t) / 1000);
  }).filter(Number.isFinite);
  const sorted = [...speeds].sort((a, b) => a - b);
  return {
    frames: frames.length,
    degPerS: Math.round(degPerS),
    periodS: degPerS > 0 ? Math.round((360 / degPerS) * 1000) / 1000 : null,
    speedP10: Math.round(sorted[Math.floor(sorted.length * 0.1)] ?? 0),
    speedP90: Math.round(sorted[Math.floor(sorted.length * 0.9)] ?? 0),
  };
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, demo: DEMO, runs: {}, motion: {} };

async function openDemo(width, theme, reducedMotion) {
  const context = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion });
  const page = await context.newPage();
  await page.goto(DEMO, { waitUntil: "networkidle" });
  await page.waitForSelector("section.turn#status .status-list", { timeout: 30000 });
  await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
  await page.evaluate(PROBE);
  return { context, page };
}
async function openGallery(width, theme, reducedMotion, only = "") {
  const context = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion });
  await context.route("https://images.example.com/**", (route) => {
    const file = path.join(PICTURES, path.basename(new URL(route.request().url()).pathname));
    return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
  page.on("response", (response) => response.status() >= 400 && errors.push(`${response.status()} ${response.url()}`));
  await page.goto(`${BASE}/dev-cards/gallery-settle-69.html?theme=${theme}${only ? `&only=${only}` : ""}`, { waitUntil: "networkidle" });
  await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
  await page.evaluate(PROBE);
  await sleep(500);
  return { context, page, errors };
}

/** The demo's status card running: scrolled into view starts its job; the current phase's spinner is read and timed. */
async function demoSpinner(page) {
  const section = page.locator("section.turn#status");
  await section.scrollIntoViewIfNeeded();
  await page.waitForSelector("section.turn#status .status-list li.run .spin-wrap", { timeout: 10000 });
  await sleep(300);
  const measures = await page.evaluate(() => window.__spinner(document.querySelector("section.turn#status .status-list li.run .spin-wrap")));
  const frames = await page.evaluate(() => window.__turn(document.querySelector("section.turn#status .status-list li.run .spin-wrap svg"), 1600));
  return { ...measures, turn: period(frames) };
}
async function gallerySpinner(page, section) {
  const wrap = `[data-section="${section}"] .uc-steplist-item[data-state="current"] .uc-steplist-mark .uc-spin`;
  await page.locator(`[data-section="${section}"]`).scrollIntoViewIfNeeded();
  await sleep(300);
  const measures = await page.evaluate((selector) => window.__spinner(document.querySelector(selector)), wrap);
  const frames = await page.evaluate((selector) => window.__turn(document.querySelector(`${selector} svg`), 1600), wrap);
  return { ...measures, turn: period(frames) };
}

/** The demo's places: the first row picked (its detail open), then Book a table; `.more`'s height on every frame. */
async function demoFold(page) {
  const section = page.locator("section.turn#places");
  await section.scrollIntoViewIfNeeded();
  await page.locator("section.turn#places .row").first().click();
  await sleep(600);
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const shell = document.querySelector("section.turn#places .stream");
        const head = shell.querySelector(".card-head");
        const frames = [];
        const start = performance.now();
        [...shell.querySelectorAll("button")].find((b) => /Book a table/.test(b.textContent)).click();
        const tick = () => {
          const more = shell.querySelector(".more");
          frames.push({ t: Math.round(performance.now() - start), more: more ? Math.round(more.getBoundingClientRect().height * 100) / 100 : null, headTop: Math.round(head.getBoundingClientRect().top * 100) / 100 });
          if (performance.now() - start < 1500) requestAnimationFrame(tick);
          else resolve(frames);
        };
        requestAnimationFrame(tick);
      }),
  );
}

/** The gallery's fold in its short thread: Answer, then every frame's detail height and the place of what is above. */
async function galleryFold(page, press) {
  return page.evaluate(
    (press) =>
      new Promise((resolve) => {
        const section = document.querySelector('[data-section="places-thread"]');
        const thread = section.querySelector("[data-thread]");
        const earlier = section.querySelector("[data-earlier] p");
        const above = section.querySelector("[data-above]");
        const mount = section.querySelector('[data-ui-cards="mount"]');
        const detail = section.querySelector('.uc-choice[aria-checked="true"] .uc-detail');
        const spacer = section.querySelector("[data-spacer]");
        const r = (n) => Math.round(n * 100) / 100;
        const read = (t) => ({
          t,
          height: detail.style.height,
          drawn: r(detail.getBoundingClientRect().height),
          earlierTop: r(earlier.getBoundingClientRect().top),
          aboveTop: r(above.getBoundingClientRect().top),
          cardTop: r(mount.getBoundingClientRect().top),
          detailTop: r(detail.getBoundingClientRect().top),
          scrollTop: r(thread.scrollTop),
          maxScroll: r(thread.scrollHeight - thread.clientHeight),
          spacer: spacer.style.height || "0",
        });
        const frames = [read(-1)];
        const start = performance.now();
        section.querySelector(press).click();
        const tick = () => {
          frames.push(read(Math.round(performance.now() - start)));
          if (performance.now() - start < 900) requestAnimationFrame(tick);
          else resolve({ frames, animations: document.getAnimations().length, collapsed: detail.getAttribute("data-collapsed"), hidden: detail.getAttribute("aria-hidden") });
        };
        requestAnimationFrame(tick);
      }),
    press,
  );
}

/** What moved above the card over a recording: the spread of each place, in pixels. */
function stillness(frames) {
  const spread = (key) => {
    const values = frames.map((frame) => frame[key]);
    return Math.round((Math.max(...values) - Math.min(...values)) * 100) / 100;
  };
  const moving = frames.filter((frame) => /^\d+px$/.test(frame.height));
  const heights = moving.map((frame) => parseInt(frame.height, 10));
  const settled = frames.find((frame, i) => i > 0 && (frame.height === "0px" || frame.height === "auto") && frames.slice(i).every((f) => f.height === frame.height));
  return {
    earlierTopSpread: spread("earlierTop"),
    aboveTopSpread: spread("aboveTop"),
    cardTopSpread: spread("cardTop"),
    detailTopSpread: spread("detailTop"),
    framesMoving: moving.length,
    wholePixels: moving.every((frame) => /^\d+px$/.test(frame.height)),
    from: heights[0] ?? null,
    to: heights.at(-1) ?? null,
    settledAtMs: settled?.t ?? null,
    spacerAfter: frames.at(-1).spacer,
  };
}

/** The demo's stays tile and the gallery's product tile: surface, type and the picture's box. */
const demoTile = () => {
  const tile = document.querySelector("section.turn#hotels .hotel");
  const pic = tile.querySelector(".pic");
  const body = tile.querySelector(".b");
  const spans = body.querySelectorAll(":scope > span");
  return { tile: window.__probe(tile), picture: window.__box(pic), pictureRatio: Math.round((pic.getBoundingClientRect().width / pic.getBoundingClientRect().height) * 100) / 100, pictureRadius: getComputedStyle(tile).borderTopLeftRadius, bodyPadding: getComputedStyle(body).padding, name: window.__probe(spans[0]), meta: window.__probe(spans[1]), price: window.__probe(tile.querySelector(".total")), nameFromPicture: Math.round((spans[0].getBoundingClientRect().top - pic.getBoundingClientRect().bottom) * 100) / 100 };
};
const galleryTile = () => {
  const tile = document.querySelector('[data-section="products"] .uc-card[data-tier="tile"]');
  const figure = tile.querySelector(":scope > .uc-column > .uc-figure:first-child");
  const box = figure.querySelector(".uc-img-box");
  const img = box.querySelector("img");
  const name = tile.querySelector('.uc-text[data-variant="h2"]');
  const price = tile.querySelectorAll('.uc-text[data-variant="h2"]')[1];
  const b = box.getBoundingClientRect();
  return {
    tile: window.__probe(tile),
    picture: window.__box(box),
    pictureRatio: Math.round((b.width / b.height) * 100) / 100,
    pictureFillsTileWidth: Math.round((b.width - tile.getBoundingClientRect().width) * 100) / 100,
    pictureTopToTile: Math.round((b.top - tile.getBoundingClientRect().top) * 100) / 100,
    pictureRadius: getComputedStyle(box).borderTopLeftRadius,
    objectFit: img ? getComputedStyle(img).objectFit : null,
    objectPosition: img ? getComputedStyle(img).objectPosition : null,
    loaded: img ? img.complete && img.naturalWidth > 0 : false,
    tilePadding: getComputedStyle(tile).padding,
    name: window.__probe(name),
    price: window.__probe(price),
    nameFromPicture: Math.round((name.getBoundingClientRect().top - b.bottom) * 100) / 100,
    tiles: document.querySelectorAll('[data-section="products"] .uc-card[data-tier="tile"]').length,
  };
};

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    const key = `${width}-${theme}`;
    const run = (result.runs[key] = { demo: {}, gallery: {} });

    // The demo: the status card running, the places open and then answered, the stays tile.
    {
      const { context, page } = await openDemo(width, theme, "no-preference");
      run.demo.spinner = await demoSpinner(page);
      await page.locator("section.turn#status").screenshot({ path: path.join(OUT, `demo-status-${key}.png`) });
      run.demo.tile = await page.evaluate(demoTile);
      await page.locator("section.turn#hotels").scrollIntoViewIfNeeded();
      await sleep(300);
      await page.locator("section.turn#hotels").screenshot({ path: path.join(OUT, `demo-hotels-${key}.png`) });
      await page.locator("section.turn#places").scrollIntoViewIfNeeded();
      await page.locator("section.turn#places .row").first().click();
      await sleep(700);
      await page.locator("section.turn#places").screenshot({ path: path.join(OUT, `demo-places-open-${key}.png`) });
      await page.locator("section.turn#places button", { hasText: "Book a table" }).click();
      await sleep(1600);
      await page.locator("section.turn#places").screenshot({ path: path.join(OUT, `demo-places-answered-${key}.png`) });
      await context.close();
    }

    // The gallery.
    {
      const { context, page, errors } = await openGallery(width, theme, "no-preference");
      run.gallery.spinner = await gallerySpinner(page, "status-running");
      run.gallery.spinnerSettled = await gallerySpinner(page, "status-settled");
      run.gallery.tile = await page.evaluate(galleryTile);
      for (const section of ["status-running", "status-settled", "products"]) {
        const locator = page.locator(`[data-section="${section}"]`);
        await locator.scrollIntoViewIfNeeded();
        await sleep(300);
        await locator.screenshot({ path: path.join(OUT, `gallery-${section}-${key}.png`) });
      }
      const places = page.locator('[data-section="places"]');
      await places.scrollIntoViewIfNeeded();
      await sleep(300);
      await places.screenshot({ path: path.join(OUT, `gallery-places-open-${key}.png`) });
      await places.locator("[data-answer]").click();
      await sleep(800);
      await places.screenshot({ path: path.join(OUT, `gallery-places-answered-${key}.png`) });
      await places.locator("[data-reopen]").click();
      await sleep(800);
      await places.screenshot({ path: path.join(OUT, `gallery-places-reopened-${key}.png`) });
      run.gallery.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      run.errors = errors;
      await context.close();
    }
  }
}

// Motion at 1280, light: the spinner under reduced motion (demo and gallery), and the fold's frames with motion on and
// with reduced motion, in the demo and in the gallery's thread (Answer, then Reopen).
for (const reducedMotion of ["no-preference", "reduce"]) {
  const motion = (result.motion[reducedMotion] = {});
  {
    const { context, page } = await openDemo(1280, "light", reducedMotion);
    motion.demoSpinner = await demoSpinner(page);
    motion.demoFold = await demoFold(page);
    await context.close();
  }
  {
    const { context, page, errors } = await openGallery(1280, "light", reducedMotion, "status-running,status-settled,places-thread");
    motion.gallerySpinner = await gallerySpinner(page, "status-running");
    motion.gallerySpinnerSettled = await gallerySpinner(page, "status-settled");
    const thread = page.locator('[data-section="places-thread"]');
    await thread.scrollIntoViewIfNeeded();
    await sleep(400);
    await thread.screenshot({ path: path.join(OUT, `gallery-thread-before-${reducedMotion}.png`) });
    const answer = await galleryFold(page, "[data-answer]");
    await thread.screenshot({ path: path.join(OUT, `gallery-thread-answered-${reducedMotion}.png`) });
    const reopen = await galleryFold(page, "[data-reopen]");
    await thread.screenshot({ path: path.join(OUT, `gallery-thread-reopened-${reducedMotion}.png`) });
    motion.galleryFold = { answer: { ...stillness(answer.frames), collapsed: answer.collapsed, hidden: answer.hidden, animationsAfter: answer.animations, frames: answer.frames }, reopen: { ...stillness(reopen.frames), hidden: reopen.hidden, animationsAfter: reopen.animations, frames: reopen.frames } };
    motion.errors = errors;
    await context.close();
  }
}

// Pairs: the demo's shot beside the gallery's, at each width and theme.
const pairPage = await browser.newPage({ viewport: { width: 3000, height: 2600 }, deviceScaleFactor: 1 });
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
