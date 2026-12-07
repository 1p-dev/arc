/**
 * Before/after gallery shots for T-1207 step 5 (key-only router rows grouped by maker with a "via <account>" second
 * line in both pickers and the full-screen filter, direct families and synced router accounts unchanged).
 *
 * Serves stubbed data (`gallery-model-picker.html?p1provider=1`), never touches mai.
 * Run vite from `ui/` first, then:
 *   node dev-cards/gallery-p1-picker-makers.shoot.mjs http://127.0.0.1:3475 <out> [prefix]
 * With `SHOTS_AS_BASE64=1` prints `SHOT <name> <base64>` so a remote runner log carries every PNG back.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3475";
const out = path.resolve(process.argv[3] ?? "p1-picker-makers-shots");
const prefix = process.argv[4] ?? "p1";
mkdirSync(out, { recursive: true });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });

async function shoot(page, name) {
  await page.evaluate(() => document.fonts?.ready);
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
}

for (const theme of ["light", "dark"]) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.route("**/__avatars__/**", (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }),
  );
  page.on("pageerror", (e) => errors.push(`${theme} chat: ${String(e).slice(0, 300)}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${theme} chat: ${m.text().slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-model-picker.html?theme=${theme}&p1provider=1`, {
        waitUntil: "load",
        timeout: 60_000,
      });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  const trigger = page.locator("[data-composer-model-trigger]");
  await trigger.waitFor({ state: "visible", timeout: 60_000 });
  await sleep(400);
  await trigger.click();
  await page.getByRole("dialog", { name: "Choose a model" }).waitFor();
  await sleep(400);
  const chatGroups = await page.locator("[data-provider]").evaluateAll((els) =>
    els.map((el) => `${el.getAttribute("data-provider")}: ${el.innerText.replace(/\s+/g, " ").trim()}`),
  );
  console.log(`FACTS ${prefix} ${theme} chat groups ${JSON.stringify(chatGroups)}`);
  const targetGroup =
    (await page.locator('[data-provider="player-one-provider/anthropic"]').count()) > 0
      ? '[data-provider="player-one-provider/anthropic"]'
      : '[data-provider="player-one-provider"]';
  await page.locator(targetGroup).click();
  await sleep(300);
  await shoot(page, `${prefix}-${theme}-chat-picker`);
  await context.close();

  const modalContext = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  const modal = await modalContext.newPage();
  await modal.route("**/__avatars__/**", (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }),
  );
  modal.on("pageerror", (e) => errors.push(`${theme} modal: ${String(e).slice(0, 300)}`));
  modal.on("console", (m) => m.type() === "error" && errors.push(`${theme} modal: ${m.text().slice(0, 300)}`));
  await modal.goto(`${base}/dev-cards/gallery-model-picker.html?theme=${theme}&p1provider=1&modal=1`, {
    waitUntil: "load",
    timeout: 60_000,
  });
  await modal.locator("[data-model-group]").first().waitFor({ timeout: 60_000 });
  await sleep(400);
  const chips = await modal.locator("[data-provider-filter]").evaluateAll((els) =>
    els.map((el) => `${el.getAttribute("data-provider-filter")}: ${el.innerText.replace(/\s+/g, " ").trim()}`),
  );
  const sections = await modal.locator("[data-model-group]").evaluateAll((els) =>
    els.map(
      (el) =>
        `${el.getAttribute("data-model-group")}: ${el.querySelector("h3")?.textContent?.trim() ?? ""} | ${el.querySelector("[data-router-via]")?.textContent?.trim() ?? ""}`,
    ),
  );
  console.log(`FACTS ${prefix} ${theme} modal chips ${JSON.stringify(chips)}`);
  console.log(`FACTS ${prefix} ${theme} modal sections ${JSON.stringify(sections)}`);
  await shoot(modal, `${prefix}-${theme}-full-picker`);
  const p1ClaudeChip = modal.locator('[data-provider-filter="player-one-provider/anthropic"]');
  if ((await p1ClaudeChip.count()) > 0) {
    await p1ClaudeChip.click();
    await sleep(300);
    await shoot(modal, `${prefix}-${theme}-full-picker-filtered`);
  }
  await modalContext.close();
}

await browser.close();
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
