/**
 * Shots and measurements of the live-fixes-2 gallery (gallery-live-fixes-2.tsx) at 1280 and 390 wide, in one theme a run.
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3471 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-live-fixes-2.shoot.mjs http://127.0.0.1:3471 .local/cards-shots/live-fixes-2/after --theme dark
 *
 * At 390 the page is a phone (a touch screen, so `(pointer: coarse)` holds); at 1280 a desktop with a mouse. Per width it
 * writes `<section>-<width>-<theme>.png` for every section, the crops named below, and these readings to
 * result-<theme>.json:
 * - `hits` (390 only; fault 1): every control on this gallery's products, slots, deck and checklist and on the live-look
 *   gallery's targets, ticks, side and picture sections, and in the deck's open fan (its first card opened and turned)
 *   and a product picture's viewer. For each, its drawn box and its press layer (the `::before` a
 *   coarse pointer gives it, read from its computed geometry), then elementFromPoint on a 2 px grid over the two: a point
 *   that lands on another control is a press of one control over another's face or press (`taken`; `face` counts those
 *   inside its own drawn box). Also the press along the lines through its centre, as the live-look shooter measured it.
 * - `chart` (faults 2 and 3): per chart, each value's figures (across, their box from getBBox; up and down, 9 px over the
 *   baseline to 3 px under it), the line points within 1 px of them (each line sampled every 0.5 px along its length)
 *   and the pixels of a line's colour there in a shot (`inked`),
 *   whether any two values meet, and every lone point of the second line (a moveto with no line after it, or a dot
 *   marked as one) with the pixels of the second line's colour within 6 px of it in a shot.
 * - `slots` (fault 4): each day's name, whether it is drawn, and what is drawn under it.
 * - `deck` (fault 5): the deck focused, the fan opened with Enter and closed with Escape: where focus is, whether it is
 *   :focus-visible, what draws the ring (the deck's outline, the stage's, or a layer over the stage) and how, the ring's
 *   colour against what is under it, and the
 *   pixels along the ring's middle in a shot, each against what is under it (`ringPixels`: how many of them reach 3:1).
 * - `ticks` (fault 6): each unticked circle's ring colour and its contrast with what is under it, and its darkest pixel.
 * - `fan` (fault 7): the twelve-card deck's fan opened at the width (and at 1280 by 720), each fan card's box against the
 *   viewport: how many reach past an edge, and by how much at most.
 * Chrome is the keyring-free launch (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const valued = new Set(["--widths", "--only", "--theme"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = positional[0] ?? "http://127.0.0.1:3471";
const out = path.resolve(positional[1] ?? ".");
const widths = arg("--widths", "1280,390").split(",").map(Number);
const only = arg("--only", "hits,chart,slots,deck,ticks,fan,shots").split(",");
const theme = arg("--theme", "light");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SECTIONS = ["products", "chart", "slots", "deck", "checklist", "fan"];

// Greyscale text: subpixel fringes on the figures would read as a line's colour in the pixel counts.
const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain", "--disable-lcd-text"] });

/** Three pictures drawn once in a page, served for both galleries' picture hosts. */
async function drawPictures() {
  const page = await browser.newPage();
  const pictures = await page.evaluate(() => {
    const draw = (from, to) => {
      const canvas = document.createElement("canvas");
      canvas.width = 960;
      canvas.height = 540;
      const g = canvas.getContext("2d");
      const grad = g.createLinearGradient(0, 0, 960, 540);
      grad.addColorStop(0, from);
      grad.addColorStop(1, to);
      g.fillStyle = grad;
      g.fillRect(0, 0, 960, 540);
      g.fillStyle = "rgba(255,255,255,0.35)";
      for (let i = 0; i < 10; i += 1) g.fillRect(60 + i * 88, 300 - (i % 3) * 40, 40, 140 + (i % 3) * 40);
      return canvas.toDataURL("image/png").split(",")[1];
    };
    return { "lamp-1.png": draw("#fde68a", "#b45309"), "lamp-2.png": draw("#dbeafe", "#f8fafc"), "lamp-3.png": draw("#0f172a", "#334155"), "barrier-light.png": draw("#dbeafe", "#f8fafc"), "barrier-dark.png": draw("#0f172a", "#334155") };
  });
  await page.close();
  return Object.fromEntries(Object.entries(pictures).map(([name, b64]) => [name, Buffer.from(b64, "base64")]));
}
const PICTURES = await drawPictures();

