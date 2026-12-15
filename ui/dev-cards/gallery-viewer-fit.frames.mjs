/**
 * Frame recordings of the full-screen viewer's open and close (components/Lightbox.tsx) on the viewer-fit gallery
 * (gallery-viewer-fit.tsx), at 1280 and 390 wide. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3297 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-viewer-fit.frames.mjs http://127.0.0.1:3297 .local/cards-shots/viewer-fit/after [cases]
 *
 * Cases (comma separated, default all): `feature` (a 3:2 picture in a 16:9 box), `portrait` (2:3 in 16:9), `contain`
 * (a square picture drawn whole in a 16:9 well), `strip` (the first 40 px square of a list row's strip).
 *
 * The page's clock is Playwright's, paused, and stepped 16 ms at a time, so Motion's frame loop runs frame by frame.
 * Every frame is measured in the page, in Motion's postRender step (after the viewer's update): for the thumbnail and
 * for the moving picture, the rect the whole picture is drawn at (its box, its natural size, its object-fit and
 * object-position, through any transform), the rect of it that shows (cut by every clipping box and clip-path around
 * it), the top-left corner radius of that window (0 where that corner is not its clipping box's own), the object-fit,
 * and whether it is visible. `delta` is the largest difference in pixels between the moving picture and the
 * thumbnail, for the drawn rect and the shown window. A finished move's swap runs in a microtask after the frame (still
 * before the paint), so the frame a move lands in reads as one more frame with the viewer. After each step the region
 * around the thumbnail is shot, and the thumbnail's box in it is compared with the same box at rest, before the open
 * (`diff`, pixels that differ, pixelmatch threshold 0.05). Each frame also records whether the scrim draws its backdrop
 * blur (its computed backdrop filter); `blurWhileMoving` counts the frames the picture is off its rest (a transform on
 * the figure) over a blur, which DECISIONS 87 rules out (lane cards-scrim). The page's clock is paused but CSS
 * transitions run on the browser's own clock, so the blur's arrival and leaving take real time between the steps.
 *
 * Writes `<width>/<case>/{rest,open-NNN,close-NNN,after}.png`, `frames.json`, `frames.txt` (the same frames as a
 * table) and `summary.json` in the out directory.
 * Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const fromRuntime = createRequire(new URL("../../runtime/package.json", import.meta.url));
const { PNG } = fromRuntime("pngjs");
const pixelmatch = fromRuntime("pixelmatch");

const base = process.argv[2] ?? "http://127.0.0.1:3297";
const out = path.resolve(process.argv[3] ?? ".local/cards-shots/viewer-fit/after");
const only = (process.argv[4] ?? "feature,portrait,contain,strip").split(",");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const PICTURES = path.resolve(out, "../pictures");
mkdirSync(out, { recursive: true });
mkdirSync(PICTURES, { recursive: true });

const SIZES = [
  [1280, 900],
  [390, 844],
];
const CASES = { feature: { nth: 0 }, portrait: { nth: 0 }, contain: { nth: 0 }, strip: { nth: 0 } };
const STEP = 16;

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

/** The test pictures: a frame band at every edge, a grid of labelled cells and a disc in the middle, so a crop shows. */
const PICTURE_SET = [
  ["landscape-3x2.png", 1200, 800, "#1d4ed8", "#f97316"],
  ["landscape-3x2-b.png", 1200, 800, "#047857", "#facc15"],
  ["portrait-2x3.png", 800, 1200, "#7c3aed", "#22d3ee"],
  ["wide-16x9.png", 1600, 900, "#be123c", "#a3e635"],
  ["square-1x1.png", 900, 900, "#0f766e", "#f472b6"],
];
if (PICTURE_SET.some(([name]) => !existsSync(path.join(PICTURES, name)))) {
  const page = await browser.newPage();
  for (const [name, width, height, from, to] of PICTURE_SET) {
    const data = await page.evaluate(
      ({ width, height, from, to }) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const g = canvas.getContext("2d");
        const fill = g.createLinearGradient(0, 0, width, height);
        fill.addColorStop(0, from);
        fill.addColorStop(1, to);
        g.fillStyle = fill;
        g.fillRect(0, 0, width, height);
        const cols = 6;
        const rows = Math.round((cols * height) / width);
        g.strokeStyle = "rgba(255,255,255,0.55)";
        g.lineWidth = Math.max(2, width / 300);
        g.fillStyle = "rgba(255,255,255,0.9)";
        g.font = `600 ${Math.round(width / 22)}px sans-serif`;
        g.textAlign = "center";
        g.textBaseline = "middle";
        for (let c = 0; c < cols; c += 1) {
          for (let r = 0; r < rows; r += 1) {
            g.strokeRect((c * width) / cols, (r * height) / rows, width / cols, height / rows);
            g.fillText(`${String.fromCharCode(65 + c)}${r + 1}`, ((c + 0.5) * width) / cols, ((r + 0.5) * height) / rows);
          }
        }
        g.beginPath();
        g.arc(width / 2, height / 2, Math.min(width, height) / 6, 0, Math.PI * 2);
        g.fillStyle = "#ffffff";
        g.fill();
        const band = Math.round(Math.min(width, height) * 0.06);
        g.fillStyle = "#e11d48";
        g.fillRect(0, 0, width, band);
        g.fillRect(0, height - band, width, band);
        g.fillStyle = "#111827";
        g.fillRect(0, 0, band, height);
        g.fillRect(width - band, 0, band, height);
        return canvas.toDataURL("image/png").split(",")[1];
      },
      { width, height, from, to },
    );
    writeFileSync(path.join(PICTURES, name), Buffer.from(data, "base64"));
  }
  await page.close();
}

