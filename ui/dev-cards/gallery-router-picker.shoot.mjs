/**
 * Shots of a CLIProxyAPI router's rows in the chat's model picker (gallery-model-picker.html?router=1): the same model
 * from the maker's own pool and through Antigravity reads differently, by its "via Antigravity" tag. Run vite from
 * `ui/` first, then `node dev-cards/gallery-router-picker.shoot.mjs http://127.0.0.1:3475 <out>`. `SHOTS_AS_BASE64=1`
 * prints each PNG as `SHOT <name> <base64>`; the facts and console errors go to the log.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3475";
const out = path.resolve(process.argv[3] ?? "router-picker-shots");
mkdirSync(out, { recursive: true });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });

async function shoot(page, name) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
}

for (const theme of ["light", "dark"]) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${theme}: ${String(e).slice(0, 300)}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${theme}: ${m.text().slice(0, 300)}`));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-model-picker.html?theme=${theme}&router=1`, { waitUntil: "load", timeout: 60_000 });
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
  await sleep(500);
  await page.locator('[data-provider="cliproxy"]').click();
  await sleep(500);
  const rows = await page.locator("[data-model-row^='cliproxy/']").evaluateAll((els) =>
    els.map((el) => ({
      ref: el.getAttribute("data-model-row"),
      text: el.innerText.replace(/\s+/g, " ").slice(0, 90),
      via: Boolean([...el.querySelectorAll("span")].find((s) => s.textContent === "via Antigravity")),
    })),
  );
  console.log(`FACTS ${theme} ${JSON.stringify(rows)}`);
  await shoot(page, `router-${theme}-1-rows`);
  await page.locator("[data-model-row='cliproxy/claude-opus-5-5-high'] [data-picker-item]").click();
  await sleep(400);
  const levels = await page.locator("[data-effort-shape] [role=radio]").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
  console.log(`FACTS ${theme} effort for claude-opus-5-5-high = ${JSON.stringify(levels)}`);
  await shoot(page, `router-${theme}-2-antigravity-opus-effort`);
  await context.close();
}

await browser.close();
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 20)) console.log(` - ${e}`);
