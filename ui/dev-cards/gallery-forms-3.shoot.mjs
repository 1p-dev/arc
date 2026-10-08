/**
 * Shots and measurements of the forms-3 gallery (gallery-forms-3.tsx) at 1280 and 390 wide, light. Run vite from
 * `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3293 --strictPort`), then, under the browser lock:
 *
 *   node ui/dev-cards/gallery-forms-3.shoot.mjs http://127.0.0.1:3293 .local/cards-shots/forms-3/after [sections]
 *
 * Sections (comma separated, default all):
 * - `enter`: click the first field, then only keys: type, Enter, type, Enter, type, Enter. After every Enter it
 *   records, in the same task as the key, where focus is and whether the step that holds it is in place (no
 *   transform, opacity 1), and shoots the card.
 *
 * Writes result.json and PNGs into the out directory. Chrome is the keyring-free launch the repo requires
 * (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3293";
const out = path.resolve(process.argv[3] ?? ".local/cards-shots/forms-3/after");
const sections = (process.argv[4] ?? "enter").split(",");
const chrome = process.env.CARDS_CHROME ?? "/home/operator/.local/opt/google-chrome/opt/google/chrome/chrome";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

const SIZES = [
  ["desktop", 1280, 900],
  ["phone", 390, 844],
];
const url = (section, extra = "") => `${base}/dev-cards/gallery-forms-3.html?only=${section}${extra}`;

async function open(page, address) {
  await page.goto(address, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
}

/** Where focus is, and whether what holds it is drawn in place: read in the page, in one task. */
const focusNow = () =>
  ({
    tag: document.activeElement?.tagName ?? null,
    label: document.activeElement?.labels?.[0]?.innerText?.replace(/\s*\*$/, "").trim() ?? document.activeElement?.getAttribute("aria-label") ?? null,
    inert: Boolean(document.activeElement?.closest("[inert], [hidden]")),
    stepTransform: document.activeElement?.closest(".uc-form-step") ? getComputedStyle(document.activeElement.closest(".uc-form-step")).transform : null,
    stepOpacity: document.activeElement?.closest(".uc-form-step") ? getComputedStyle(document.activeElement.closest(".uc-form-step")).opacity : null,
    step: document.querySelector(".uc-form")?.getAttribute("data-step") ?? null,
  });

const result = { base, sizes: {} };
for (const [name, width, height] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const r = (result.sizes[name] = { errors });

  if (sections.includes("enter")) {
    await open(page, url("enter"));
    const section = page.locator('[data-section="enter"]');
    await page.locator('input[placeholder="What should I call you?"]').click();
    const steps = [];
    for (const [i, text] of ["Ada Lovelace", "Valletta", "Blue"].entries()) {
      await page.keyboard.type(text);
      await section.screenshot({ path: path.join(out, `enter-${width}-${i + 1}-typed.png`) });
      await page.keyboard.press("Enter");
      // In the same task as the key's handlers: no frame has run yet.
      const atOnce = await page.evaluate(focusNow);
      await page.waitForTimeout(600);
      const later = await page.evaluate(focusNow);
      await section.screenshot({ path: path.join(out, `enter-${width}-${i + 1}-after-enter.png`) });
      steps.push({ typed: text, atOnce, later });
    }
    r.enter = { steps, log: await page.locator("[data-focus-log]").innerText() };
  }
  await context.close();
}
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1).slice(0, 4000));
