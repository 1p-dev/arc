/**
 * Typing puts tooltips away, in a real browser, in the real composer (gallery-thread-layout.tsx, light and dark): a
 * composer control is hovered until its tooltip shows, focus goes to the message box with the pointer left where it
 * is, and a few keys are typed. Recorded at each step, with a shot: whether a tooltip is drawn. Then the pointer
 * moves on the same control (it must stay away), leaves, and comes back (it must show again). Starts its own vite (no
 * HTTPS), so it runs the same on a branch and on main:
 *
 *   cd ui && npx playwright install chromium && node dev-cards/gallery-thread-layout.tooltips.mjs .local/tooltips
 *
 * Prints one `MEASURE` line of JSON per theme; records facts, sets no expectations.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.resolve(process.argv[2] ?? ".local/tooltips");
const THEMES = (process.argv[3] ?? "light,dark").split(",");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SANS = '* { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';

process.env.VITE_NO_HTTPS = "1";
const server = await createServer({ root: UI, configFile: path.join(UI, "vite.config.ts"), logLevel: "error", server: { port: 0, host: "127.0.0.1", hmr: false } });
await server.listen();
const BASE = `http://127.0.0.1:${server.httpServer.address().port}/dev-cards/gallery-thread-layout.html`;
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];

/** Runs in the page: the tooltip drawn now, if any. */
const drawn = () => {
  const content = document.querySelector("[data-radix-popper-content-wrapper] [data-state]");
  return content ? (content.textContent ?? "").trim().slice(0, 80) : null;
};

for (const theme of THEMES) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  page.on("pageerror", (error) => errors.push(`${theme}: ${error.message}`));
  await page.goto(`${BASE}?thread=steps&theme=${theme}`);
  await page.addStyleTag({ content: SANS });
  await page.locator("[data-thread-composer-area] textarea").first().waitFor({ timeout: 60000 });
  await sleep(800);
  const measure = { theme };

  // The first composer control that shows a tooltip on hover.
  const buttons = page.locator("[data-thread-composer-area] button:visible");
  let control = null;
  for (let i = 0; i < (await buttons.count()); i += 1) {
    const button = buttons.nth(i);
    const box = await button.boundingBox();
    if (!box) continue;
    await page.mouse.move(5, 5);
    await sleep(150);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    await sleep(1100);
    if (await page.evaluate(drawn)) {
      control = { index: i, label: (await button.getAttribute("aria-label")) ?? (await button.textContent())?.trim(), box };
      break;
    }
  }
  if (!control) {
    errors.push(`${theme}: no composer control showed a tooltip`);
    await page.close();
    continue;
  }
  measure.control = control.label;
  const clip = { x: 0, y: Math.max(0, control.box.y - 220), width: 1280, height: 320 };
  measure.hovered = await page.evaluate(drawn);
  await page.screenshot({ path: `${OUT}/tooltips-${theme}-1-hovered.png`, clip });

  // Focus the message box without moving the pointer, and type.
  await page.evaluate(() => document.querySelector("[data-thread-composer-area] textarea")?.focus());
  await page.keyboard.type("hel", { delay: 40 });
  await sleep(150);
  measure.afterTyping = await page.evaluate(drawn);
  await page.screenshot({ path: `${OUT}/tooltips-${theme}-2-typed.png`, clip });

  // The pointer moving on the same control: it stays away.
  const { x, y, width, height } = control.box;
  await page.mouse.move(x + width / 2 + 2, y + height / 2 + 1, { steps: 3 });
  await sleep(1100);
  measure.afterMovingOnIt = await page.evaluate(drawn);

  // Off the control and back: it shows again.
  await page.mouse.move(x + width / 2, y - 120, { steps: 4 });
  await sleep(400);
  await page.mouse.move(x + width / 2, y + height / 2, { steps: 4 });
  await sleep(1100);
  measure.afterComingBack = await page.evaluate(drawn);
  await page.screenshot({ path: `${OUT}/tooltips-${theme}-3-back.png`, clip });

  console.log(`MEASURE ${JSON.stringify(measure)}`);
  await page.close();
}

await browser.close();
await server.close();
console.log(errors.length ? `ERRORS ${JSON.stringify(errors)}` : "no page errors");
process.exit(errors.length ? 1 : 0);
