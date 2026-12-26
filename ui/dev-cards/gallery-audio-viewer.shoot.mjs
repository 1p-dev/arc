/**
 * Shots of the audio viewer (gallery-audio-viewer.tsx) loading, failed and ready, at 1280 and 390, light and dark; then
 * Retry pressed for real, and how long a 78 MB file takes from the page's start to a Play button that works, with the
 * longest time the page could not draw meanwhile. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-audio-viewer.shoot.mjs http://127.0.0.1:3478 /path/to/out
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3478";
const out = path.resolve(process.argv[3] ?? "shots");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const address = (query) => `${base}/dev-cards/gallery-audio-viewer.html?${query}`;
/** Play is the round button; it is enabled once the file can play. */
const PLAY_WORKS = "button.rounded-full.bg-primary:not([disabled])";
const settled = {
  slow: (page) => page.getByText("Loading audio… 42%").waitFor(),
  fail: (page) => page.getByRole("button", { name: "Retry" }).waitFor(),
  ready: (page) => page.waitForSelector(PLAY_WORKS),
};

// Vite bundles its dependencies on the first load and reloads the page: let that happen before the first shot.
const warm = await browser.newPage();
await warm.goto(address("case=ready"), { waitUntil: "load", timeout: 120_000 });
await warm.waitForTimeout(8_000);
await warm.close();

for (const theme of ["light", "dark"]) {
  for (const width of [1280, 390]) {
    for (const scene of ["slow", "fail", "ready"]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        deviceScaleFactor: 2,
      });
      page.on("pageerror", (error) =>
        console.log(`${scene}-${width}-${theme}: page error ${String(error).slice(0, 200)}`),
      );
      await page.goto(address(`case=${scene}&theme=${theme}`), { waitUntil: "load" });
      await settled[scene](page);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(out, `${scene}-${width}-${theme}.png`) });
      if (scene === "fail" && width === 1280 && theme === "light") {
        await page.getByRole("button", { name: "Retry" }).click();
        await page.waitForSelector(PLAY_WORKS);
        console.log("retry: the file loads and Play works");
      }
      await page.close();
    }
  }
}

const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.addInitScript(() => {
  window.__longest = 0;
  new PerformanceObserver((list) => {
    // The page makes the file itself, in one long task before the viewer is drawn: only what comes after counts.
    for (const task of list.getEntries()) {
      if (
        document.querySelector("#root")?.childElementCount &&
        task.startTime > (window.__drawnAt ??= task.startTime + task.duration)
      ) {
        window.__longest = Math.max(window.__longest, task.duration);
      }
    }
  }).observe({ type: "longtask", buffered: true });
});
await page.goto(address("case=ready&seconds=296"), { waitUntil: "load", timeout: 120_000 });
await page.waitForSelector(PLAY_WORKS, { timeout: 120_000 });
const large = await page.evaluate(() => ({
  readyMs: Math.round(performance.now()),
  longestBlockMs: Math.round(window.__longest),
}));
console.log(
  `78 MB: Play works ${large.readyMs} ms after the page started (making the file included), longest block after that ${large.longestBlockMs} ms`,
);
await browser.close();
