/**
 * Shots of the Antigravity composer gallery (gallery-agy-composer.tsx): the agent's picture and the composer's model
 * and effort trigger on a new chat, the picker open on Gemini 4 Neon, and Gemini 4 Carbon highlighted. Run vite from
 * `ui/` first (`VITE_NO_HTTPS=1 npx vite --port 3476 --strictPort --host 127.0.0.1`), then, from `ui/`:
 *
 *   node dev-cards/gallery-agy-composer.shoot.mjs http://127.0.0.1:3476 ../.local/shots/agy-composer
 *
 * With `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`. It prints the trigger's text and the
 * checked level for each model, and exits 1 when the trigger shows no effort or a model starts on the wrong level.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3476";
const out = path.resolve(process.argv[3] ?? "agy-composer-shots");
mkdirSync(out, { recursive: true });
const errors = [];
const facts = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The runner's sans-serif is a monospace face: a proportional one reads as the app does.
const SANS = 'body, button, input, textarea { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });

async function shoot(target, name) {
  const file = path.join(out, `${name}.png`);
  await target.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
}

const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 300)));
for (let attempt = 0; attempt < 30; attempt += 1) {
  try {
    await page.goto(`${base}/dev-cards/gallery-agy-composer.html`, { waitUntil: "load", timeout: 60_000 });
    break;
  } catch (error) {
    if (attempt === 29) throw error;
    await sleep(2000);
  }
}
await page.addStyleTag({ content: SANS });
const trigger = page.locator("[data-composer-model-trigger]");
await trigger.waitFor({ state: "visible", timeout: 60_000 });
await sleep(800);
facts.trigger = (await trigger.innerText()).replace(/\s+/g, " ").trim();
facts.triggerName = await trigger.getAttribute("aria-label").then((v) => v ?? "");
facts.effortLabel = await page.locator("[data-composer-effort-label]").textContent().catch(() => null);
facts.pictureMark = await page.locator("[data-agy-picture] img").first().evaluate((img) => ({ src: img.getAttribute("src"), loaded: img.complete && img.naturalWidth > 0 }));
console.log(`trigger: "${facts.trigger}" effort label: ${facts.effortLabel}`);
await shoot(page, "agy-1-composer");

await trigger.click();
const dialog = page.getByRole("dialog", { name: "Choose a model" });
await dialog.waitFor();
await sleep(700);
const checked = () => page.locator("[data-effort-shape] [role=radio][aria-checked=true]").getAttribute("aria-label").catch(() => null);
facts.onOpen = await checked();
console.log(`picker open, checked level: ${facts.onOpen}`);
await shoot(page, "agy-2-picker-neon");
const pick = async (value) => {
  await page.locator(`[data-model-row="antigravity/${value}"] [data-picker-item]`).click();
  await sleep(400);
  return await checked();
};
facts.carbon = await pick("gemini-4-carbon");
console.log(`Carbon highlighted, checked level: ${facts.carbon}`);
await shoot(page, "agy-3-picker-carbon");
facts.opusLevels = await (async () => {
  await pick("claude-opus-5-5");
  return await page.locator("[data-effort-shape] [role=radio]").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
})();
facts.opus = await checked();
facts.opusLine = await page.locator('[data-model-row="antigravity/claude-opus-5-5"]').innerText().then((t) => t.includes("Google says ACP clients get Gemini only"));
facts.neonLine = await page.locator('[data-model-row="antigravity/gemini-4-neon"]').innerText().then((t) => t.includes("Google says"));
await shoot(page, "agy-4-picker-opus");
console.log(`Opus 5.5 highlighted, levels: ${facts.opusLevels.join(", ")} checked: ${facts.opus}`);
facts.neonAgain = await pick("gemini-4-neon");
console.log(`Neon highlighted again, checked level: ${facts.neonAgain}`);
await context.close();
await browser.close();

// A level a model starts on is named with "(recommended)" after it.
const level = (name) => (name ?? "").replace(/\s*\(recommended\)$/u, "");
const ok =
  facts.effortLabel === "High" &&
  level(facts.onOpen) === "High" &&
  level(facts.carbon) === "Medium" &&
  level(facts.opus) === "High" &&
  facts.opusLevels.map(level).join() === "Low,Medium,High" &&
  level(facts.neonAgain) === "High" &&
  facts.opusLine &&
  !facts.neonLine &&
  facts.pictureMark.loaded;
writeFileSync(path.join(out, "result.json"), JSON.stringify({ at: new Date().toISOString(), ok, facts, errors }, null, 2));
console.log(`FACTS ${JSON.stringify(facts)}`);
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
process.exit(ok ? 0 : 1);
