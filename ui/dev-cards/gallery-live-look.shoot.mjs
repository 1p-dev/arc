/**
 * Shots and measurements of the live-look gallery (gallery-live-look.tsx) at 1280 and 390 wide, in one theme a run.
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3461 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-live-look.shoot.mjs http://127.0.0.1:3461 .local/cards-shots/live-look/after --theme dark
 *
 * At 390 the page is a phone (a touch screen, so `(pointer: coarse)` holds); at 1280 a desktop with a mouse. Per width it
 * writes `<section>-<width>-<theme>.png` for every section and these readings to result-<theme>.json:
 * - `steps`: each step's words against the card's right edge (after a badge, a Text or a day's column, and the width of
 *   what leads), and the menu's prices (fault 4).
 * - `headings`: the headings' words (fault 10).
 * - `bubbles`: each answer bubble's glyph, its fill and its verdict (fault 5).
 * - `picture`: the opener focused by the keyboard, then the viewer opened with Enter and closed with Escape: where focus
 *   is, whether the ring layer is drawn, and whether the box looks any different from the box unfocused (fault 7); the
 *   viewer's caption lines.
 * - `ticks`: each unticked box's, radio's and upcoming step's edge colour and its contrast with what is under it (fault 8).
 * - `targets`: every control in the targets and ticks sections, its drawn size and the press it takes, measured along
 *   the lines through its centre with elementFromPoint, and any point of its drawn box that presses something else
 *   (fault 9); the scrollers' vertical overflow; then the fan opened: its bar's controls the same way, the colour of
 *   the focus ring on a bar control against the scrim, and (`fan.mark`) a card opened and turned by the keyboard, Tab to
 *   its Not yet, and that ring against the card's own surface.
 * - `tile`, `side`, `route`: the stat tiles' heights and any empty row, the side column's children against the card's
 *   right edge, the stops' words and whether they are cut.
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
const base = positional[0] ?? "http://127.0.0.1:3461";
const out = path.resolve(positional[1] ?? ".");
const widths = arg("--widths", "1280,390").split(",").map(Number);
const only = arg("--only", "steps,headings,bubbles,picture,ticks,targets,tile,side,route,deck").split(",");
const theme = arg("--theme", "light");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });

/** Two pictures drawn once in a page: a light one and a dark one, so a ring is read on both. */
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
    return { "barrier-light.png": draw("#dbeafe", "#f8fafc"), "barrier-dark.png": draw("#0f172a", "#334155") };
  });
  await page.close();
  return Object.fromEntries(Object.entries(pictures).map(([name, b64]) => [name, Buffer.from(b64, "base64")]));
}
const PICTURES = await drawPictures();

/** Escape until no fan or viewer is open: a fan with a focused card drops the card on the first Escape. */
async function closeOverlays(page) {
  for (let i = 0; i < 4; i += 1) {
    if ((await page.locator(".ui-card:is(.uc-overlay, .uc-lightbox)").count()) === 0) return;
    await page.keyboard.press("Escape");
    await sleep(900);
  }
}

