/**
 * The chat stream's scroll bar in a real browser (gallery-thread-layout.tsx, `?thread=long`): on a page (1280 wide)
 * and beside the tabs (`squeezed`, 480 wide), light and dark. Starts its own vite (no HTTPS), so it runs the same on a
 * branch and on main:
 *
 *   cd ui && npx playwright install chromium && node dev-cards/gallery-thread-layout.scroll.mjs .local/thread-scroll
 *
 * Per view it measures the room the bar takes (the stream's `offsetWidth` less its `clientWidth`) and how far the
 * text sits from the stream's edges. Then, as a person with a mouse would: a wheel turn up to show the bar, a press on
 * the bar's thumb and a drag up, a shot mid-drag, and after letting go, whether the stream stayed where it was dragged
 * (the follow latch let go) and the "jump to latest" pill shows; then a press on the pill and whether the stream is back
 * at its end. Native scroll bars are kept (Playwright's headless default hides them) and a proportional face forced (the
 * runner's sans is monospace). Writes a PNG per step and prints one `MEASURE` line of JSON per view; records facts, sets
 * no expectations.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.resolve(process.argv[2] ?? ".local/thread-scroll");
const THEMES = (process.argv[3] ?? "light,dark").split(",");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SANS = '* { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; } .font-mono, .font-mono * { font-family: "DejaVu Sans Mono", "Liberation Mono", monospace !important; }';
const VIEWS = { page: "", beside: "&squeezed=1" };

process.env.VITE_NO_HTTPS = "1";
const server = await createServer({ root: UI, configFile: path.join(UI, "vite.config.ts"), logLevel: "error", server: { port: 0, host: "127.0.0.1", hmr: false } });
await server.listen();
const BASE = `http://127.0.0.1:${server.httpServer.address().port}/dev-cards/gallery-thread-layout.html`;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"], ignoreDefaultArgs: ["--hide-scrollbars"] });
const errors = [];

/** Runs in the page: marks the stream (the scrolling box in the transcript region) and reads its geometry. */
const probe = () => {
  const region = document.querySelector("[data-chat-transcript-region]");
  const el = [...region.querySelectorAll("*")].find((node) => /(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 10);
  if (!el) return null;
  el.setAttribute("data-scroll-probe", "");
  const box = el.getBoundingClientRect();
  const texts = [...el.querySelectorAll("p")].filter((p) => /Part \d+ reads/.test(p.textContent ?? ""));
  const text = texts[texts.length - 1]?.getBoundingClientRect();
  const thumb = region.querySelector("[data-overlay-scrollbar] > div")?.getBoundingClientRect();
  const pills = document.querySelectorAll("[data-thread-navigation-pills] button");
  return {
    offsetWidth: el.offsetWidth,
    clientWidth: el.clientWidth,
    barRoom: el.offsetWidth - el.clientWidth,
    scrollTop: Math.round(el.scrollTop),
    fromBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
    textInset: text ? { left: Math.round(text.left - box.left), right: Math.round(box.right - text.right) } : null,
    overlayThumb: thumb && thumb.height > 0 ? { x: thumb.left + thumb.width / 2, y: thumb.top + thumb.height / 2, width: thumb.width, height: thumb.height } : null,
    jumpShown: pills[1] ? pills[1].getAttribute("aria-hidden") !== "true" : null,
  };
};

for (const theme of THEMES) {
  for (const [view, query] of Object.entries(VIEWS)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", (error) => errors.push(`${view}-${theme}: ${error.message}`));
    await page.goto(`${BASE}?thread=long&theme=${theme}${query}`);
    await page.addStyleTag({ content: SANS });
    await page.getByText("Question 30:", { exact: false }).first().waitFor({ timeout: 60000 });
    await sleep(1500);
    const name = `${view}-${theme}`;
    const measure = { view, theme, rest: await page.evaluate(probe) };
    if (!measure.rest) {
      errors.push(`${name}: no scrolling stream found`);
      await page.close();
      continue;
    }
    const clip = await page.locator("[data-chat-transcript-region]").boundingBox();
    await page.screenshot({ path: `${OUT}/${name}-rest.png`, clip });

    // Show the bar with a wheel turn, then press its thumb and drag up 160 px.
    const { box } = measure.rest;
    await page.mouse.move((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    await page.mouse.wheel(0, -240);
    await sleep(250);
    const shown = await page.evaluate(probe);
    let grab;
    if (shown.overlayThumb) {
      grab = { x: shown.overlayThumb.x, y: shown.overlayThumb.y, bar: "overlay" };
    } else {
      // The native thumb: at the right edge, where its share of the track says (the track less two 15 px arrows).
      const track = shown.clientHeight - 30;
      const thumbH = Math.max(20, (shown.clientHeight / shown.scrollHeight) * track);
      const top = box.top + 15 + (shown.scrollTop / (shown.scrollHeight - shown.clientHeight)) * (track - thumbH);
      grab = { x: box.right - Math.max(1, shown.barRoom) / 2, y: top + thumbH / 2, bar: shown.barRoom > 0 ? "native" : "none" };
    }
    measure.grab = { ...grab, scrollTopBefore: shown.scrollTop };
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    for (let step = 1; step <= 8; step += 1) {
      await page.mouse.move(grab.x, grab.y - step * 20);
      await sleep(30);
      if (step === 4) await page.screenshot({ path: `${OUT}/${name}-drag.png`, clip });
    }
    await page.mouse.up();
    await sleep(800);
    const dragged = await page.evaluate(probe);
    measure.grab.scrollTopAfter = dragged.scrollTop;
    measure.grab.moved = shown.scrollTop - dragged.scrollTop;
    measure.afterDrag = { fromBottom: dragged.fromBottom, jumpShown: dragged.jumpShown };
    await page.screenshot({ path: `${OUT}/${name}-dragged.png`, clip });

    // Back to the end with the pill.
    if (dragged.jumpShown) {
      await page.locator("[data-thread-navigation-pills] button").nth(1).click();
      await sleep(1500);
    }
    const back = await page.evaluate(probe);
    measure.afterJump = { fromBottom: back.fromBottom, atEnd: back.fromBottom <= 2 };
    await page.screenshot({ path: `${OUT}/${name}-end.png`, clip });
    console.log(`MEASURE ${JSON.stringify(measure)}`);
    await page.close();
  }
}

await browser.close();
await server.close();
console.log(errors.length ? `ERRORS ${JSON.stringify(errors)}` : "no page errors");
process.exit(errors.length ? 1 : 0);
