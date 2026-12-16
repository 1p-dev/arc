/**
 * Shots and readings of the deck on a phone (gallery-phone-deck.tsx; DECISIONS 95 and 96, private-repo/1p/plans/ui-cards/)
 * at 320, 390 and 430 wide (a phone: a touch screen, so `(pointer: coarse)` holds) and 1280 (a desktop with a mouse),
 * light and dark. Serve `ui/` with vite first, then (from the worktree):
 *
 *   node ui/dev-cards/gallery-phone-deck.shoot.mjs http://127.0.0.1:3497 .local/cards-shots/phone-deck/<label> [widths] [themes]
 *
 * Per width and theme, in `<out>/<width>-<theme>/`:
 * - `rest-<deck>.png`: each deck in the chat at rest.
 * - `open-<deck>.png` for the car sites (five, twelve): the deck opened, landed. Then on a phone with a strip:
 *   `next-<deck>.png` after the Next arrow, then ArrowRight, `swipe-<deck>.png` after a finger's swipe to the left
 *   (raw touch events), a swipe back and a hard fling, `end-<deck>.png` after End, then Home; without a strip (the
 *   fan): `card-<deck>.png`, its second card opened.
 * - The flashcards: `flash-front.png` (opened on the first card), `flash-back.png` (turned: the two marks),
 *   `flash-next.png` (marked knew it: the next card), `flash-end.png` (every card marked: the result), `flash-reset.png`
 *   (Start over).
 * `measure.json`: page errors; the page's sideways overflow; per opened deck the cards drawn in the overlay and how far
 * any reaches past the screen, the bar's right edge, the strip's place and counts and how far the card in place sits
 * from the centre after each step (the snap), and on a phone every control in the overlay probed for its press (a
 * 2 px grid of elementFromPoint over its face and its press layer: its width and height of press, any point another
 * control takes). Every outside address (pictures, fonts) is answered from `<out>/../net-cache`, so each run draws the
 * same bytes. Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3497";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/phone-deck/after");
const WIDTHS = (process.argv[4] ?? "320,390,430,1280").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const CACHE = path.resolve(OUT, "../net-cache");
const HEIGHTS = { 320: 640, 390: 844, 430: 932 };
mkdirSync(CACHE, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every outside address from the cache, fetched once; a repeat's `deck=` query shares its original's bytes. */
async function cached(route) {
  const url = route.request().url();
  if (url.startsWith(BASE)) return route.continue();
  const key = url.replace(/([?&])deck=\d+(&|$)/, (_, lead, tail) => (tail ? lead : "")).replace(/[?&]$/, "");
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

/** In the page: what the opened deck draws, and the press probe (as gallery-live-fixes-2.shoot.mjs probes). */
const HELPERS = () => {
  const CONTROL = 'button, a[href], [role="radio"], [role="checkbox"], [role="tab"], [role="button"], [role="slider"], input, textarea, select';
  const shown = (el) => {
    for (let at = el; at; at = at.parentElement) {
      const s = getComputedStyle(at);
      if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) return false;
    }
    return true;
  };
  /** The opened deck: the cards drawn, how far past the screen, the bar, the strip's place and the card in place. */
  const reading = () => {
    const overlay = document.querySelector(".ui-card.uc-overlay");
    if (!overlay) return null;
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const cards = [...overlay.querySelectorAll(".uc-rcard")].filter(shown).map((card) => {
      const r = card.getBoundingClientRect();
      return { label: card.getAttribute("aria-label"), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
    });
    const strip = overlay.querySelector(".uc-strip");
    // What is drawn of each card: a strip clips its cards to itself (a peeking card shows only its edge), a fan does not.
    const clip = strip ? strip.getBoundingClientRect() : { left: -Infinity, right: Infinity, top: -Infinity, bottom: Infinity };
    const drawn = cards
      .map((c) => ({ left: Math.max(c.left, clip.left), right: Math.min(c.right, clip.right), top: Math.max(c.top, clip.top), bottom: Math.min(c.bottom, clip.bottom) }))
      .filter((d) => d.right > d.left && d.bottom > d.top);
    const seen = drawn.filter((d) => d.right > 0 && d.left < vw);
    const past = seen.map((d) => Math.max(0, -d.left, d.right - vw, -d.top, d.bottom - vh));
    let centred = null;
    if (strip) {
      const s = strip.getBoundingClientRect();
      const mid = s.left + s.width / 2;
      const inPlace = cards.map((c) => ({ ...c, seenW: Math.min(c.right, s.right) - Math.max(c.left, s.left) })).sort((a, b) => b.seenW - a.seenW)[0];
      centred = inPlace ? { label: inPlace.label, offset: Math.round(((inPlace.left + inPlace.right) / 2 - mid) * 10) / 10, width: inPlace.right - inPlace.left, inside: inPlace.left >= 0 && inPlace.right <= vw, edges: [inPlace.left, vw - inPlace.right] } : null;
    }
    const bar = overlay.querySelector(".uc-overlay-bar")?.getBoundingClientRect();
    const tools = [...overlay.querySelectorAll(".uc-overlay-bar button, .uc-overlay-bar [role=radio]")].filter(shown).map((b) => Math.round(b.getBoundingClientRect().right));
    const s = strip?.getBoundingClientRect();
    return {
      strip: Boolean(strip),
      stripBox: s ? { left: Math.round(s.left), right: Math.round(s.right), overflow: Math.max(0, Math.round(-s.left), Math.round(s.right - vw)) } : null,
      cards: cards.length,
      seen: seen.length,
      outside: past.filter((p) => p > 0.5).length,
      worst: Math.max(0, ...past),
      bar: bar ? { right: Math.round(Math.max(bar.right, ...tools)), overflow: Math.max(0, Math.max(bar.right, ...tools) - vw) } : null,
      place: overlay.querySelector(".uc-overlay-count")?.textContent ?? null,
      counts: overlay.querySelector(".uc-overlay-tally")?.textContent ?? null,
      centred,
      pageOverflow: document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth,
      focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim().slice(0, 40) ?? null,
    };
  };
  const controlAt = (x, y) => document.elementFromPoint(x, y)?.closest(CONTROL) ?? null;
  const name = (el) => (el.getAttribute("aria-label") || el.textContent || el.className || el.tagName).replace(/\s+/g, " ").trim().slice(0, 40);
  const layerOf = (el) => {
    const box = el.getBoundingClientRect();
    const s = getComputedStyle(el, "::before");
    const cs = getComputedStyle(el);
    if (s.content === "none" || s.position !== "absolute" || cs.position === "static") return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    const left = box.left + parseFloat(cs.borderLeftWidth) + parseFloat(s.left);
    const top = box.top + parseFloat(cs.borderTopWidth) + parseFloat(s.top);
    return { left, top, right: left + parseFloat(s.width), bottom: top + parseFloat(s.height) };
  };
  /**
   * A control's press: how far from its centre a press is still its own (across and down), and any point another takes.
   * A press that lands on a control holding this one (a flashcard turned by its own press, round its marks) is that
   * control's, not this one's.
   */
  const probe = (el) => {
    const box = el.getBoundingClientRect();
    const layer = layerOf(el);
    const own = (at) => at !== null && el.contains(at);
    const area = { left: Math.min(box.left, layer.left), top: Math.min(box.top, layer.top), right: Math.max(box.right, layer.right), bottom: Math.max(box.bottom, layer.bottom) };
    const inside = (r, x, y) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    let taken = 0;
    for (let x = area.left + 1; x < area.right; x += 2) {
      for (let y = area.top + 1; y < area.bottom; y += 2) {
        if (!inside(box, x, y) && !inside(layer, x, y)) continue;
        const at = controlAt(x, y);
        if (at !== null && !own(at)) taken += 1;
      }
    }
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const reach = (dx, dy) => {
      let d = 0;
      while (d < 60 && own(controlAt(cx + dx * (d + 1), cy + dy * (d + 1)))) d += 1;
      return d;
    };
    return { name: name(el), drawn: { w: Math.round(box.width), h: Math.round(box.height) }, press: { w: reach(-1, 0) + reach(1, 0) + 1, h: reach(0, -1) + reach(0, 1) + 1 }, taken };
  };
  const probeOverlay = () =>
    [...(document.querySelector(".ui-card.uc-overlay")?.querySelectorAll(CONTROL) ?? [])]
      .filter((el) => shown(el) && !el.closest("[inert], [aria-hidden='true']") && el.getBoundingClientRect().width > 0)
      .filter((el) => {
        // Only what is on the screen: a card of the strip off to the side is not pressed where it lies.
        const r = el.getBoundingClientRect();
        return r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight && !el.matches(".uc-rcard");
      })
      .map((el) => ({ ...probe(el), whole: el.matches("a[href]") && el.getBoundingClientRect().width > 200 && el.getBoundingClientRect().height > 200 }));
  window.__pd = { reading, probeOverlay };
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, runs: {} };

const section = (page, id) => page.locator(`[data-section="${id}"]`);
const read = (page) => page.evaluate(() => window.__pd.reading());
const closed = (page) => page.waitForSelector(".ui-card.uc-overlay", { state: "detached", timeout: 5000 }).catch(() => undefined);

async function openDeck(page, id) {
  const deck = section(page, id).locator(".uc-deck");
  await deck.scrollIntoViewIfNeeded();
  await sleep(200);
  await deck.click();
  await page.waitForSelector(".ui-card.uc-overlay", { timeout: 5000 });
  await sleep(1100);
}
async function closeDeck(page) {
  for (let i = 0; i < 3 && (await page.locator(".ui-card.uc-overlay").count()) > 0; i += 1) {
    await page.keyboard.press("Escape");
    await sleep(700);
  }
  await closed(page);
  await sleep(300);
}

/**
 * A swipe with a finger: raw touch events (down, `steps` moves 16 ms apart, up) through Chrome's input pipeline, so the
 * compositor scrolls the strip and its snap takes over from the fling, as on a phone. (Chrome's synthesized touch
 * scroll gesture scrolls nothing in this headless setup, not even the page; a mouse-wheel one does.) On the card in
 * place, a third of the way down: its words, not the blank space round it.
 */
async function swipe(page, cdp, dx, steps = 8) {
  const strip = await page.locator(".uc-strip").boundingBox();
  const x = Math.round(strip.x + strip.width / 2 - dx / 2);
  const y = Math.round(strip.y + Math.min(160, strip.height / 3));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let i = 1; i <= steps; i += 1) {
    await sleep(16);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: Math.round(x + (dx * i) / steps), y }] });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(1000);
}

