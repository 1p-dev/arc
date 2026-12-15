/**
 * Shots and frame records of the full-screen viewer (components/Lightbox.tsx) on the viewer-min gallery
 * (gallery-viewer-min.tsx), at 1280 and 390 wide (DECISIONS 80). Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3311 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-viewer-min.shoot.mjs http://127.0.0.1:3311 .local/cards-shots/viewer-min/after [cases]
 *
 * Cases (comma separated, default all): `product`, `wide`, `contain`, `pair`, `large` (see the gallery).
 *
 * Per case and width: `rest.png` (the card), `open.png` (the viewer at rest, the whole screen), `next.png` for `pair`
 * (the second picture, reached with the arrow key), and the measures in `summary.json`: the picture's natural size,
 * the rect the card draws the whole picture at (its box, natural size, object-fit and object-position, through any
 * transform), and the viewer's picture at rest, with the ratio of the viewer's width to the card's (`ratio` under 1 is
 * the fault: the click zoomed the picture smaller). The page's clock is Playwright's, paused and stepped 16 ms at a
 * time, and every frame of the open and the close is measured in Motion's postRender step: the moving picture's whole
 * rect (the figure's box through its transform) against the thumbnail's drawn rect. `openFirst` is the first frame the
 * moving picture shows (0 means it starts on the thumbnail), `settleJump` the largest change between the last moving
 * frame and the viewer at rest (0 means it lands on its size), `closeLast` the last frame with the viewer (0 means it
 * lands on the thumbnail). Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3311";
const out = path.resolve(process.argv[3] ?? ".local/cards-shots/viewer-min/after");
const only = (process.argv[4] ?? "product,wide,contain,pair,large").split(",");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const PICTURES = path.resolve(out, "../pictures");
mkdirSync(out, { recursive: true });
mkdirSync(PICTURES, { recursive: true });

const SIZES = [
  [1280, 900],
  [390, 844],
];
const STEP = 16;

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

/** The test pictures: a frame band at every edge, a grid of labelled cells and a disc in the middle, so a crop shows. */
const PICTURE_SET = [
  ["small-160.png", 160, 160, "#0f766e", "#f472b6"],
  ["small-160x120.png", 160, 120, "#1d4ed8", "#f97316"],
  ["small-200x150.png", 200, 150, "#7c3aed", "#22d3ee"],
  ["small-160x90.png", 160, 90, "#be123c", "#a3e635"],
  ["small-160x90-b.png", 160, 90, "#047857", "#facc15"],
  ["square-900.png", 900, 900, "#334155", "#38bdf8"],
  ["large-1200x800.png", 1200, 800, "#1e3a8a", "#fb7185"],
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
        const cols = 4;
        const rows = Math.max(1, Math.round((cols * height) / width));
        g.strokeStyle = "rgba(255,255,255,0.6)";
        g.lineWidth = Math.max(1, width / 160);
        g.fillStyle = "rgba(255,255,255,0.92)";
        g.font = `600 ${Math.round(width / 14)}px sans-serif`;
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
        const band = Math.max(2, Math.round(Math.min(width, height) * 0.06));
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

/** Installed in the page: the measures, and a recorder of every frame in Motion's postRender step. */
const INSTALL = () => {
  const round = (n) => Math.round(n * 100) / 100;
  const box = (r) => ({ x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) });
  const position = (value, room) => (value.endsWith("%") ? (parseFloat(value) / 100) * room : parseFloat(value) || 0);
  /** The whole picture's rect as the card draws it: the img's (transformed) box, its natural size, object-fit and object-position. */
  const drawn = (img) => {
    const r = img.getBoundingClientRect();
    const s = getComputedStyle(img);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh || s.objectFit === "fill") return box(r);
    const k = s.objectFit === "contain" ? Math.min(r.width / nw, r.height / nh) : Math.max(r.width / nw, r.height / nh);
    const w = nw * k;
    const h = nh * k;
    const [px = "50%", py = "50%"] = s.objectPosition.split(/\s+/);
    return box({ left: r.left + position(px, r.width - w), top: r.top + position(py, r.height - h), width: w, height: h });
  };
  const delta = (a, b) => (a && b ? round(Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h))) : null);
  const visible = (el) => {
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) if (getComputedStyle(e).visibility === "hidden") return false;
    return true;
  };
  /** The viewer now: its picture's natural size, the moving or resting picture's whole rect, and the thumbnail it belongs to. */
  const viewer = (thumb) => {
    const lightbox = document.querySelector(".uc-lightbox");
    const figure = lightbox?.querySelector(".uc-lightbox-figure");
    const img = figure ? [...figure.querySelectorAll("img")].find((i) => i.naturalWidth > 0) ?? null : null;
    return {
      lightbox: Boolean(lightbox),
      shown: lightbox?.getAttribute("data-shown") === "true",
      label: lightbox?.getAttribute("aria-label") ?? null,
      natural: img ? { w: img.naturalWidth, h: img.naturalHeight } : null,
      figure: figure ? box(figure.getBoundingClientRect()) : null,
      figureVisible: figure ? visible(figure) : false,
      transform: figure ? figure.style.transform : null,
      thumb: thumb ? drawn(thumb) : null,
      thumbBox: thumb ? box(thumb.getBoundingClientRect()) : null,
      thumbVisible: thumb ? visible(thumb) : false,
    };
  };
  window.__vm = { frames: [], phase: "rest", delta, viewer, drawn };
  window.__vmThumb = null;
  const tick = () => {
    const rec = window.__vm;
    if (rec.stopped) return;
    const v = viewer(window.__vmThumb);
    rec.frames.push({ phase: rec.phase, ...v, delta: v.figure && v.thumb ? delta(v.figure, v.thumb) : null });
  };
  window.__ucFrame.postRender(tick, true);
};

