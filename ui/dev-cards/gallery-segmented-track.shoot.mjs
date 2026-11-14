/**
 * Shots of the shared segmented control's track (src/components/segmented-track.ts) in light and dark: the model
 * picker's Use bar (gallery-model-picker.tsx, on the dialog surface) and a chat settings row (gallery-chat-settings.tsx,
 * on a card). Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3476 --strictPort`), then,
 * from `ui/`:
 *
 *   node dev-cards/gallery-segmented-track.shoot.mjs http://127.0.0.1:3476 ../.local/shots/segmented-dark
 *
 * With `SHOTS_AS_BASE64=1` each PNG is also printed as `SHOT <name> <base64>`, for a run on a remote runner whose
 * files do not come back.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3476";
const out = path.resolve(process.argv[3] ?? "segmented-shots");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });

async function shoot(target, name) {
  const file = path.join(out, `${name}.png`);
  await target.screenshot({ path: file });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
}

async function load(page, url, ready) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await ready.waitFor({ state: "visible", timeout: 60_000 });
  await sleep(600);
}

for (const theme of ["dark", "light"]) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const picker = await context.newPage();
  await load(picker, `${base}/dev-cards/gallery-model-picker.html?theme=${theme}`, picker.locator("[data-composer-model-trigger]"));
  await picker.locator("[data-composer-model-trigger]").click();
  const dialog = picker.getByRole("dialog", { name: "Choose a model" });
  await dialog.waitFor();
  await sleep(700);
  await shoot(dialog, `picker-${theme}-dialog`);
  await shoot(picker.locator("[data-model-use-bar]"), `picker-${theme}-use-bar`);

  const settings = await context.newPage();
  await load(
    settings,
    `${base}/dev-cards/gallery-chat-settings.html?${new URLSearchParams({ theme, settings: "compaction" })}`,
    settings.locator("[data-chat-settings-dialog]"),
  );
  await settings.getByRole("heading", { name: "When to compact" }).waitFor({ timeout: 30_000 });
  await sleep(500);
  await shoot(settings.locator("[data-chat-settings-dialog]"), `chat-settings-${theme}`);
  await context.close();
}
await browser.close();