/** Turns the card in place over, marks it, and waits for the next card or the end. */
async function mark(page, knew) {
  const card = page.locator('.uc-rcard[data-turn="front"]:not([aria-hidden="true"])').first();
  await card.click({ position: { x: 30, y: 30 } });
  await page.waitForSelector('.uc-rcard[data-turn="back"]', { timeout: 5000 });
  await sleep(400);
  await page.locator('.uc-rcard[data-turn="back"]').getByRole("button", { name: knew ? "Knew it" : "Not yet" }).click();
  await sleep(900);
}

try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const phone = width < 700;
      const key = `${width}-${theme}`;
      const dir = path.join(OUT, key);
      mkdirSync(dir, { recursive: true });
      const run = (result.runs[key] = { errors: [], decks: {}, flash: {} });
      const context = await browser.newContext({ viewport: { width, height: HEIGHTS[width] ?? 900 }, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: theme });
      await context.route("**/*", cached);
      await context.addInitScript(HELPERS);
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      page.on("pageerror", (error) => run.errors.push(String(error).slice(0, 300)));
      await page.goto(`${BASE}/dev-cards/gallery-phone-deck.html?theme=${theme}`, { waitUntil: "load", timeout: 60000 });
      await page.waitForSelector("body[data-gallery-ready]", { timeout: 30000 });
      await page.waitForFunction(() => [...document.images].every((img) => img.complete), null, { timeout: 15000 }).catch(() => undefined);
      await sleep(600);
      run.coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      for (const id of ["five", "twelve", "flash"]) {
        await section(page, id).scrollIntoViewIfNeeded();
        await section(page, id).screenshot({ path: path.join(dir, `rest-${id}.png`) });
      }

      for (const id of ["five", "twelve"]) {
        const at = (run.decks[id] = {});
        await openDeck(page, id);
        await page.screenshot({ path: path.join(dir, `open-${id}.png`) });
        at.open = await read(page);
        if (at.open?.strip) {
          if (phone && id === "five") at.hits = await page.evaluate(() => window.__pd.probeOverlay());
          await page.getByRole("button", { name: "Next card" }).click();
          await sleep(900);
          await page.screenshot({ path: path.join(dir, `next-${id}.png`) });
          at.next = await read(page);
          await page.keyboard.press("ArrowRight");
          await sleep(900);
          at.key = await read(page);
          if (phone) {
            await swipe(page, cdp, -Math.round(width * 0.5));
            await page.screenshot({ path: path.join(dir, `swipe-${id}.png`) });
            at.swipe = await read(page);
            await swipe(page, cdp, Math.round(width * 0.5));
            at.swipeBack = await read(page);
            // A hard flick, a third of the screen in two moves 16 ms apart: still one card (the snap stops at each).
            await swipe(page, cdp, -Math.round(width / 3), 2);
            at.fling = await read(page);
          }
          await page.keyboard.press("End");
          await sleep(1600);
          await page.screenshot({ path: path.join(dir, `end-${id}.png`) });
          at.end = await read(page);
          await page.keyboard.press("Home");
          await sleep(1600);
          at.home = await read(page);
        } else {
          // The fan's second card lies under the third at its centre: opened from the keyboard. A card with a title is
          // named by it, not "Card 2 of n", so the second card's open control is found by its place.
          await page.locator(".uc-rcard-open").nth(1).focus();
          await page.keyboard.press("Enter");
          await sleep(900);
          await page.screenshot({ path: path.join(dir, `card-${id}.png`) });
          at.card = await read(page);
        }
        await closeDeck(page);
        at.closed = await page.evaluate(() => ({ overlay: Boolean(document.querySelector(".ui-card.uc-overlay")), focus: document.activeElement?.getAttribute("aria-label") ?? null }));
      }

      // The flashcards: opened on the first card, turned, marked, every card marked, Start over.
      const f = run.flash;
      await openDeck(page, "flash");
      await page.screenshot({ path: path.join(dir, "flash-front.png") });
      f.front = await read(page);
      await page.locator('.uc-rcard[data-turn="front"]:not([aria-hidden="true"])').first().click({ position: { x: 30, y: 30 } });
      await page.waitForSelector('.uc-rcard[data-turn="back"]', { timeout: 5000 });
      await sleep(700);
      await page.screenshot({ path: path.join(dir, "flash-back.png") });
      f.back = await read(page);
      f.marks = await page.evaluate(() =>
        [...document.querySelectorAll('.uc-rcard[data-turn="back"] .uc-rcard-actions button')].map((b) => {
          const r = b.getBoundingClientRect();
          return { name: b.getAttribute("aria-label") ?? b.textContent.trim(), text: b.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height), colour: getComputedStyle(b).color, fill: getComputedStyle(b).backgroundColor };
        }),
      );
      if (phone) f.hits = await page.evaluate(() => window.__pd.probeOverlay());
      await page.locator('.uc-rcard[data-turn="back"]').getByRole("button", { name: "Knew it" }).click();
      await sleep(1000);
      await page.screenshot({ path: path.join(dir, "flash-next.png") });
      f.next = await read(page);
      for (let i = 1; i < 12; i += 1) {
        if ((await page.locator(".ui-card.uc-overlay").count()) === 0) break;
        await mark(page, ![1, 4, 7].includes(i));
      }
      await closed(page);
      await sleep(600);
      await section(page, "flash").screenshot({ path: path.join(dir, "flash-end.png") });
      f.end = await section(page, "flash").evaluate((s) => ({ foot: s.querySelector(".uc-foot-text > span")?.textContent ?? null, buttons: [...s.querySelectorAll(".uc-foot button")].map((b) => b.textContent.trim()), focus: document.activeElement?.textContent?.trim() ?? null }));
      await section(page, "flash").getByRole("button", { name: "Start over" }).click();
      await sleep(700);
      await section(page, "flash").screenshot({ path: path.join(dir, "flash-reset.png") });
      f.reset = await section(page, "flash").evaluate((s) => s.querySelector(".uc-foot-text > span")?.textContent ?? null);
      run.pageOverflow = await page.evaluate(() => document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth);
      await context.close();
    }
  }
} finally {
  await browser.close();
  writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
}
const brief = (r) => (r ? { strip: r.strip, seen: r.seen, outside: r.outside, worst: r.worst, stripOver: r.stripBox?.overflow, bar: r.bar?.overflow, place: r.place, centred: r.centred?.offset, inside: r.centred?.inside } : null);
console.log(
  JSON.stringify(
    Object.fromEntries(
      Object.entries(result.runs).map(([k, v]) => [
        k,
        {
          errors: v.errors.length,
          five: brief(v.decks.five?.open),
          twelve: brief(v.decks.twelve?.open),
          flash: brief(v.flash.front),
          marks: v.flash.marks?.map((m) => `${m.name} ${m.w}x${m.h}`),
          // A card's own page (a link the size of the card, under its other controls) is left out: its press is the card.
          taken: [...(v.decks.five?.hits ?? []), ...(v.flash.hits ?? [])].filter((h) => h.taken && !h.whole).length,
          small: [...(v.decks.five?.hits ?? []), ...(v.flash.hits ?? [])].filter((h) => !h.whole && (h.press.w < 44 || h.press.h < 44)).map((h) => `${h.name} ${h.press.w}x${h.press.h}`),
        },
      ]),
    ),
    null,
    1,
  ),
);
