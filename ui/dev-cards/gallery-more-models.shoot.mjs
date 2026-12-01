/**
 * Shots of the "More models (n)" fold in both model pickers (gallery-model-picker.html?router=1, a sample answer plus a provider with only unknown models): the fold closed and open, a group of only unknown models, a
 * search hitting an unknown model, and an unknown model in use. Run vite from `ui/` first, then
 * `node dev-cards/gallery-more-models.shoot.mjs http://127.0.0.1:3475 <out>`. `SHOTS_AS_BASE64=1` prints each PNG as
 * `SHOT <name> <base64>`; facts and console errors go to the log.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3475";
const out = path.resolve(process.argv[3] ?? "more-models-shots");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];

async function shoot(page, name) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
}

async function load(theme, query) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${theme}: ${String(e).slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-model-picker.html?theme=${theme}&router=1${query}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  return { context, page };
}

async function openChatPicker(page) {
  const trigger = page.locator("[data-composer-model-trigger]");
  await trigger.waitFor({ state: "visible", timeout: 60_000 });
  await sleep(500);
  await trigger.click();
  await page.getByRole("dialog", { name: "Choose a model" }).waitFor();
  await sleep(400);
}

const facts = async (page, label) => {
  const value = await page.evaluate(() => ({
    toggle: [...document.querySelectorAll("[data-unclassified-toggle]")].map((b) => `${b.textContent} expanded=${b.getAttribute("aria-expanded")}`),
    rows: document.querySelectorAll("[data-model-row]").length,
    muted: document.querySelectorAll("[data-unclassified]").length,
  }));
  console.log(`FACTS ${label} ${JSON.stringify(value)}`);
};

for (const theme of ["light", "dark"]) {
  {
    const { context, page } = await load(theme, "");
    await openChatPicker(page);
    await page.locator('[data-provider="cliproxy/anthropic"]').click();
    await sleep(400);
    await facts(page, `${theme} chat anthropic closed`);
    await shoot(page, `more-${theme}-1-chat-closed`);
    await page.locator("[data-unclassified-toggle]").click();
    await sleep(300);
    await page.locator("[data-unclassified-toggle]").scrollIntoViewIfNeeded();
    await facts(page, `${theme} chat anthropic open`);
    await shoot(page, `more-${theme}-2-chat-open`);
    await page.locator('[data-provider="lan-box"]').click();
    await sleep(400);
    await facts(page, `${theme} chat unknown-only`);
    await shoot(page, `more-${theme}-3-chat-unknown-only`);
    await page.getByLabel("Search all models").fill("claude-opus-4-7");
    await sleep(400);
    await facts(page, `${theme} chat search`);
    await shoot(page, `more-${theme}-4-chat-search`);
    await context.close();
  }
  {
    const { context, page } = await load(theme, "&pin=cliproxy/claude-opus-4-7");
    await openChatPicker(page);
    await page.locator('[data-provider="cliproxy/anthropic"]').click();
    await sleep(400);
    await page.locator('[data-model-row="cliproxy/claude-opus-4-7"]').scrollIntoViewIfNeeded();
    await facts(page, `${theme} chat in-use unknown`);
    await shoot(page, `more-${theme}-5-chat-in-use-unknown`);
    await context.close();
  }
  {
    const { context, page } = await load(theme, "&modal=1");
    await page.locator('[data-model-group="cliproxy/anthropic"]').waitFor({ timeout: 60_000 });
    await page.locator('[data-provider-filter="cliproxy/anthropic"]').click();
    await sleep(400);
    await facts(page, `${theme} full anthropic closed`);
    await shoot(page, `more-${theme}-6-full-closed`);
    await page.locator("[data-unclassified-toggle]").click();
    await sleep(300);
    await facts(page, `${theme} full anthropic open`);
    await shoot(page, `more-${theme}-7-full-open`);
    await context.close();
  }
}

await browser.close();
console.log(`page errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
