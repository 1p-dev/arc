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
  // On a phone every press is a tap: the touch path (pointerdown, touchend, the click that follows) is the one Frank's
  // thumb takes, and a mouse click skips it.
  const press = (locator) => (mobile ? locator.tap() : locator.click());
  const tapAt = (x, y) => (mobile ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
  await press(trigger);
  const dialog = page.getByRole("dialog", { name: "Choose a model" });
  await dialog.waitFor();
  await sleep(700);
  await shoot(page, `${label}-1-open-use-grey`);
  const use = page.locator("[data-model-use]");
  console.log(`${label}: Use disabled on open = ${await use.isDisabled()}`);
  // Five rows in one provider: the list must not show a scrollbar at its default height.
  await press(page.locator('[data-provider="anthropic"]'));
  await sleep(300);
  const list = page.locator('[role="group"][aria-label$=" models"]');
  const sizes = await list.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, rows: el.querySelectorAll("[data-model-row]").length }));
  console.log(`${label}: list ${JSON.stringify(sizes)} scrolls = ${sizes.scrollHeight > sizes.clientHeight + 1}`);
  await shoot(page, `${label}-1b-five-rows`);
  const effortShape = () => page.locator("[data-effort-shape]").getAttribute("data-effort-shape");
  const effortFor = () => page.locator("[data-effort-shape]").innerText().then((t) => t.replace(/\s+/g, " ").slice(0, 60));
  const row = (id) => page.locator(`[data-model-row="anthropic/${id}"] [data-picker-item]`);
  // The effort follows the highlight: Haiku has a thinking switch, Sonnet the bar with Fast.
  console.log(`${label}: effort on open = ${await effortShape()} | ${await effortFor()}`);
  await press(row("claude-haiku-5"));
  await sleep(300);
  console.log(`${label}: effort with Haiku highlighted = ${await effortShape()} | ${await effortFor()}`);
  await shoot(page, `${label}-2a-haiku-highlighted-effort-follows`);
  await press(row("claude-sonnet-5"));
  await sleep(300);
  console.log(`${label}: effort with Sonnet highlighted = ${await effortShape()} | ${await effortFor()}`);
  console.log(`${label}: Use disabled with another model highlighted = ${await use.isDisabled()}`);
  // Set the level here: a tap in the empty end of the note line moves the bar to its last stop, as the highlight's own.
  const area = page.locator("[data-effort-shape]");
  const checked = () => page.locator("[data-effort-shape] [role=radio][aria-checked=true]").getAttribute("aria-label");
  const noteText = () => page.locator("[data-effort-note]").innerText();
  // The line under the bar follows the level: Low first, then (below) Extra.
  await press(area.getByRole("radio", { name: "Low" }));
  await sleep(300);
  console.log(`${label}: note at ${await checked()} = ${await noteText()}`);
  await shoot(page, `${label}-5a-effort-note-low`);
  console.log(`${label}: Sonnet's level before = ${await checked()}`);
  const trackNow = await area.getByRole("radiogroup").boundingBox();
  const noteNow = await area.locator(":scope > p").first().boundingBox();
  await tapAt(trackNow.x + trackNow.width - 3, noteNow.y + noteNow.height / 2);
  await sleep(400);
  console.log(`${label}: Sonnet's level after a tap in the note line = ${await checked()}`);
  console.log(`${label}: note at ${await checked()} = ${await noteText()}`);
  await shoot(page, `${label}-5b-effort-note-extra`);
  await press(page.locator('[role="radio"]', { hasText: "Your routing" }));
  await sleep(300);
  await shoot(page, `${label}-3-routing-choice`);
  await press(row("claude-sonnet-5"));
  await sleep(300);
  console.log(`${label}: Sonnet's level kept on the highlight = ${await checked()}`);
  const triggerBefore = (await trigger.innerText()).replace(/\s+/g, " ");
  await press(use);
  await sleep(700);
  const open = await page.getByRole("dialog", { name: "Choose a model" }).count();
  console.log(`${label}: dialogs open after Use = ${open}; trigger "${triggerBefore}" -> "${(await trigger.innerText()).replace(/\s+/g, " ")}"`);
  await shoot(page, `${label}-4-after-use-closed`);
  await context.close();
}

await session("desktop-light", { width: 1280, height: 860 }, "light", false);
await session("mobile-light", { width: 390, height: 844 }, "light", true);
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify({ at: new Date().toISOString(), errors }, null, 2));
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
