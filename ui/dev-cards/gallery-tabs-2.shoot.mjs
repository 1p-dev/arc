/**
 * The tab switch's hold, measured in the thread-2 gallery (gallery-thread-2.tsx, sections `tabs-last` and
 * `tabs-middle`) at 1280 and 320 wide: for each switch, the track's place in the column before the click and in
 * every frame after it, the column's height and the spacer under the last message. Serve `ui/` with vite first and
 * put the live check's records beside the page (see gallery-thread-2.shoot.mjs), then:
 *
 *   node ui/dev-cards/gallery-tabs-2.shoot.mjs http://127.0.0.1:3293 .local/cards-shots/tabs-2/after
 *
 * Keyring-free Chrome (DECISIONS 34). Writes result.json, the frames of every switch and a shot after each.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3293";
const out = path.resolve(process.argv[3] ?? ".local/cards-shots/tabs-2/after");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
/** Width, page height, and the column's height: tall enough that a hotel tab's track shows with the column at its bottom. */
const SIZES = [
  ["desktop", 1280, 900, 1100],
  ["phone", 320, 700, 900],
];
/** From a hotel tab with the column at its bottom: to the shortest (the range shrinks), back (it grows), to the tallest. */
const SWITCHES = ["Consiglia", "Iniala", "Explore"];

const result = { base, sizes: {} };
for (const [name, width, height, columnHeight] of SIZES) {
  const r = (result.sizes[name] = {});
  for (const section of ["tabs-last", "tabs-middle"]) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    await page.goto(`${base}/dev-cards/gallery-thread-2.html?only=${section}&delay=0&h=${columnHeight}`, { waitUntil: "networkidle" });
    await page.waitForSelector("body[data-gallery-ready]");
    const column = page.locator(`[data-section="${section}"] [data-follow-viewport]`);
    await column.locator('[role="tab"]').first().waitFor();
    await page.waitForTimeout(1500);
    // Start on a hotel tab with the column at its bottom, where its follow is pinned, as a person reading the last
    // card is. The track must be wholly in view, or the click would scroll the column itself.
    await column.getByRole("tab", { name: "Iniala" }).dispatchEvent("mousedown", { button: 0 });
    await page.waitForTimeout(500);
    const start = await page.evaluate(() => {
      const el = document.querySelector("[data-follow-viewport]");
      el.scrollTop = el.scrollHeight;
      return null;
    });
    await page.waitForTimeout(500);
    const s = (r[section] = { errors, start, switches: [] });
    s.startState = await page.evaluate(() => {
      const el = document.querySelector("[data-follow-viewport]");
      const track = el.querySelector(".uc-tabs > .uc-track").getBoundingClientRect();
      const top = el.getBoundingClientRect().top;
      return { trackTop: Math.round(track.top - top), trackInView: track.top >= top && track.bottom <= top + el.clientHeight, distToBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), follow: window.__frames.at(-1)?.follow };
    });
    for (const tab of SWITCHES) {
      const from = await page.evaluate(() => window.__frames.length);
      const before = await page.evaluate(() => {
        const el = document.querySelector("[data-follow-viewport]");
        const track = el.querySelector(".uc-tabs > .uc-track");
        return { trackTop: Math.round((track.getBoundingClientRect().top - el.getBoundingClientRect().top) * 10) / 10, scrollHeight: el.scrollHeight, scrollTop: Math.round(el.scrollTop) };
      });
      await column.getByRole("tab", { name: tab }).click();
      await page.waitForTimeout(700);
      const frames = await page.evaluate((i) => window.__frames.slice(i), from);
      const tops = frames.map((f) => f.trackTop).filter((v) => v !== null);
      const panel = await page.evaluate(() => Math.round(document.querySelector('[data-follow-viewport] [role="tabpanel"]:not([hidden])').getBoundingClientRect().height));
      s.switches.push({
        tab,
        panel,
        trackBefore: before.trackTop,
        trackAfter: tops[tops.length - 1] ?? null,
        trackMostMoved: tops.length ? Math.max(...tops.map((v) => Math.abs(v - before.trackTop))) : null,
        columnBefore: before.scrollHeight,
        columnAfter: frames[frames.length - 1]?.scrollHeight ?? null,
        spacerAfter: frames[frames.length - 1]?.spacer ?? null,
        frames: frames.length,
      });
      writeFileSync(path.join(out, `${section}-${name}-${tab}-frames.json`), JSON.stringify(frames));
      await column.screenshot({ path: path.join(out, `${section}-${name}-${tab}.png`) });
    }
    await context.close();
  }
}
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2));
for (const [size, v] of Object.entries(result.sizes))
  for (const [section, s] of Object.entries(v))
    for (const w of s.switches)
      console.log(size, section, w.tab, `panel ${w.panel}`, `track ${w.trackBefore} -> ${w.trackAfter} (most ${w.trackMostMoved})`, `column ${w.columnBefore} -> ${w.columnAfter}`, `spacer ${w.spacerAfter}`, `frames ${w.frames}`, s.errors.length ? s.errors[0] : "");