/** Installed in the page: measures the thumbnail and the moving picture in Motion's postRender step, every frame. */
const RECORDER = (opener) => {
  const box = (r) => ({ x: Math.round(r.left * 100) / 100, y: Math.round(r.top * 100) / 100, w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 });
  const intersect = (a, b) => {
    const left = Math.max(a.left, b.left);
    const top = Math.max(a.top, b.top);
    const right = Math.min(a.left + a.width, b.left + b.width);
    const bottom = Math.min(a.top + a.height, b.top + b.height);
    return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };
  const insetOf = (clip) => {
    const m = /inset\(([^)]*)\)/.exec(clip || "");
    if (!m) return null;
    const [inner, round] = m[1].split(" round ");
    const v = inner.trim().split(/\s+/).map(parseFloat);
    const [t, r = t, b = t, l = r] = v;
    return { t, r, b, l, radius: round ? parseFloat(round) : 0 };
  };
  const position = (value, room) => (value.endsWith("%") ? (parseFloat(value) / 100) * room : parseFloat(value) || 0);
  /** The whole picture's rect as drawn: the img's (transformed) box, its natural size, object-fit and object-position. */
  const drawn = (img) => {
    const r = img.getBoundingClientRect();
    const scale = img.offsetWidth ? r.width / img.offsetWidth : 1;
    const s = getComputedStyle(img);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) return { rect: r, fit: s.objectFit, objectPosition: s.objectPosition };
    let k;
    if (s.objectFit === "cover") k = Math.max(r.width / nw, r.height / nh);
    else if (s.objectFit === "contain") k = Math.min(r.width / nw, r.height / nh);
    else if (s.objectFit === "none") k = scale;
    else if (s.objectFit === "scale-down") k = Math.min(scale, Math.min(r.width / nw, r.height / nh));
    else return { rect: r, fit: s.objectFit, objectPosition: s.objectPosition };
    const w = nw * k;
    const h = nh * k;
    const [px = "50%", py = "50%"] = s.objectPosition.split(/\s+/);
    return { rect: { left: r.left + position(px, r.width - w), top: r.top + position(py, r.height - h), width: w, height: h }, fit: s.objectFit, objectPosition: s.objectPosition };
  };
  /** What of the img shows: its drawn rect cut by every clipping box around it, the corner radius of the tightest one, its opacity. */
  const look = (img) => {
    if (!img || !img.isConnected) return null;
    const { rect, fit, objectPosition } = drawn(img);
    let shown = rect;
    let radius = 0;
    let opacity = 1;
    let visible = true;
    for (let el = img; el && el !== document.documentElement; el = el.parentElement) {
      const s = getComputedStyle(el);
      opacity *= parseFloat(s.opacity);
      if (s.visibility === "hidden" || s.display === "none") visible = false;
      const r = el.getBoundingClientRect();
      const scale = el.offsetWidth ? r.width / el.offsetWidth : 1;
      const clip = insetOf(s.clipPath);
      if (clip) {
        const cut = { left: r.left + clip.l * scale, top: r.top + clip.t * scale, width: r.width - (clip.l + clip.r) * scale, height: r.height - (clip.t + clip.b) * scale };
        shown = intersect(shown, cut);
        // The window's top-left corner is rounded only where it is the clipping box's own corner.
        radius = Math.abs(shown.left - cut.left) < 0.5 && Math.abs(shown.top - cut.top) < 0.5 ? clip.radius * scale : radius;
      }
      if (el !== img && (s.overflow === "hidden" || s.overflowX === "hidden" || s.overflow === "clip")) {
        shown = intersect(shown, r);
        const corner = Math.abs(shown.left - r.left) < 0.5 && Math.abs(shown.top - r.top) < 0.5;
        if (corner && parseFloat(s.borderTopLeftRadius) > 0) radius = Math.max(radius, parseFloat(s.borderTopLeftRadius) * scale);
      }
    }
    return { picture: box(rect), shown: box(shown), radius: Math.round(radius * 100) / 100, fit, objectPosition, opacity: Math.round(opacity * 1000) / 1000, visible };
  };
  const diff = (a, b) => (a && b ? Math.round(Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h)) * 100) / 100 : null);
  const thumbImg = opener.querySelector("img");
  window.__vf = { frames: [], phase: "rest", t0: performance.now() };
  const tick = () => {
    const rec = window.__vf;
    if (!rec || rec.stopped) return;
    const lightbox = document.querySelector(".uc-lightbox");
    const figure = lightbox?.querySelector(".uc-lightbox-figure");
    const moving = figure ? [...figure.querySelectorAll("img")].find((img) => img.naturalWidth > 0) ?? figure.querySelector("img") : null;
    const thumb = look(thumbImg);
    const fig = moving ? look(moving) : null;
    const scrim = lightbox?.querySelector(".uc-lightbox-scrim");
    rec.frames.push({
      phase: rec.phase,
      t: Math.round(performance.now() - rec.t0),
      lightbox: Boolean(lightbox),
      shown: lightbox?.getAttribute("data-shown") === "true",
      scrim: scrim ? Math.round(parseFloat(getComputedStyle(scrim).opacity) * 1000) / 1000 : null,
      blur: scrim ? getComputedStyle(scrim).backdropFilter !== "none" : false,
      figureTransform: figure ? getComputedStyle(figure).transform : null,
      figureClip: figure ? getComputedStyle(figure).clipPath : null,
      thumb,
      figure: fig,
      delta: fig && thumb ? { picture: diff(fig.picture, thumb.picture), shown: diff(fig.shown, thumb.shown), radius: Math.round(Math.abs(fig.radius - thumb.radius) * 100) / 100 } : null,
    });
  };
  window.__ucFrame.postRender(tick, true);
};