/** In-page helpers, installed once per page: colours, contrast, the colour under an element, a control's press. */
const HELPERS = () => {
  const parse = (value) => {
    const m = /rgba?\(([^)]+)\)|color\(srgb ([^)]+)\)/.exec(value ?? "");
    if (!m) return null;
    if (m[1]) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 };
    }
    const p = m[2].split(/[\s/]+/).filter(Boolean).map(Number);
    return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p[3] ?? 1 };
  };
  const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  const lum = (c) => {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const contrast = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
  };
  /** The opaque colour under an element: its own background (with `self`) and its ancestors', composited, down to the page. */
  const under = (el, self = false) => {
    const layers = [];
    for (let at = self ? el : el.parentElement; at; at = at.parentElement) {
      const c = parse(getComputedStyle(at).backgroundColor);
      if (c && c.a > 0) {
        layers.push(c);
        if (c.a >= 1) break;
      }
    }
    let colour = { r: 255, g: 255, b: 255, a: 1 };
    for (const layer of layers.reverse()) colour = over(layer, colour);
    return colour;
  };
  const hex = (c) => (c ? `rgb(${Math.round(c.r)} ${Math.round(c.g)} ${Math.round(c.b)}${c.a < 1 ? ` / ${Math.round(c.a * 100) / 100}` : ""})` : null);
  const CONTROL = 'button, a[href], [role="radio"], [role="checkbox"], [role="tab"], [role="button"], [role="slider"], input, textarea, select';
  /** What a press at a point lands on, as the control it belongs to (a tick row's label is its box's). */
  const controlAt = (x, y) => document.elementFromPoint(x, y)?.closest(`${CONTROL}, label`) ?? null;
  const group = (el) => {
    const row = el.closest(".uc-check");
    return row ? [...row.querySelectorAll(`${CONTROL}, label`)] : [el];
  };
  const name = (el) => (el.getAttribute("aria-label") || el.textContent || el.className || el.tagName).replace(/\s+/g, " ").trim().slice(0, 40);
  /** A control's press layer: its `::before` where a coarse pointer gives it one, read from its computed geometry. */
  const layerOf = (el) => {
    const box = el.getBoundingClientRect();
    const s = getComputedStyle(el, "::before");
    const cs = getComputedStyle(el);
    if (s.content === "none" || s.position !== "absolute" || cs.position === "static") return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    const m = /matrix\(([^)]+)\)/.exec(s.transform);
    const t = m ? m[1].split(",").map(Number) : [1, 0, 0, 1, 0, 0];
    const left = box.left + parseFloat(cs.borderLeftWidth) + parseFloat(s.left) + t[4];
    const top = box.top + parseFloat(cs.borderTopWidth) + parseFloat(s.top) + t[5];
    return { left, top, right: left + parseFloat(s.width), bottom: top + parseFloat(s.height) };
  };
  /** Every point of a control's face and press layer on a 2 px grid: any that lands on another control is a press taken. */
  const probe = (el) => {
    const box = el.getBoundingClientRect();
    const layer = layerOf(el);
    const mine = group(el);
    const own = (at) => at !== null && (mine.includes(at) || el.contains(at) || at.contains(el));
    const area = { left: Math.min(box.left, layer.left), top: Math.min(box.top, layer.top), right: Math.max(box.right, layer.right), bottom: Math.max(box.bottom, layer.bottom) };
    // Half-open, as a press is: a point on the edge two boxes share is the one after it, never both.
    const inside = (r, x, y) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    let points = 0;
    let taken = 0;
    let face = 0;
    let bare = 0;
    const examples = [];
    for (let x = area.left + 1; x < area.right; x += 2) {
      for (let y = area.top + 1; y < area.bottom; y += 2) {
        if (!inside(box, x, y) && !inside(layer, x, y)) continue;
        points += 1;
        const at = controlAt(x, y);
        if (own(at)) continue;
        if (at === null) {
          bare += 1;
          continue;
        }
        taken += 1;
        if (inside(box, x, y)) face += 1;
        if (examples.length < 3) examples.push({ dx: Math.round(x - (box.left + box.width / 2)), dy: Math.round(y - (box.top + box.height / 2)), got: `${at.tagName.toLowerCase()}.${String(at.className).split(" ")[0]} ${name(at)}` });
      }
    }
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const reach = (dx, dy) => {
      let d = 0;
      while (d < 60 && own(controlAt(cx + dx * (d + 1), cy + dy * (d + 1)))) d += 1;
      return d;
    };
    return {
      name: name(el),
      tag: `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]}`,
      drawn: { x: Math.round(box.left), y: Math.round(box.top + scrollY), w: Math.round(box.width), h: Math.round(box.height) },
      layer: { x: Math.round(layer.left), y: Math.round(layer.top + scrollY), w: Math.round(layer.right - layer.left), h: Math.round(layer.bottom - layer.top) },
      press: { w: reach(-1, 0) + reach(1, 0) + 1, h: reach(0, -1) + reach(0, 1) + 1 },
      fitted: el.style.getPropertyValue("--uc-hit") || null,
      points,
      taken,
      face,
      bare,
      examples,
    };
  };
  window.__lf = { parse, over, contrast, under, hex, probe, CONTROL, lum };
};

