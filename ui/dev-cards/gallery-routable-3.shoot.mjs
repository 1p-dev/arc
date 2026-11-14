/**
 * Shoots the routable-models gallery (gallery-routable-3.tsx) at 1280 and 390 wide, light and dark. Run vite from
 * `ui/` first (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort --host 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-routable-3.shoot.mjs http://127.0.0.1:3431 <out dir>
 *
 * The refusal shot clicks Add model and picks the model kept out. CHROME overrides the browser path (on a runner,
 * Playwright's own Chromium).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3431";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/routable-3");
mkdirSync(OUT, { recursive: true });
const executablePath = process.env.CHROME || undefined;

const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ["--no-sandbox"] });
const shoot = async (page, selector, file) => {
  await page.locator(selector).first().screenshot({ path: path.join(OUT, file) });
  console.log("wrote", file);
};
for (const theme of ["light", "dark"]) {
  for (const [label, width] of [["desktop", 1280], ["phone", 390]]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.on("pageerror", (error) => console.log("pageerror", error.message));
    await page.goto(`${BASE}/dev-cards/gallery-routable-3.html?theme=${theme}`);
    await page.waitForSelector("body[data-gallery-ready=true]", { timeout: 60000 });
    const tag = `${theme}-${label}`;
    await shoot(page, '[data-section="default-tab"]', `agent-models-lists-${tag}.png`);
    await shoot(page, '[data-section="chat-picker"]', `chat-picker-marks-${tag}.png`);
    await shoot(page, '[data-section="pin-card"]', `pin-card-${tag}.png`);
    // The refusal: add a model kept out of automatic use to the default chain.
    const section = page.locator('[data-section="refusal"]');
    await section.getByRole("button", { name: /add model/i }).first().click();
    await page.getByRole("button", { name: "Use GPT Mini" }).click();
    await section.locator("[data-chain-refusal]").waitFor();
    await shoot(page, '[data-section="refusal"]', `chain-refusal-${tag}.png`);
    await context.close();
  }
}
await browser.close();
