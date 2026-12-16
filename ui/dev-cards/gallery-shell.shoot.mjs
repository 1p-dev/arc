/**
 * Shots of the shell gallery (gallery-shell.tsx, private-repo/1p/plans/ui-shell/ Phase 3, Phase 4 and B14): the real desktop sidebar
 * beside the page column with the search pill and the status corner, at 1280 and 1440 wide, light and dark. The Phase
 * 4 set is two pages in their states, each shot named `<width>-<theme>-<page>-<state>.png`:
 *
 * - the landing (`/`, the greeting under the search pill and the full corner):
 *   - `pinned`: the single column in the flow, the one icon over its title row;
 *   - `hidden`: only the icon left at the top left, the page column the full width;
 *   - `peek`: hidden, with the sidebar shown over the page as a rest on the icon shows it (the pointer is parked
 *     inside the sidebar's box, so the real controller keeps it open);
 *   - `account`: pinned, with the person's account panel open;
 *   - `corner`: pinned, with the corner's chevron menu ("Show in this corner") open;
 * - a chat (`/chat/...`, the real Thread at rest at its newest message, the full corner):
 *   - `hidden`: the chat's controls right of the sidebar icon (B34);
 *   - `pinned`: the baseline, the controls at the column's left inset;
 *   - `peek`: the sidebar over the chat, its controls beneath it.
 *
 * Every page's console errors, warnings and uncaught exceptions are collected while it is shot and listed at the end
 * (the run exits 0 either way; the list is for reading).
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3474 --strictPort --host 127.0.0.1`; from a
 * lane worktree with a config of its own `cacheDir`, as dev-skills/testing-live says, so the main checkout's
 * `node_modules/.vite` is left alone):
 *
 *   node ui/dev-cards/gallery-shell.shoot.mjs http://127.0.0.1:3474 .local/cards-shots/shell/before
 *   node ui/dev-cards/gallery-shell.shoot.mjs compare .local/cards-shots/shell/before .local/cards-shots/shell/after 1440
 *
 * `compare` reads the two folders' shots whose names start with the prefix and reports each pair as identical bytes,
 * identical pixels, or the count of pixels that differ and of those that differ by more than 8 of 255 levels; a layout
 * change moves thousands. Each shot also writes `<name>.drawn.json`: every line of text and every control on screen
 * with its box, which `compare` diffs too, so a tree that only rewraps elements but draws the same things reads as the
 * same. Chrome is the keyring-free launch.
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
  [1280, 800],
  [1440, 900],
];
const THEMES = ["light", "dark"];
/** Each page and the states shot on it. */
const SHOTS = [
  ["landing", ["pinned", "hidden", "peek", "account", "corner"]],
  ["chat", ["hidden", "pinned", "peek"]],
];
/** The states that open a menu, which the shot waits for. */
const MENU_STATES = new Set(["account", "corner"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth || r.width < 0.5) continue;
      list.push(`${text.slice(0, 32)} @ ${round(r.left)},${round(r.top)} ${round(r.width)}x${round(r.height)}`);
    }
  }
  for (const el of document.querySelectorAll("button, a, svg, img")) {
    const r = el.getBoundingClientRect();
    if (r.width < 0.5 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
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
      for (const theme of THEMES) {
        for (const [pageName, states] of SHOTS) {
          for (const state of states) {
            const name = `${width}-${theme}-${pageName}-${state}`;
            const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
            const page = await context.newPage();
            const note = (text) => messages.set(text, [...(messages.get(text) ?? []), name]);
            page.on("console", (message) => {
              if (message.type() === "error" || message.type() === "warning") note(`${message.type()}: ${message.text()}`);
            });
            page.on("pageerror", (error) => note(`uncaught: ${error.message}`));
            await page.goto(`${base}/dev-cards/gallery-shell.html?page=${pageName}&theme=${theme}&state=${state}&controls=0`);
            await page.locator("aside[data-sidebar-navigation-scope] [data-sidebar-chat-list]").first().waitFor({ state: "attached" });
            // The thread shows once it has settled at its newest message (B52); then its reveal runs.
            if (pageName === "chat") await page.locator(".chat-thread-reveal").first().waitFor();
            await page.evaluate(() => document.fonts.ready);
            await sleep(pageName === "chat" ? 1500 : 1200);
            if (MENU_STATES.has(state)) await page.locator('[role="menu"], [role="dialog"]').first().waitFor();
            // Park the pointer where no hover state shows: off the sidebar, or, for the peek, inside its box (the title
            // row, right of the wordmark), where the controller keeps it open.
            if (state === "peek") await page.mouse.move(150, 24);
            else await page.mouse.move(width - 1, height - 1);
            await sleep(300);
            const file = path.join(out, `${name}.png`);
            await page.screenshot({ path: file, caret: "hide", animations: "disabled" });
            writeFileSync(file.replace(/\.png$/, ".drawn.json"), `${JSON.stringify(await page.evaluate(drawn), null, 1)}\n`);
            console.log(file);
            await context.close();
          }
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
  // Pairs whose every pixel is within 8 of 255 levels: the rasteriser's own run-to-run noise (text edges, shadows).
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
  await shoot(process.argv[2] ?? "http://127.0.0.1:3474", path.resolve(process.argv[3] ?? ".local/cards-shots/shell/shots"));
}
