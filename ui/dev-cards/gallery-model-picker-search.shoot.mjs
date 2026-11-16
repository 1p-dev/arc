/**
 * Shots of the model picker's provider hover and provider-name search (gallery-model-picker.tsx). Run vite from `ui/`
 * on a free port first, then, from `ui/`:
 *
 *   node dev-cards/gallery-model-picker-search.shoot.mjs http://127.0.0.1:3475 ../.local/shots/picker-hover-search
 *
 * With `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`, for a runner whose files do not come back.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3475";
const out = path.resolve(process.argv[3] ?? "picker-hover-search-shots");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
const page = await context.newPage();
for (let attempt = 0; attempt < 30; attempt += 1) {
  try {
    await page.goto(`${base}/dev-cards/gallery-model-picker.html?theme=light`, { waitUntil: "load", timeout: 60_000 });
    break;
  } catch (error) {
    if (attempt === 29) throw error;
    await sleep(2000);
  }
}
await page.locator("[data-composer-model-trigger]").waitFor({ state: "visible", timeout: 60_000 });
await sleep(500);
const shoot = async (name) => {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
};
const shown = () =>
  page.locator("[data-model-row]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-model-row")));
await page.locator("[data-composer-model-trigger]").click();
await page.getByRole("dialog", { name: "Choose a model" }).waitFor();
await sleep(700);
console.log(`open: ${JSON.stringify(await shown())}`);

// Click a provider, then cross the others on the way to the results: the list stays on the clicked one.
await page.locator('[data-provider="anthropic"]').click();
await page.locator('[data-provider="openai-codex"]').hover();
await page.locator('[data-provider="ollama"]').hover();
await sleep(300);
console.log(`hovering Ollama after clicking Claude: ${JSON.stringify(await shown())}`);
await shoot("1-hover-keeps-the-clicked-provider");
await page.locator('[data-provider="ollama"]').click();
await sleep(300);
console.log(`after a click on Ollama: ${JSON.stringify(await shown())}`);

const search = page.getByRole("textbox", { name: "Search all models" });
for (const [name, query] of [["2-search-openai", "openai"], ["3-search-claude", "claude"], ["4-search-ollama-start", "olla"]]) {
  await search.fill(query);
  await sleep(300);
  console.log(`search "${query}": ${JSON.stringify(await shown())}`);
  await shoot(name);
}
await browser.close();
