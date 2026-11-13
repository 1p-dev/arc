/**
 * Shots of the model picker gallery (gallery-model-picker.tsx): the big modal with its sticky Use bar, on a desktop
 * and a phone, light and dark, open with Use grey, with another model highlighted, and after a Use. Run vite from
 * `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3475 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-model-picker.shoot.mjs http://127.0.0.1:3475 ../.local/shots/model-picker
 *
 * With `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`, for a run on a remote runner whose
 * files do not come back. Console errors are listed at the end.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3475";
const out = path.resolve(process.argv[3] ?? "model-picker-shots");
mkdirSync(out, { recursive: true });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });

async function shoot(page, name) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
}

async function session(label, size, theme, mobile) {
  const context = await browser.newContext({ viewport: size, hasTouch: mobile, isMobile: mobile, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${label}: ${String(e).slice(0, 300)}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${label}: ${m.text().slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-model-picker.html?theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  const trigger = page.locator("[data-composer-model-trigger]");
  await trigger.waitFor({ state: "visible", timeout: 60_000 });
  await sleep(500);
  await trigger.click();
  await page.getByRole("dialog", { name: "Choose a model" }).waitFor();
  await sleep(700);
  await shoot(page, `${label}-1-open-use-grey`);
  const use = page.locator("[data-model-use]");
  // Five rows in one provider: the list must not show a scrollbar at its default height.
  await page.locator('[data-provider="anthropic"]').click();
  await sleep(300);
  const list = page.locator('[role="group"][aria-label$=" models"]');
  const sizes = await list.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, rows: el.querySelectorAll("[data-model-row]").length }));
  console.log(`${label}: list ${JSON.stringify(sizes)} scrolls = ${sizes.scrollHeight > sizes.clientHeight + 1}`);
  await shoot(page, `${label}-1b-five-rows`);
  // A click in the empty end of the effort area's note line, far right of the track, moves the bar to its last stop.
  const area = page.locator("[data-effort-shape]");
  const trackBox = await area.getByRole("radiogroup").boundingBox();
  const noteBox = await area.locator(":scope > p").first().boundingBox();
  const checked = () => page.locator("[data-effort-shape] [role=radio][aria-checked=true]").getAttribute("aria-label");
  console.log(`${label}: effort before = ${await checked()}`);
  await page.mouse.click(trackBox.x + trackBox.width - 3, noteBox.y + noteBox.height / 2);
  await sleep(400);
  console.log(`${label}: effort after a click in the note line, right end = ${await checked()}`);
  await shoot(page, `${label}-1c-effort-click`);
  console.log(`${label}: Use disabled on open = ${await use.isDisabled()}`);
  await page.locator('[data-model-row="anthropic/claude-sonnet-5"] [data-picker-item]').scrollIntoViewIfNeeded().catch(() => {});
  // The Anthropic provider first, then a row in it.
  await page.locator('[data-provider="anthropic"]').click();
  await sleep(300);
  await page.locator('[data-model-row="anthropic/claude-sonnet-5"] [data-picker-item]').click();
  await sleep(300);
  console.log(`${label}: Use disabled with another model highlighted = ${await use.isDisabled()}`);
  await shoot(page, `${label}-2-highlighted-use-ready`);
  await use.click();
  await sleep(500);
  console.log(`${label}: Use disabled after Use = ${await use.isDisabled()}`);
  await shoot(page, `${label}-3-after-use-grey`);
  await page.locator('[role="radio"]', { hasText: "Your routing" }).click();
  await sleep(300);
  await shoot(page, `${label}-4-routing-choice`);
  await context.close();
}

await session("desktop-light", { width: 1280, height: 860 }, "light", false);
await session("mobile-light", { width: 390, height: 844 }, "light", true);
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify({ at: new Date().toISOString(), errors }, null, 2));
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
