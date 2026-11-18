/**
 * Shots of the tabs-on-either-side gallery (gallery-panels-side.tsx): a wide desktop window with three tabs open, the
 * tabs on the right and on the left, light and dark. Each shot prints what the layout measures, so the mirror is read
 * as numbers as well as seen: where the divider stands against the middle, whether the sidebar's icon, the tab strip,
 * the chat's controls and the status corner overlap one another, what the first four presses of Tab meet, and what the
 * divider's arrow keys and a drag do to the tabs' share. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-panels-side.shoot.mjs http://127.0.0.1:3478 /path/to/out
 *
 * With `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`, for a run on a remote runner. Meant for a
 * runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3478";
const out = path.resolve(process.argv[3] ?? "shots");
const tag = process.argv[4] ?? "";
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];

const rect = (selector) =>
  `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right) }; })()`;
const overlap = (a, b) => (a && b ? !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y) : null);

for (const theme of ["light", "dark"]) {
  for (const side of ["right", "left"]) {
    const name = `${tag}${theme}-${side}`;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(`${name}: ${String(e).slice(0, 300)}`));
    page.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text().slice(0, 300)}`));
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await page.goto(`${base}/dev-cards/gallery-panels-side.html?theme=${theme}&side=${side}&tabs=3`, { waitUntil: "load", timeout: 60_000 });
        break;
      } catch (error) {
        if (attempt === 29) throw error;
        await sleep(2000);
      }
    }
    await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
    await page.waitForSelector("[data-panels-band]", { timeout: 30_000 });
    await sleep(900);
    const m = async (selector) => page.evaluate(rect(selector));
    const sidebarIcon = await m("[data-sidebar-toggle]");
    const band = await m("[data-panels-band]");
    const firstTab = await page.evaluate(`(() => { const t = document.querySelector("[data-panels-band] [role=tab]"); if (!t) return null; const r = t.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right) }; })()`);
    const controls = await m("[data-thread-top-left]");
    const corner = await m("[data-shell-corner-root]");
    const divider = await m('[aria-label="Resize the chat and the tabs"]');
    const host = await m("[data-panels-host]");
    const toggle = await page.evaluate(`document.querySelector("[data-panels-toggle] svg")?.getAttribute("class") ?? null`);
    console.log(`${name}: divider x=${divider?.x} of 1440 (the tabs' share ${side === "left" ? Math.round(((divider?.x ?? 0) / 1440) * 100) : Math.round(((1440 - (divider?.x ?? 0)) / 1440) * 100)}%), tabs host x=${host?.x} w=${host?.w}`);
    console.log(`${name}: sidebar icon ${JSON.stringify(sidebarIcon)} | first tab ${JSON.stringify(firstTab)} | chat controls ${JSON.stringify(controls)} | corner ${JSON.stringify(corner)} | toggle glyph ${toggle}`);
    console.log(`${name}: overlaps: icon/first tab=${overlap(sidebarIcon, firstTab)} icon/chat controls=${overlap(sidebarIcon, controls)} corner/chat controls=${overlap(corner, controls)} corner/band=${overlap(corner, band)} corner/first tab=${overlap(corner, firstTab)}`);
    const file = path.join(out, `${name}.png`);
    await page.screenshot({ path: file });
    if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);

    if (theme === "light") {
      // The focus order: one whole turn of Tab through the page, from the top, as runs of where each stop is.
      await page.evaluate("document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0)");
      await page.mouse.click(2, 2);
      const where = `(() => { const a = document.activeElement; if (!a || a === document.body) return "body"; if (a.closest("[data-panels-host]")) return "tabs"; if (a.getAttribute("aria-label") === "Resize the chat and the tabs") return "divider"; if (a.closest("[data-chat-transcript-region], [data-thread-composer-area], [data-thread-corner-band], [data-thread-top-left]")) return "chat"; return "shell"; })()`;
      const stops = [];
      let first = null;
      for (let i = 0; i < 60; i += 1) {
        await page.keyboard.press("Tab");
        const id = await page.evaluate(`(() => { const a = document.activeElement; return a ? (a.getAttribute("aria-label") || a.textContent || a.tagName).trim().slice(0, 24) : ""; })()`);
        if (first === null) first = id;
        else if (id === first && stops.length > 3) break;
        stops.push(await page.evaluate(where));
      }
      const runs = [];
      for (const stop of stops) {
        if (runs.length && runs[runs.length - 1][0] === stop) runs[runs.length - 1][1] += 1;
        else runs.push([stop, 1]);
      }
      console.log(`${name}: one turn of Tab meets ${runs.map(([stop, n]) => `${stop} x${n}`).join(", ")}`);
      // The divider's keys and a drag move the tabs' share the way the pointer goes.
      const handle = page.locator('[aria-label="Resize the chat and the tabs"]');
      const before = await m('[aria-label="Resize the chat and the tabs"]');
      await handle.focus();
      await page.keyboard.press("ArrowRight");
      await sleep(200);
      const afterKey = await m('[aria-label="Resize the chat and the tabs"]');
      const box = await handle.boundingBox();
      await page.mouse.move(box.x + 0.5, box.y + 300);
      await page.mouse.down();
      await page.mouse.move(box.x + 140, box.y + 300, { steps: 8 });
      await page.mouse.up();
      await sleep(250);
      const afterDrag = await m('[aria-label="Resize the chat and the tabs"]');
      console.log(`${name}: divider x ${before?.x} -> ${afterKey?.x} after ArrowRight -> ${afterDrag?.x} after dragging 140px to the right`);
    }
    await context.close();
  }
}
await browser.close();
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