async function open(page, sections) {
  await page.goto(`${base}/dev-cards/gallery-live-look.html?only=${sections}&theme=${theme}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 30000 });
  await page.waitForFunction(() => [...document.images].every((img) => img.complete), null, { timeout: 8000 }).catch(() => undefined);
  await sleep(500);
}

/** In-page helpers, installed once per page: colours, contrast, the background under an element, a control's press. */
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
  /** The opaque colour under an element: its ancestors' backgrounds, composited, down to the page. */
  const under = (el) => {
    const layers = [];
    for (let at = el.parentElement; at; at = at.parentElement) {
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
  /** What a press at a point lands on, as the control it belongs to. */
  const CONTROL = 'button, a[href], [role="radio"], [role="checkbox"], [role="tab"], [role="button"], input, textarea, select, label';
  const controlAt = (x, y) => document.elementFromPoint(x, y)?.closest(CONTROL) ?? null;
  /** A control and the ones that press the same thing: a tick box and its label. */
  const group = (el) => {
    const row = el.closest(".uc-check");
    return row ? [...row.querySelectorAll(CONTROL)] : [el];
  };
  const name = (el) => (el.getAttribute("aria-label") || el.textContent || el.className || el.tagName).replace(/\s+/g, " ").trim().slice(0, 40);
  /** The press a control takes along the lines through its centre, and the points of its drawn box that press another. */
  const press = (el) => {
    const box = el.getBoundingClientRect();
    const mine = group(el);
    const hits = (x, y) => {
      const at = controlAt(x, y);
      return at !== null && mine.includes(at);
    };
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const reach = (dx, dy) => {
      let d = 0;
      while (d < 60 && hits(cx + dx * (d + 1), cy + dy * (d + 1))) d += 1;
      return d;
    };
    const w = reach(-1, 0) + reach(1, 0) + 1;
    const h = reach(0, -1) + reach(0, 1) + 1;
    let stolen = 0;
    let points = 0;
    for (let i = 1; i < 6; i += 1) {
      for (let j = 1; j < 6; j += 1) {
        const x = box.left + (box.width * i) / 6;
        const y = box.top + (box.height * j) / 6;
        const at = controlAt(x, y);
        points += 1;
        if (at && !mine.includes(at)) stolen += 1;
      }
    }
    return { name: name(el), tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 40), drawn: { w: Math.round(box.width), h: Math.round(box.height) }, press: { w, h }, stolen: `${stolen}/${points}` };
  };
  window.__ll = { parse, over, contrast, under, hex, press, CONTROL };
};

const result = { base, theme, at: new Date().toISOString() };
for (const width of widths) {
  const phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: theme });
  await context.route("https://images.example.com/live-look/**", (route) => {
    const body = PICTURES[path.basename(new URL(route.request().url()).pathname)];
    return body ? route.fulfill({ status: 200, contentType: "image/png", body }) : route.fulfill({ status: 404, body: "" });
  });
  await context.addInitScript(HELPERS);
  let page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const at = (result[width] = { errors });

  // Readings first: an element screenshot taller than the viewport resets the page's emulated metrics, and with them the
  // coarse pointer, so the sections are shot after (from a fresh load).
  await open(page, only.join(","));
  at.coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);

  if (only.includes("steps")) {
    at.steps = await page.evaluate(() => {
      const section = document.querySelector('[data-section="steps"]');
      const [method, menu, other] = section.querySelectorAll('[data-ui-cards="mount"]');
      const rows = (mount) =>
        [...(mount?.querySelectorAll('.uc-card[data-tier="row"]') ?? [])].map((card) => {
          const text = card.querySelector(".uc-row > .uc-text:last-child");
          const lead = card.querySelector(".uc-row > :first-child");
          const c = card.getBoundingClientRect();
          const t = text.getBoundingClientRect();
          return { lead: `${lead.className.split(" ")[0]} ${lead.textContent.slice(0, 8)}`, leadW: Math.round(lead.getBoundingClientRect().width), words: text.textContent.slice(0, 28), pastCard: Math.round(t.right - c.right), lines: Math.round(t.height / parseFloat(getComputedStyle(text).lineHeight)), whiteSpace: getComputedStyle(text).whiteSpace };
        });
      const steps = [...rows(method), ...rows(other)];
      const prices = [...menu.querySelectorAll('.uc-card[data-tier="row"] > .uc-row > .uc-text:last-child')].map((text) => ({ price: text.textContent, whiteSpace: getComputedStyle(text).whiteSpace, h: Math.round(text.getBoundingClientRect().height) }));
      return { steps, prices, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
  }

  if (only.includes("headings")) {
    at.headings = await page.evaluate(() => [...document.querySelectorAll('[data-section="headings"] h4.uc-text')].map((h) => ({ text: h.textContent, lists: h.querySelectorAll("ol, ul, li").length })));
  }

  if (only.includes("bubbles")) {
    await page.waitForFunction(() => document.querySelectorAll('[data-section="bubbles"] [data-ui-cards="response"]').length === 2, null, { timeout: 10000 }).catch(() => undefined);
    await sleep(300);
    at.bubbles = await page.evaluate(() =>
      [...document.querySelectorAll('[data-section="bubbles"] [data-ui-cards="response"]')].map((bubble) => {
        const tick = bubble.querySelector(".uc-response-tick");
        return {
          text: bubble.textContent,
          verdict: bubble.getAttribute("data-verdict"),
          glyph: tick.querySelector("svg")?.getAttribute("class")?.match(/lucide-[a-z-]+/g)?.filter((c) => c !== "lucide-icon").join(" ") ?? null,
          fill: getComputedStyle(tick).backgroundColor,
        };
      }),
    );
  }

  if (only.includes("tile")) {
    at.tile = await page.evaluate(() =>
      [...document.querySelectorAll('[data-section="tile"] .uc-card[data-tier="tile"]')].map((tile) => ({
        words: tile.textContent,
        h: Math.round(tile.getBoundingClientRect().height),
        emptyRows: [...tile.querySelectorAll(".uc-row")].filter((row) => row.children.length === 0).map((row) => Math.round(row.getBoundingClientRect().height)),
      })),
    );
  }

  if (only.includes("side")) {
    at.side = await page.evaluate(() =>
      [...document.querySelectorAll('[data-section="side"] .uc-card[data-tier="row"]')].map((card) => {
        const c = card.getBoundingClientRect();
        const side = card.querySelector(".uc-row > .uc-column:last-child");
        return {
          sideAlign: side.getAttribute("data-align"),
          children: [...side.children].map((child) => ({ name: child.textContent, gapToCardRight: Math.round(c.right - child.getBoundingClientRect().right), alignSelf: getComputedStyle(child).alignSelf })),
        };
      }),
    );
  }

  if (only.includes("route")) {
    at.route = await page.evaluate(() =>
      [...document.querySelectorAll('[data-section="route"] .uc-route-track + .uc-route-note')].map((note) => ({
        text: note.textContent,
        cut: note.scrollWidth > note.clientWidth + 1,
        lines: Math.round(note.getBoundingClientRect().height / parseFloat(getComputedStyle(note).lineHeight)),
      })),
    );
  }

  if (only.includes("ticks")) {
    at.ticks = await page.evaluate(() => {
      const { parse, under, contrast, hex } = window.__ll;
      const edge = (el) => {
        const shadow = getComputedStyle(el).boxShadow;
        const colour = parse(shadow);
        const back = under(el);
        const own = parse(getComputedStyle(el).backgroundColor);
        const fill = own && own.a > 0 ? window.__ll.over(own, back) : back;
        const drawn = colour ? window.__ll.over(colour, fill) : null;
        return { edge: hex(colour), drawn: hex(drawn), againstCard: drawn ? contrast(drawn, back) : null, againstFill: drawn ? contrast(drawn, fill) : null };
      };
      const section = document.querySelector('[data-section="ticks"]');
      return {
        boxes: [...section.querySelectorAll('.uc-checkbox[data-state="unchecked"]')].map((el) => ({ label: el.closest(".uc-check")?.textContent, ...edge(el) })),
        radios: [...section.querySelectorAll('.uc-radio[data-state="unchecked"]')].map((el) => ({ label: el.closest(".uc-check")?.textContent, ...edge(el) })),
        steps: [...section.querySelectorAll(".uc-step[data-state='todo'] .uc-step-node, .uc-steplist-item[data-state='todo'] .uc-steplist-mark")].map((el) => ({ step: el.textContent, ...edge(el) })),
      };
    });
  }

  if (only.includes("targets")) {
    const measure = (scope) =>
      page.evaluate((scope) => {
        const { press, CONTROL } = window.__ll;
        const els = [...document.querySelectorAll(scope.map((s) => `[data-section="${s}"] :is(${CONTROL})`).join(","))].filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden" && !el.closest("[aria-hidden='true']");
        });
        return els.map((el) => {
          el.scrollIntoView({ block: "center", inline: "nearest" });
          return { ...press(el), coarse: matchMedia("(pointer: coarse)").matches };
        });
      }, scope);
    at.targets = await measure(["targets", "ticks"]);
    at.scrollers = await page.evaluate(() =>
      [...document.querySelectorAll(".uc-table, .uc-list[data-direction='horizontal'], .uc-track-row")].map((el) => ({ cls: String(el.className).slice(0, 30), overflowY: el.scrollHeight - el.clientHeight })),
    );
    // The fan: the deck opened, its bar's controls measured, and the ring of a bar control focused by the keyboard.
    const deck = page.locator('[data-section="targets"] .uc-deck').first();
    if ((await deck.count()) > 0) {
      await deck.scrollIntoViewIfNeeded();
      await deck.click();
      await sleep(1600);
      at.fan = { controls: await page.evaluate(() => [...document.querySelectorAll(".uc-overlay-bar :is(button, [role='radio'])")].map(window.__ll.press)) };
      // Focus walks from the top card; the bar's controls come after the fan's cards in the trap, so Shift+Tab reaches them.
      for (let i = 0; i < 6; i += 1) {
        const inBar = await page.evaluate(() => Boolean(document.activeElement?.closest(".uc-overlay-bar")));
        if (inBar) break;
        await page.keyboard.press("Shift+Tab");
        await sleep(120);
      }
      at.fan.ring = await page.evaluate(() => {
        const { parse, contrast, hex, over } = window.__ll;
        const el = document.activeElement;
        const ringEl = el?.closest(".uc-track") && !getComputedStyle(el).outlineStyle.startsWith("solid") ? el.closest(".uc-track") : el;
        const style = getComputedStyle(ringEl);
        const ring = parse(style.outlineColor);
        const scrim = parse(getComputedStyle(document.querySelector(".uc-overlay-scrim")).backgroundColor);
        const page = parse(getComputedStyle(document.body).backgroundColor);
        const behind = over(scrim, page);
        const drawn = ring ? over(ring, behind) : null;
        return { focused: (el?.getAttribute("aria-label") || el?.textContent || "").trim().slice(0, 30), outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`, onScrim: hex(behind), contrast: drawn ? contrast(drawn, behind) : null };
      });
      await page.screenshot({ path: path.join(out, `fan-${width}-${theme}.png`) });
      await page.locator(".uc-overlay-bar").screenshot({ path: path.join(out, `fan-bar-${width}-${theme}.png`) });
      // The deck's next card, opened as the fan lands, turned by the keyboard (Enter, once more if it was not yet open), then
      // Tab to its first mark: the ring on the card's own surface.
      await page.evaluate(() => [...document.querySelectorAll(".uc-overlay .uc-fan-card:not([inert])")].at(-1)?.focus());
      for (let i = 0; i < 2; i += 1) {
        if (await page.evaluate(() => document.querySelectorAll(".uc-overlay .uc-rcard-actions button").length > 0)) break;
        await page.keyboard.press("Enter");
        await sleep(1400);
      }
      for (let i = 0; i < 6; i += 1) {
        if (await page.evaluate(() => Boolean(document.activeElement?.closest(".uc-rcard-actions")))) break;
        await page.keyboard.press("Tab");
        await sleep(120);
      }
      at.fan.mark = await page.evaluate(() => {
        const { parse, contrast, hex, over, under } = window.__ll;
        const el = document.activeElement;
        const style = getComputedStyle(el);
        const ring = parse(style.outlineColor);
        const face = under(el);
        return { focused: (el?.textContent || "").trim().slice(0, 20), focusVisible: el.matches(":focus-visible"), onCard: Boolean(el.closest(".uc-rcard")), outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`, onFace: hex(face), contrast: ring ? contrast(over(ring, face), face) : null };
      });
      const card = await page.evaluate(() => {
        const box = document.querySelector(".uc-overlay .uc-rcard[data-turn]")?.getBoundingClientRect();
        return box ? { x: Math.max(0, box.left - 10), y: Math.max(0, box.top - 10), right: Math.min(innerWidth, box.right + 10), bottom: Math.min(innerHeight, box.bottom + 10) } : null;
      });
      if (card) await page.screenshot({ path: path.join(out, `fan-mark-${width}-${theme}.png`), clip: { x: card.x, y: card.y, width: card.right - card.x, height: card.bottom - card.y } });
      await closeOverlays(page);
    }
  }

  if (only.includes("deck")) {
    const deck = page.locator('[data-section="deck"] .uc-deck').first();
    await deck.scrollIntoViewIfNeeded();
    const atRest = await page.evaluate(() => {
      const box = document.querySelector('[data-section="deck"] .uc-deck .uc-img-box')?.getBoundingClientRect();
      return box ? { w: Math.round(box.width), h: Math.round(box.height) } : null;
    });
    await deck.click();
    await sleep(1600);
    at.deck = {
      atRest,
      opened: await page.evaluate(() => {
        // The opened card: `[data-open]` since lane cards-a11y moved `aria-pressed` to the card's open button; the old
        // attribute is kept so a build from before that still reads.
        const card = document.querySelector(".uc-overlay .uc-rcard:is([data-open], [aria-pressed='true'], [data-turn])") ?? document.querySelector(".uc-overlay .uc-rcard-turn");
        const box = card?.querySelector(".uc-img-box")?.getBoundingClientRect();
        const face = card?.getBoundingClientRect();
        return box ? { picture: { w: Math.round(box.width), h: Math.round(box.height) }, card: { w: Math.round(face.width), h: Math.round(face.height) } } : null;
      }),
    };
    await page.screenshot({ path: path.join(out, `deck-open-${width}-${theme}.png`) });
    await closeOverlays(page);
  }

  // The sections shot on a page of their own, then the picture's keyboard path on a fresh one (coarse again).
  // A viewport taller than any section, so no shot needs the capture beyond the viewport that drops the coarse pointer.
  const shots = await context.newPage();
  await shots.setViewportSize({ width, height: 3600 });
  await open(shots, only.join(","));
  at.shotsCoarse = await shots.evaluate(() => matchMedia("(pointer: coarse)").matches);
  for (const section of only) await shots.locator(`[data-section="${section}"]`).screenshot({ path: path.join(out, `${section}-${width}-${theme}.png`) });
  at.shotsCoarseAfter = await shots.evaluate(() => matchMedia("(pointer: coarse)").matches);
  await shots.close();

  if (only.includes("picture")) {
    await page.close();
    page = await context.newPage();
    await open(page, "picture");
    const opener = page.locator('[data-section="picture"] .uc-img-open').first();
    const boxOf = page.locator('[data-section="picture"] .uc-img-box').first();
    await boxOf.screenshot({ path: path.join(out, `picture-${width}-${theme}-rest.png`) });
    const rest = await boxOf.screenshot();
    // The keyboard reaches the opener: Tab from the top of the page.
    await page.mouse.click(2, 2);
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press("Tab");
      if (await opener.evaluate((el) => el === document.activeElement)) break;
    }
    const read = () =>
      opener.evaluate((el) => ({
        focused: el === document.activeElement,
        focusVisible: el.matches(":focus-visible"),
        outline: getComputedStyle(el).outlineStyle + " " + getComputedStyle(el).outlineWidth,
        ring: getComputedStyle(el, "::after").boxShadow,
      }));
    at.picture = { focused: await read() };
    await boxOf.screenshot({ path: path.join(out, `picture-${width}-${theme}-focus.png`) });
    at.picture.focused.looksFocused = !(await boxOf.screenshot()).equals(rest);
    await page.keyboard.press("Enter");
    await sleep(1200);
    at.picture.caption = await page.evaluate(() => {
      const caption = document.querySelector(".uc-lightbox-caption");
      if (!caption) return null;
      return { text: caption.textContent, lines: Math.round(caption.getBoundingClientRect().height / parseFloat(getComputedStyle(caption).lineHeight)), cut: caption.scrollHeight > caption.clientHeight + 1 };
    });
    at.picture.viewer = await page.evaluate(() => [...document.querySelectorAll(".uc-lightbox :is(button)")].map(window.__ll.press));
    await page.screenshot({ path: path.join(out, `viewer-${width}-${theme}.png`) });
    await page.keyboard.press("Escape");
    await sleep(1200);
    at.picture.afterClose = await read();
    await boxOf.screenshot({ path: path.join(out, `picture-${width}-${theme}-after-close.png`) });
    at.picture.afterClose.looksFocused = !(await boxOf.screenshot()).equals(rest);
  }

  await context.close();
}
await browser.close();
writeFileSync(path.join(out, `result-${theme}.json`), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 1).slice(0, 12000));
