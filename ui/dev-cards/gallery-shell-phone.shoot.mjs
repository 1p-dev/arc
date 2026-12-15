/**
 * Shots of the shell-phone gallery (gallery-shell-phone.tsx) for DECISIONS 97: the real chat thread at 320, 375, 390
 * and 430 wide and at 1280, light and dark, in five states:
 *
 * - `end`: the long thread at rest at its end (the reply footer, the "Start of reply" pill, the composer);
 * - `top`: the long thread scrolled to its top (the first message under the chat controls' corner);
 * - `reply-start`: after pressing "Start of reply" (where the jump lands the reply);
 * - `short`: one exchange that fits;
 * - `keyboard` (phones only): a four-line draft in the composer and the window shrunk by two fifths for the keyboard.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3471 --strictPort --host 127.0.0.1`; from a
 * lane worktree with a config of its own `cacheDir`, as dev-skills/testing-live says, so the main checkout's
 * `node_modules/.vite` is left alone):
 *
 *   node ui/dev-cards/gallery-shell-phone.shoot.mjs http://127.0.0.1:3471 .local/cards-shots/shell-phone/before
 *   node ui/dev-cards/gallery-shell-phone.shoot.mjs compare .local/cards-shots/shell-phone/before .local/cards-shots/shell-phone/after 1280
 *
 * `compare` reads the two folders' shots whose names start with the prefix (1280: the desktop) and reports each pair
 * as identical bytes, identical pixels, or the count of pixels that differ and of those that differ by more than 8 of
 * 255 levels. Two runs of the same tree differ by a few hundred pixels of rasteriser noise in the light theme (the
 * controls' backdrop blur over the page wash, text edges), none of them by more than 8 levels; a layout change moves
 * thousands. Each shot also writes `<name>.drawn.json`: every line of text and every control on screen with its box,
 * which `compare` diffs too, so a tree that only rewraps elements but draws the same things reads as the same.
 * Every page's console errors, warnings and uncaught exceptions are collected while it is shot and listed at the end
 * (the run exits 0 either way; the list is for reading). Chrome is the keyring-free launch.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const ARGS = ["--password-store=basic", "--use-mock-keychain"];
const SIZES = [
  [320, 568],
  [375, 667],
  [390, 844],
  [430, 932],
  [1280, 800],
];
const THEMES = ["light", "dark"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The runtime serves avatars; the gallery has none, so every run draws the same face instead of a broken image. */
const AVATAR = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#c7d2fe"/><text x="16" y="21" font-family="sans-serif" font-size="14" text-anchor="middle" fill="#3730a3">M</text></svg>`;

async function scrollThread(page, to) {
  await page.evaluate((target) => {
    const region = document.querySelector("[data-chat-transcript-region]");
    const scroller = [...region.querySelectorAll("*")].find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    const max = scroller.scrollHeight - scroller.clientHeight;
    scroller.scrollTop = target === "end" ? max : Math.round(max * target);
  }, to);
  await sleep(450);
}

/** Runs in the page: every line of text and every control and icon on screen, with its box to a hundredth of a pixel.
 *  Wrapper elements do not appear, so two trees that draw the same things in the same places give the same list. */
function drawn() {
  const round = (n) => Math.round(n * 100) / 100;
  const list = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (!text) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (r.bottom < 0 || r.top > innerHeight || r.width < 0.5) continue;
      list.push(`${text.slice(0, 32)} @ ${round(r.left)},${round(r.top)} ${round(r.width)}x${round(r.height)}`);
    }
  }
  for (const el of document.querySelectorAll("button, svg, img, textarea")) {
    const r = el.getBoundingClientRect();
    if (r.width < 0.5 || r.bottom < 0 || r.top > innerHeight) continue;
    list.push(`<${el.tagName.toLowerCase()} ${el.getAttribute("aria-label") ?? ""}> @ ${round(r.left)},${round(r.top)} ${round(r.width)}x${round(r.height)}`);
  }
  return list;
}