const summary = { base, at: new Date().toISOString(), runs: {} };
for (const [width, height] of SIZES) {
  for (const name of only) {
    const dir = path.join(out, String(width), name);
    mkdirSync(dir, { recursive: true });
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
    await context.route("https://images.example.com/viewer-min/**", (route) => {
      const file = path.join(PICTURES, path.basename(new URL(route.request().url()).pathname));
      return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    await page.clock.install({ time: new Date("2026-10-11T10:00:00Z") });
    await page.goto(`${base}/dev-cards/gallery-viewer-min.html?only=${name}`, { waitUntil: "load", timeout: 120000 });
    for (let k = 0; k < 100 && !(await page.locator("body[data-gallery-ready]").count()); k += 1) {
      await page.clock.runFor(100);
      await page.waitForTimeout(50);
    }
    await page.clock.runFor(1500);
    await page.waitForSelector("body[data-gallery-ready]");
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
    const section = page.locator(`section[data-section="${name}"]`);
    const opener = section.locator("button.uc-img-open").first();
    await opener.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (let k = 0; k < 60 && !(await section.evaluate((s) => [...s.querySelectorAll("img.uc-img")].every((i) => i.complete && i.naturalWidth > 0))); k += 1) await page.waitForTimeout(50);
    await page.clock.runFor(200);
    await section.screenshot({ path: path.join(dir, "rest.png") });

    await page.evaluate(INSTALL);
    await opener.evaluate((el) => {
      window.__vmThumb = el.querySelector("img");
    });
    const step = async (n = 1) => {
      for (let k = 0; k < n; k += 1) await page.clock.runFor(STEP);
    };
    const settle = async () => {
      for (let k = 0; k < 60 && !(await page.evaluate(() => document.querySelector(".uc-lightbox-zoom img")?.complete)); k += 1) await page.waitForTimeout(50);
      await page.waitForTimeout(100);
      for (let k = 0; k < 40; k += 1) {
        await step();
        if (await page.evaluate(() => document.querySelector(".uc-lightbox")?.getAttribute("data-shown") === "true")) break;
      }
      await step(4);
    };

    // Open: a click on the thumbnail, then frames until the viewer is at rest.
    await page.evaluate(() => {
      window.__vm.phase = "open";
    });
    await opener.evaluate((el) => el.click());
    await settle();
    await page.evaluate(() => {
      window.__vm.phase = "rest-open";
    });
    await step(2);
    const atRest = await page.evaluate(() => window.__vm.viewer(window.__vmThumb));
    // The scrim's blur arrives once the picture has landed (DECISIONS 87), as a CSS transition on the browser's own
    // clock, which the paused page clock does not hold: real time for it to finish before the viewer is shot at rest.
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(dir, "open.png") });

    // The second picture of the pair, with the arrow key: sized from its own drawing in the card.
    let next = null;
    if (name === "pair") {
      await page.evaluate(() => {
        window.__vmThumb = document.querySelectorAll('section[data-section="pair"] img.uc-img')[1];
        window.__vm.phase = "next";
      });
      await page.keyboard.press("ArrowRight");
      await settle();
      await step(10);
      next = await page.evaluate(() => window.__vm.viewer(window.__vmThumb));
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(dir, "next.png") });
      await page.keyboard.press("ArrowLeft");
      await settle();
      await step(10);
      await page.evaluate(() => {
        window.__vmThumb = document.querySelector('section[data-section="pair"] img.uc-img');
      });
    }

    // Close: Esc, then frames until the viewer has gone and a few after it.
    await page.evaluate(() => {
      window.__vm.phase = "close";
    });
    await page.keyboard.press("Escape");
    // The scrim's blur leaves before the picture moves back (DECISIONS 87): its transition runs on the browser's own
    // clock, so it is waited for in real time before the paused page clock is stepped through the move.
    for (let k = 0; k < 50 && (await page.evaluate(() => (document.querySelector(".uc-lightbox-scrim")?.getAnimations().length ?? 0) > 0)); k += 1) await page.waitForTimeout(20);
    let gone = 0;
    for (let k = 0; k < 60 && gone < 3; k += 1) {
      await step();
      if (!(await page.evaluate(() => Boolean(document.querySelector(".uc-lightbox"))))) gone += 1;
    }
    const frames = await page.evaluate(() => {
      window.__vm.stopped = true;
      return window.__vm.frames;
    });
    writeFileSync(path.join(dir, "frames.json"), JSON.stringify(frames, null, 1));

    const opening = frames.filter((f) => f.phase === "open" && f.figure && f.figureVisible);
    const moving = opening.filter((f) => f.transform);
    const lastMoving = moving.at(-1) ?? null;
    const closing = frames.filter((f) => f.phase === "close" && f.lightbox && f.figureVisible);
    const ratio = atRest.figure && atRest.thumb ? Math.round((atRest.figure.w / atRest.thumb.w) * 1000) / 1000 : null;
    const run = {
      errors,
      natural: atRest.natural,
      thumbBox: atRest.thumbBox,
      thumbDrawn: atRest.thumb,
      viewer: atRest.figure,
      ratio,
      openFirst: opening[0]?.delta ?? null,
      settleJump: lastMoving && atRest.figure ? Math.max(...["x", "y", "w", "h"].map((k) => Math.round(Math.abs(lastMoving.figure[k] - atRest.figure[k]) * 100) / 100)) : null,
      openFrames: opening.length,
      closeLast: closing.at(-1)?.delta ?? null,
      closeFrames: closing.length,
      bothShowing: frames.filter((f) => f.thumbVisible && f.figureVisible && f.lightbox && (f.phase === "open" || f.phase === "close") && f.delta > 0.5).length,
      next: next ? { natural: next.natural, thumbDrawn: next.thumb, viewer: next.figure, ratio: next.figure && next.thumb ? Math.round((next.figure.w / next.thumb.w) * 1000) / 1000 : null } : undefined,
    };
    summary.runs[`${width}/${name}`] = run;
    const r = (b) => (b ? `${b.w}x${b.h}` : "-");
    console.log(
      `${width}/${name}`.padEnd(13),
      `natural ${r(run.natural)}`.padEnd(18),
      `card ${r(run.thumbDrawn)}`.padEnd(20),
      `viewer ${r(run.viewer)}`.padEnd(22),
      `ratio ${run.ratio}`.padEnd(12),
      `openFirst ${run.openFirst} settleJump ${run.settleJump} closeLast ${run.closeLast} both ${run.bothShowing}`,
      next ? `| next card ${r(run.next.thumbDrawn)} viewer ${r(run.next.viewer)} ratio ${run.next.ratio}` : "",
      errors.length ? `errors ${errors.length}` : "",
    );
    await context.close();
  }
}
writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 1));
await browser.close();