/** Crops `png` to `rect` (page pixels, relative to the shot's own origin). */
function crop(png, rect) {
  const outPng = new PNG({ width: rect.w, height: rect.h });
  PNG.bitblt(png, outPng, rect.x, rect.y, rect.w, rect.h, 0, 0);
  return outPng;
}

const summary = { base, at: new Date().toISOString(), runs: {} };
const allFrames = {};
for (const [width, height] of SIZES) {
  for (const name of only) {
    const spec = CASES[name];
    if (!spec) continue;
    const dir = path.join(out, String(width), name);
    mkdirSync(dir, { recursive: true });
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
    await context.route("https://images.example.com/viewer-fit/**", (route) => {
      const file = path.join(PICTURES, path.basename(new URL(route.request().url()).pathname));
      return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    await page.clock.install({ time: new Date("2026-10-09T20:00:00Z") });
    await page.goto(`${base}/dev-cards/gallery-viewer-fit.html?only=${name}`, { waitUntil: "load", timeout: 120000 });
    for (let k = 0; k < 100 && !(await page.locator("body[data-gallery-ready]").count()); k += 1) {
      await page.clock.runFor(100);
      await page.waitForTimeout(50);
    }
    await page.clock.runFor(1500);
    await page.waitForSelector("body[data-gallery-ready]");
    await page.clock.pauseAt(new Date("2026-10-09T20:00:10Z"));
    const opener = page.locator(`section[data-section="${name}"] button.uc-img-open`).nth(spec.nth);
    await opener.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForFunction((el) => el.querySelector("img")?.complete, await opener.elementHandle());
    await page.clock.runFor(200);
    const thumbBox = await opener.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    });
    const pad = 16;
    const clip = { x: Math.max(0, thumbBox.x - pad), y: Math.max(0, thumbBox.y - pad), width: Math.min(width, thumbBox.w + 2 * pad), height: thumbBox.h + 2 * pad };
    const inner = { x: thumbBox.x - clip.x, y: thumbBox.y - clip.y, w: thumbBox.w, h: thumbBox.h };
    const shot = async (file) => {
      const buffer = await page.screenshot({ clip, path: path.join(dir, file) });
      return crop(PNG.sync.read(buffer), inner);
    };
    const rest = await shot("rest.png");
    const differs = (png) => pixelmatch(rest.data, png.data, null, inner.w, inner.h, { threshold: 0.05 });

    await opener.evaluate(RECORDER);
    const step = async (phase, file) => {
      await page.clock.runFor(STEP);
      const png = await shot(file);
      const frames = await page.evaluate(() => window.__vf.frames.length);
      return { phase, file, frames, diff: differs(png) };
    };

    // Open: a click on the thumbnail; the zoom layer and the picture load over real time, then frames are stepped.
    await page.evaluate(() => {
      window.__vf.phase = "open";
    });
    await opener.evaluate((el) => el.click());
    for (let k = 0; k < 60 && !(await page.evaluate(() => document.querySelector(".uc-lightbox-zoom img")?.complete)); k += 1) await page.waitForTimeout(50);
    await page.waitForTimeout(100);
    const shots = [];
    for (let k = 0; k < 30; k += 1) {
      shots.push(await step("open", `open-${String(k).padStart(3, "0")}.png`));
      if (await page.evaluate(() => document.querySelector(".uc-lightbox")?.getAttribute("data-shown") === "true")) {
        if (shots.filter((s) => s.phase === "open").length > 2 && shots.at(-1).settled) break;
        shots.at(-1).settled = true;
      }
    }
    await page.clock.runFor(400);
    await page.evaluate(() => {
      window.__vf.phase = "close";
    });
    // Close: Esc, as a person does; then frames until the viewer has gone and a few after it.
    await page.keyboard.press("Escape");
    let gone = 0;
    for (let k = 0; k < 40 && gone < 4; k += 1) {
      shots.push(await step("close", `close-${String(k).padStart(3, "0")}.png`));
      if (!(await page.evaluate(() => Boolean(document.querySelector(".uc-lightbox"))))) gone += 1;
    }
    await page.clock.runFor(500);
    const after = await shot("after.png");
    const frames = await page.evaluate(() => {
      window.__vf.stopped = true;
      return window.__vf.frames;
    });
    allFrames[`${width}/${name}`] = frames;

    const closing = frames.filter((f) => f.phase === "close");
    const lastWith = closing.filter((f) => f.lightbox).at(-1) ?? null;
    const firstWithout = closing.find((f, i) => !f.lightbox && i > 0 && closing[i - 1].lightbox) ?? null;
    const opening = frames.filter((f) => f.phase === "open" && f.figure && f.figure.visible && f.figure.opacity > 0);
    // Frames where the thumbnail's own picture and the moving picture both show while they differ: a double, or the
    // thumbnail shown before the moving picture has landed on it.
    const both = frames.filter((f) => f.thumb?.visible && f.figure?.visible && f.figure.opacity > 0 && f.delta && Math.max(f.delta.picture, f.delta.shown) > 0.5);
    const moving = frames.filter((f) => f.figureTransform && f.figureTransform !== "none");
    const blurWhileMoving = moving.filter((f) => f.blur).length;
    summary.runs[`${width}/${name}`] = {
      thumb: thumbBox,
      errors,
      open: { firstVisible: opening[0] ?? null },
      bothShowingOffPose: both.length,
      movingFrames: moving.length,
      blurWhileMoving,
      close: { lastWithViewer: lastWith, firstWithout },
      shots: shots.map(({ phase, file, frames: at, diff }) => ({ phase, file, frame: at, diff })),
      afterDiff: differs(after),
    };
    console.log(
      `${width}/${name}`,
      JSON.stringify({
        openFirst: opening[0] ? { delta: opening[0].delta, fit: opening[0].figure.fit, thumbVisible: opening[0].thumb?.visible } : null,
        bothShowingOffPose: both.length,
        movingFrames: moving.length,
        blurWhileMoving,
        closeLast: lastWith ? { delta: lastWith.delta, fit: lastWith.figure?.fit, thumbFit: lastWith.thumb?.fit } : null,
        closeDiffs: shots.filter((s) => s.phase === "close").map((s) => s.diff),
        afterDiff: differs(after),
        errors: errors.length,
      }),
    );
    await context.close();
  }
}
writeFileSync(path.join(out, "frames.json"), JSON.stringify(allFrames, null, 1));
// The same frames as a table to read: per frame, the thumbnail's and the moving picture's drawn rect, shown window,
// corner, object-fit and whether each shows, and the difference between them.
const rect = (r) => (r ? `${r.x},${r.y} ${r.w}x${r.h}` : "-");
const side = (v) => (v ? `${v.visible && v.opacity > 0 ? "shown " : "hidden"} ${v.fit.padEnd(7)} picture ${rect(v.picture).padEnd(28)} window ${rect(v.shown).padEnd(28)} r${v.radius}` : "none");
const table = Object.entries(allFrames)
  .map(([run, frames]) => [`# ${run}`, ...frames.map((f) => `${f.phase.padEnd(5)} ${String(f.t).padStart(5)}ms viewer ${f.lightbox ? "yes" : "no "} | thumb ${side(f.thumb)} | moving ${side(f.figure)} | delta ${f.delta ? `${f.delta.picture}/${f.delta.shown}/r${f.delta.radius}` : "-"}`)].join("\n"))
  .join("\n\n");
writeFileSync(path.join(out, "frames.txt"), `${table}\n`);
writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 1));
await browser.close();