async function shoot(base, out) {
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, args: ARGS });
  /** Each distinct console message, with the shots it came from. */
  const messages = new Map();
  try {
    for (const [width, height] of SIZES) {
      const phone = width < 768;
      for (const theme of THEMES) {
        const states = phone ? ["end", "top", "reply-start", "short", "keyboard"] : ["end", "top", "reply-start", "short"];
        for (const state of states) {
          const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone });
          const page = await context.newPage();
          const note = (text) => messages.set(text, [...(messages.get(text) ?? []), `${width}-${theme}-${state}`]);
          page.on("console", (message) => {
            if (message.type() === "error" || message.type() === "warning") note(`${message.type()}: ${message.text()}`);
          });
          page.on("pageerror", (error) => note(`uncaught: ${error.message}`));
          await page.route("**/__avatars__/**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: AVATAR }));
          const query = `theme=${theme}${state === "short" ? "&thread=short" : ""}`;
          await page.goto(`${base}/dev-cards/gallery-shell-phone.html?${query}`);
          await page.locator("[data-progress-slot]").first().waitFor();
          await sleep(1500);
          if (state === "top") await scrollThread(page, 0);
          if (state === "reply-start") {
            const pill = page.getByRole("button", { name: "Start of reply" });
            if (await pill.isVisible()) {
              await pill.click();
              await sleep(600);
            }
          }
          if (state === "keyboard") {
            await page.setViewportSize({ width, height: Math.round(height * 0.6) });
            await page.locator(".composer-root textarea").first().fill(["Four lines of a draft", "about the Wednesday taster", "and what to bring", "on the day"].join("\n"));
            await sleep(450);
            await scrollThread(page, "end");
          }
          // Park the pointer off the page so no hover state differs between runs.
          await page.mouse.move(width - 1, 1);
          const file = path.join(out, `${width}-${theme}-${state}.png`);
          await page.screenshot({ path: file, caret: "hide", animations: "disabled" });
          writeFileSync(file.replace(/\.png$/, ".drawn.json"), `${JSON.stringify(await page.evaluate(drawn), null, 1)}\n`);
          console.log(file);
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(messages.size === 0 ? "console: nothing" : `console: ${messages.size} distinct messages`);
  for (const [text, shots] of messages) {
    console.log(`  ${text.slice(0, 400)}\n    in ${shots.length} shot(s), first ${shots[0]}`);
  }
}

async function compare(a, b, prefix) {
  const names = readdirSync(a).filter((n) => n.endsWith(".png") && n.startsWith(prefix)).sort();
  const browser = await chromium.launch({ executablePath: existsSync(CHROME) ? CHROME : undefined, args: ARGS });
  const page = await browser.newPage();
  let identical = 0;
  // Pairs whose every pixel is within 8 of 255 levels: the rasteriser's own run-to-run noise (backdrop blur, text).
  let unseen = 0;
  try {
    for (const name of names) {
      const left = readFileSync(path.join(a, name));
      const rightPath = path.join(b, name);
      if (!existsSync(rightPath)) {
        console.log(`${name}: missing in ${b}`);
        continue;
      }
      const right = readFileSync(rightPath);
      if (left.equals(right)) {
        identical += 1;
        unseen += 1;
        console.log(`${name}: identical bytes`);
        continue;
      }
      const diff = await page.evaluate(
        async ([l, r]) => {
          const load = async (src) => {
            const img = new Image();
            img.src = src;
            await img.decode();
            const canvas = document.createElement("canvas");
            canvas.width = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0);
            return ctx.getImageData(0, 0, img.width, img.height);
          };
          const [x, y] = await Promise.all([load(l), load(r)]);
          if (x.width !== y.width || x.height !== y.height) return { sizes: `${x.width}x${x.height} vs ${y.width}x${y.height}` };
          let pixels = 0;
          let visible = 0;
          let top = Infinity;
          let bottom = -1;
          let left = Infinity;
          let right = -1;
          for (let i = 0; i < x.data.length; i += 4) {
            const delta = Math.max(
              Math.abs(x.data[i] - y.data[i]),
              Math.abs(x.data[i + 1] - y.data[i + 1]),
              Math.abs(x.data[i + 2] - y.data[i + 2]),
              Math.abs(x.data[i + 3] - y.data[i + 3]),
            );
            if (delta > 8) visible += 1;
            if (delta > 0) {
              pixels += 1;
              const row = Math.floor(i / 4 / x.width);
              const col = (i / 4) % x.width;
              top = Math.min(top, row);
              bottom = Math.max(bottom, row);
              left = Math.min(left, col);
              right = Math.max(right, col);
            }
          }
          return { pixels, visible, rows: pixels ? `${top}..${bottom}, columns ${left}..${right}` : null };
        },
        [`data:image/png;base64,${left.toString("base64")}`, `data:image/png;base64,${right.toString("base64")}`],
      );
      if (diff.pixels === 0) identical += 1;
      if (diff.visible === 0) unseen += 1;
      console.log(
        `${name}: ${diff.sizes ?? (diff.pixels === 0 ? "identical pixels" : `${diff.pixels} pixels differ (${diff.visible} by more than 8 of 255), rows ${diff.rows}`)}`,
      );
    }
  } finally {
    await browser.close();
  }
  console.log(`${identical} of ${names.length} identical, ${unseen} of ${names.length} within 8 levels`);
  // The drawn geometry: the same text and controls in the same boxes, whatever the rasteriser's noise.
  let same = 0;
  for (const name of names) {
    const left = path.join(a, name.replace(/\.png$/, ".drawn.json"));
    const right = path.join(b, name.replace(/\.png$/, ".drawn.json"));
    if (!existsSync(left) || !existsSync(right)) continue;
    const x = JSON.parse(readFileSync(left, "utf8"));
    const y = JSON.parse(readFileSync(right, "utf8"));
    const only = (p, q) => p.filter((item) => !q.includes(item));
    const [gone, added] = [only(x, y), only(y, x)];
    if (!gone.length && !added.length) same += 1;
    else console.log(`${name} drawn: ${gone.length} gone, ${added.length} new; first gone: ${gone[0] ?? "-"}; first new: ${added[0] ?? "-"}`);
  }
  console.log(`${same} of ${names.length} draw the same text and controls in the same boxes`);
}

if (process.argv[2] === "compare") {
  await compare(path.resolve(process.argv[3]), path.resolve(process.argv[4]), process.argv[5] ?? "");
} else {
  await shoot(process.argv[2] ?? "http://127.0.0.1:3471", path.resolve(process.argv[3] ?? ".local/cards-shots/shell-phone/shots"));
}