/** The pixels of a region of the page, read back in the page from a shot: `{ w, h, data }` at the shot's scale. */
async function pixels(page, clip) {
  const png = await page.screenshot({ clip, animations: "disabled" });
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const g = canvas.getContext("2d");
    g.drawImage(img, 0, 0);
    const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
    window.__shot = { w: canvas.width, h: canvas.height, data };
    return { w: canvas.width, h: canvas.height };
  }, png.toString("base64"));
}

async function open(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 30000 });
  await page.waitForFunction(() => [...document.images].every((img) => img.complete), null, { timeout: 8000 }).catch(() => undefined);
  await sleep(600);
}
const gallery = (sections) => `${base}/dev-cards/gallery-live-fixes-2.html?only=${sections}&theme=${theme}`;

const result = { base, theme, at: new Date().toISOString() };
for (const width of widths) {
  const phone = width < 600;
  const scale = phone ? 2 : 1;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, deviceScaleFactor: scale, isMobile: phone, hasTouch: phone, colorScheme: theme });
  await context.route(/https:\/\/images\.example\.com\/.*/, (route) => {
    const body = PICTURES[path.basename(new URL(route.request().url()).pathname)];
    return body ? route.fulfill({ status: 200, contentType: "image/png", body }) : route.fulfill({ status: 404, body: "" });
  });
  await context.addInitScript(HELPERS);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const at = (result[width] = { errors });

  if (only.includes("hits") && phone) {
    at.hits = {};
    const pages = {
      fixes: gallery("products,slots,deck,checklist"),
      liveLook: `${base}/dev-cards/gallery-live-look.html?only=targets,ticks,side,picture&theme=${theme}`,
    };
    /** Every visible control under `scope` (the page, or an open fan or viewer), probed in turn. */
    const probeAll = async (key, scope) => {
      const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      const count = await page.evaluate((scope) => document.querySelector(scope)?.querySelectorAll(window.__lf.CONTROL).length ?? 0, scope);
      const controls = [];
      for (let i = 0; i < count; i += 1) {
        const reading = await page.evaluate(
          async ({ index, scope }) => {
            const el = document.querySelector(scope).querySelectorAll(window.__lf.CONTROL)[index];
            const box = el.getBoundingClientRect();
            if (box.width === 0 || box.height === 0 || el.closest("[inert], [aria-hidden='true']") || getComputedStyle(el).visibility === "hidden") return null;
            if (scope === "body") el.scrollIntoView({ block: "center", inline: "center" });
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return window.__lf.probe(el);
          },
          { index: i, scope },
        );
        if (reading) controls.push(reading);
      }
      const withTaken = controls.filter((c) => c.taken > 0);
      at.hits[key] = { coarse, controls: controls.length, takenControls: withTaken.length, takenPoints: withTaken.reduce((n, c) => n + c.taken, 0), facePoints: withTaken.reduce((n, c) => n + c.face, 0), items: controls };
    };
    for (const [key, url] of Object.entries(pages)) {
      await open(page, url);
      await probeAll(key, "body");
    }
    // The fan's bar and an opened card's controls, and the viewer's buttons: the deck opened from the keyboard, its
    // first card opened and turned (Not yet, Knew it), then a product's picture opened with a tap.
    await open(page, gallery("deck,products"));
    await page.evaluate(() => {
      const deck = document.querySelector('[data-section="deck"] .uc-deck-open');
      deck.scrollIntoView({ block: "center" });
      deck.focus();
    });
    await page.keyboard.press("Enter");
    await sleep(1600);
    await page.keyboard.press("Enter");
    await sleep(900);
    await probeAll("fan", ".ui-card.uc-overlay");
    for (let i = 0; i < 3 && (await page.locator(".ui-card.uc-overlay").count()) > 0; i += 1) {
      await page.keyboard.press("Escape");
      await sleep(1000);
    }
    const opener = page.locator('[data-section="products"] .uc-img-open').first();
    await opener.scrollIntoViewIfNeeded();
    await opener.tap();
    await sleep(1400);
    await probeAll("viewer", ".ui-card.uc-lightbox");
    await page.keyboard.press("Escape");
    await sleep(900);
  }

  if (only.includes("chart")) {
    await open(page, gallery("chart"));
    const figures = await page.evaluate(() => {
      const brandish = (r, g, b, dark) => (dark ? b > r + 80 && g > r + 50 : b > r + 60 && b > g + 60);
      const orangeish = (r, g, b) => r > 150 && r > b + 80 && r > g + 30;
      return [...document.querySelectorAll(".uc-chart")].map((fig, index) => {
        fig.setAttribute("data-shot-chart", String(index));
        const svg = fig.querySelector("svg");
        const lines = [...svg.querySelectorAll("path.uc-chart-line")].map((p) => {
          const length = p.getTotalLength();
          const points = [];
          for (let s = 0; s <= length; s += 0.5) {
            const q = p.getPointAtLength(s);
            points.push([q.x, q.y]);
          }
          return { compare: p.hasAttribute("data-compare"), d: p.getAttribute("d"), points };
        });
        const values = [...svg.querySelectorAll("text.uc-chart-value")].map((t) => {
          // The figures' ink: across, the words' own box; up and down, from 9 px over the baseline to 3 px under it (the
          // figures' height and a comma's tail at 12 px), not the font's whole line box. A line within 1 px of it counts.
          const b = t.getBBox();
          const base = Number(t.getAttribute("y"));
          const box = { left: b.x - 1, top: base - 10, right: b.x + b.width + 1, bottom: base + 4 };
          const crossings = lines.map((line) => line.points.filter(([x, y]) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom).length);
          // Where it sits against its dot (its baseline less the dot's centre, the same line's dot at its x): -10 over it.
          const dot = [...svg.querySelectorAll("circle.uc-chart-dot")].find((c) => c.hasAttribute("data-compare") === t.hasAttribute("data-compare") && Math.abs(Number(c.getAttribute("cx")) - Number(t.getAttribute("x"))) < 0.5);
          const fromDot = dot ? Math.round(base - Number(dot.getAttribute("cy"))) : null;
          return { text: t.textContent, compare: t.hasAttribute("data-compare"), fromDot, box: { x: Math.round(b.x * 10) / 10, y: base - 9, w: Math.round(b.width * 10) / 10, h: 12 }, crossings };
        });
        const meets = [];
        values.forEach((a, i) =>
          values.forEach((b, j) => {
            if (j <= i) return;
            if (a.box.x < b.box.x + b.box.w && b.box.x < a.box.x + a.box.w && a.box.y < b.box.y + b.box.h && b.box.y < a.box.y + a.box.h) meets.push(`${a.text} / ${b.text}`);
          }),
        );
        // A lone point of the second line: a moveto with no line drawn from it, or a dot the view marks as one.
        const lone = [];
        const compare = lines.find((line) => line.compare);
        if (compare) {
          const parts = compare.d.split(/(?=M)/).filter(Boolean);
          for (const part of parts) {
            const m = /^M\s*([-\d.]+)[ ,]+([-\d.]+)/.exec(part);
            if (m && !/L/.test(part)) lone.push({ x: Number(m[1]), y: Number(m[2]) });
          }
        }
        for (const dot of svg.querySelectorAll("circle[data-lone]")) {
          const x = Number(dot.getAttribute("cx"));
          const y = Number(dot.getAttribute("cy"));
          if (!lone.some((p) => Math.abs(p.x - x) < 0.5 && Math.abs(p.y - y) < 0.5)) lone.push({ x, y });
        }
        const r = svg.getBoundingClientRect();
        const vb = svg.viewBox.baseVal;
        return { index, svg: { x: r.left, y: r.top + window.scrollY, w: r.width, h: r.height, vbw: vb.width, vbh: vb.height }, lines: lines.map((l) => ({ compare: l.compare, d: l.d.slice(0, 400) })), values, meets, lone, dark: document.documentElement.classList.contains("dark"), brandish: String(brandish), orangeish: String(orangeish) };
      });
    });
    // Pixels: a line's colour inside each value's box, and the second line's colour round each lone point.
    for (const fig of figures) {
      const handle = await page.$(`[data-shot-chart="${fig.index}"] svg`);
      await handle.scrollIntoViewIfNeeded();
      const r = await handle.boundingBox();
      const clip = { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: r.width + 16, height: r.height + 16 };
      await pixels(page, clip);
      await page.screenshot({ path: path.join(out, `chart-${fig.index}-${width}-${theme}.png`), clip, animations: "disabled" });
      const k = r.width / fig.svg.vbw;
      const read = await page.evaluate(
        ({ fig, clip, r, k, scale }) => {
          const { w, data } = window.__shot;
          const px = (x, y) => {
            const i = (Math.round(y * scale) * w + Math.round(x * scale)) * 4;
            return [data[i], data[i + 1], data[i + 2]];
          };
          const dark = fig.dark;
          const brand = (c) => (dark ? c[2] > c[0] + 80 && c[1] > c[0] + 50 : c[2] > c[0] + 60 && c[2] > c[1] + 60);
          const orange = (c) => c[0] > 150 && c[0] > c[2] + 80 && c[0] > c[1] + 30;
          const toShot = (x, y) => [r.x - clip.x + x * k, r.y - clip.y + y * k];
          const inked = fig.values.map((v) => {
            let n = 0;
            const [x0, y0] = toShot(v.box.x - 1, v.box.y - 1);
            const [x1, y1] = toShot(v.box.x + v.box.w + 1, v.box.y + v.box.h + 1);
            for (let x = x0; x <= x1; x += 1 / scale) for (let y = y0; y <= y1; y += 1 / scale) if (brand(px(x, y)) || orange(px(x, y))) n += 1;
            return n;
          });
          const lone = fig.lone.map((p) => {
            const [cx, cy] = toShot(p.x, p.y);
            let n = 0;
            for (let x = cx - 6; x <= cx + 6; x += 1 / scale) for (let y = cy - 6; y <= cy + 6; y += 1 / scale) if (orange(px(x, y))) n += 1;
            return { ...p, orangePixels: n };
          });
          return { inked, lone };
        },
        { fig, clip, r, k, scale },
      );
      fig.values.forEach((v, i) => (v.inked = read.inked[i]));
      fig.lone = read.lone;
      delete fig.brandish;
      delete fig.orangeish;
    }
    at.chart = figures;
  }

  if (only.includes("slots")) {
    await open(page, gallery("slots"));
    at.slots = await page.evaluate(() =>
      [...document.querySelectorAll('[data-section="slots"] .uc-text[data-variant="overline"]')].map((el) => {
        const column = el.parentElement;
        const shown = (node) => node.checkVisibility() && node.getBoundingClientRect().height > 0;
        const after = [...column.children].filter((child) => child !== el).map((child) => ({ cls: String(child.className).split(" ")[0], drawn: shown(child), text: child.textContent.trim().slice(0, 60), mark: getComputedStyle(child, "::before").content }));
        return { name: el.textContent.trim(), drawn: shown(el), columnHeight: Math.round(column.getBoundingClientRect().height), after };
      }),
    );
  }

  if (only.includes("ticks")) {
    await open(page, gallery("checklist"));
    const ticks = await page.evaluate(() =>
      [...document.querySelectorAll('[data-section="checklist"] .uc-choice-tick')].map((el, i) => {
        el.setAttribute("data-shot-tick", String(i));
        const shadow = getComputedStyle(el).boxShadow;
        const ring = window.__lf.parse(shadow);
        const below = window.__lf.under(el);
        return { shadow, ring: window.__lf.hex(ring), under: window.__lf.hex(below), contrast: ring ? window.__lf.contrast(window.__lf.over(ring, below), below) : null };
      }),
    );
    for (const [i, tick] of ticks.entries()) {
      const handle = await page.$(`[data-shot-tick="${i}"]`);
      await handle.scrollIntoViewIfNeeded();
      const r = await handle.boundingBox();
      await pixels(page, { x: r.x, y: r.y, width: r.width, height: r.height });
      tick.darkest = await page.evaluate((under) => {
        const { data } = window.__shot;
        const u = window.__lf.parse(under);
        let best = 1;
        for (let i = 0; i < data.length; i += 4) best = Math.max(best, window.__lf.contrast({ r: data[i], g: data[i + 1], b: data[i + 2] }, u));
        return best;
      }, tick.under);
      if (i === 0) await page.screenshot({ path: path.join(out, `tick-${width}-${theme}.png`), clip: { x: r.x - 12, y: r.y - 12, width: 260, height: r.height + 24 }, animations: "disabled" });
    }
    at.ticks = ticks;
  }

  if (only.includes("deck")) {
    await open(page, gallery("deck"));
    await page.evaluate(() => {
      const deck = document.querySelector('[data-section="deck"] .uc-deck-open');
      deck.scrollIntoView({ block: "center" });
      deck.focus();
    });
    await page.keyboard.press("Enter");
    await sleep(1600);
    for (let i = 0; i < 3 && (await page.locator(".ui-card.uc-overlay").count()) > 0 && (await page.evaluate(() => getComputedStyle(document.querySelector(".ui-card.uc-overlay")).visibility !== "hidden")); i += 1) {
      await page.keyboard.press("Escape");
      await sleep(1200);
    }
    const reading = await page.evaluate(() => {
      const deck = document.querySelector('[data-section="deck"] .uc-deck-open');
      const stage = deck.closest(".uc-deck-stage");
      // The deck takes focus on its open control (lane cards-deck-a11y; the deck itself is no button). A ring is the
      // control's outline, the stage's, or a layer over the stage (its ::after's border).
      const ring = (el, pseudo) => {
        const s = getComputedStyle(el, pseudo);
        return pseudo
          ? { style: s.content === "none" ? "none" : s.borderTopStyle, width: s.borderTopWidth, colour: s.borderTopColor, offset: `${-parseFloat(s.top) - parseFloat(s.borderTopWidth)}px`, radius: s.borderRadius }
          : { style: s.outlineStyle, width: s.outlineWidth, colour: s.outlineColor, offset: s.outlineOffset, radius: s.borderRadius };
      };
      const rings = { deck: ring(deck), stage: ring(stage), layer: ring(stage, "::after") };
      const by = ["layer", "stage", "deck"].find((key) => rings[key].style !== "none" && parseFloat(rings[key].width) > 0) ?? null;
      const below = window.__lf.under(stage);
      const colour = by ? window.__lf.parse(rings[by].colour) : null;
      const box = by ? (by === "deck" ? deck : stage).getBoundingClientRect() : null;
      return {
        focused: document.activeElement === deck,
        focusVisible: deck.matches(":focus-visible"),
        ...rings,
        drawnBy: by,
        under: window.__lf.hex(below),
        ringContrast: colour ? window.__lf.contrast(window.__lf.over(colour, below), below) : null,
        box: box ? { x: box.left, y: box.top, w: box.width, h: box.height, offset: parseFloat(rings[by].offset), width: parseFloat(rings[by].width) } : null,
      };
    });
    if (reading.box) {
      const { x, y, w, h, offset, width: ow } = reading.box;
      const pad = offset + ow + 6;
      const clip = { x: Math.max(0, x - pad), y: Math.max(0, y - pad), width: w + 2 * pad, height: h + 2 * pad };
      await page.screenshot({ path: path.join(out, `deck-ring-${width}-${theme}.png`), clip, animations: "disabled" });
      await pixels(page, clip);
      reading.ringPixels = await page.evaluate(
        ({ box, clip, scale, under }) => {
          const { w, data } = window.__shot;
          const u = window.__lf.parse(under);
          const at = (x, y) => {
            const i = (Math.round((y - clip.y) * scale) * w + Math.round((x - clip.x) * scale)) * 4;
            return window.__lf.contrast({ r: data[i], g: data[i + 1], b: data[i + 2] }, u);
          };
          // The ring's middle line: offset and half its width outside the box, along the middle 60% of each side.
          const d = box.offset + box.width / 2;
          const samples = [];
          for (let t = 0.2; t <= 0.8; t += 0.02) {
            samples.push(at(box.x + box.w * t, box.y - d), at(box.x + box.w * t, box.y + box.h + d), at(box.x - d, box.y + box.h * t), at(box.x + box.w + d, box.y + box.h * t));
          }
          samples.sort((a, b) => a - b);
          return { samples: samples.length, reach3: samples.filter((c) => c >= 3).length, median: samples[Math.floor(samples.length / 2)], least: samples[0] };
        },
        { box: reading.box, clip, scale, under: reading.under },
      );
    }
    at.deck = reading;
  }

  if (only.includes("fan")) {
    at.fan = [];
    const sizes = phone ? [[width, 844]] : [[width, 900], [width, 720]];
    for (const [vw, vh] of sizes) {
      await page.setViewportSize({ width: vw, height: vh });
      await open(page, gallery("fan"));
      await page.evaluate(() => {
        const deck = document.querySelector('[data-section="fan"] .uc-deck-open');
        deck.scrollIntoView({ block: "center" });
        deck.focus();
      });
      await page.keyboard.press("Enter");
      await sleep(2200);
      const reading = await page.evaluate(() => {
        const W = window.innerWidth;
        const H = window.innerHeight;
        const cards = [...document.querySelectorAll(".ui-card.uc-overlay .uc-fan-card")].map((el) => el.getBoundingClientRect());
        const past = cards.map((r) => Math.max(0, -r.left, r.right - W, -r.top, r.bottom - H));
        return {
          viewport: `${W}x${H}`,
          cards: cards.length,
          faceH: Math.round(cards[0]?.height ?? 0),
          left: Math.round(Math.min(...cards.map((r) => r.left))),
          right: Math.round(Math.max(...cards.map((r) => r.right))),
          top: Math.round(Math.min(...cards.map((r) => r.top))),
          bottom: Math.round(Math.max(...cards.map((r) => r.bottom))),
          outside: past.filter((p) => p > 0.5).length,
          most: Math.round(Math.max(0, ...past)),
        };
      });
      await page.screenshot({ path: path.join(out, `fan-${vw}x${vh}-${theme}.png`), animations: "disabled" });
      at.fan.push(reading);
      await page.keyboard.press("Escape");
      await sleep(900);
    }
    await page.setViewportSize({ width, height: phone ? 844 : 900 });
  }
  await page.close();

  if (only.includes("shots")) {
    // Shots last, from a fresh page: an element shot taller than the viewport resets the emulated metrics.
    const shot = await context.newPage();
    shot.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    await open(shot, gallery(SECTIONS.join(",")));
    at.overflow = await shot.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    for (const section of SECTIONS) {
      const handle = await shot.$(`[data-section="${section}"]`);
      if (handle) await handle.screenshot({ path: path.join(out, `${section}-${width}-${theme}.png`), animations: "disabled" });
    }
    await shot.close();
  }
  await context.close();
}
await browser.close();
writeFileSync(path.join(out, `result-${theme}.json`), JSON.stringify(result, null, 1));
console.log(`wrote ${out}/result-${theme}.json`);
