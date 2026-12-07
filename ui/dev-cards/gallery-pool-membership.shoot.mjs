/**
 * Shots of `gallery-pool-membership.html` (D-1207): each dialog state, light and dark, at a laptop window (946×530) and
 * a phone (390×844). For `remove-others` it ticks every other pool, so the last-pool line shows in the same dialog.
 * Fails on a page error or when a state's key words are missing. Meant for a runner (`RUN_ON_IMAGE=browser`):
 *
 *   node dev-cards/gallery-pool-membership.shoot.mjs http://127.0.0.1:3434 /path/to/out
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });
const SANS = 'body, button { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const EXPECT = {
  "remove-others": ["Also remove it from those", "Remove from Default Pool"],
  "remove-last": ["This is its last pool, so this disconnects the account.", "Disconnect"],
  "remove-router": ["D3 lives in CLIProxyAPI: remove it there."],
  edit: ["Claude Work is in no other pool.", "Disconnect and save"],
  delete: ["Move them to Default instead", "Disconnect and delete"],
  stopped: ["1 of 2 disconnected"],
};
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
let failures = 0;
const fail = (tag, why) => {
  failures += 1;
  console.log(`FAIL ${tag}: ${why}`);
};
for (const theme of ["light", "dark"]) {
  for (const [size, width, height, touch] of [
    ["laptop", 946, 530, false],
    ["phone", 390, 844, true],
  ]) {
    for (const scenario of Object.keys(EXPECT)) {
      const tag = `${scenario}-${size}-${theme}`;
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await page.goto(`${base}/dev-cards/gallery-pool-membership.html?theme=${theme}&case=${scenario}`, { waitUntil: "networkidle" });
      await page.waitForSelector("[data-pool-membership-dialog]");
      await page.addStyleTag({ content: SANS });
      if (scenario === "remove-others") {
        for (const box of await page.getByRole("checkbox").all()) await box.click();
      }
      await page.waitForTimeout(500);
      const text = await page.locator("[data-pool-membership-dialog]").innerText();
      for (const words of EXPECT[scenario]) {
        if (!text.includes(words)) fail(tag, `missing "${words}"`);
      }
      if (scenario === "remove-others" && !text.includes("This is its last pool")) fail(tag, "ticking every pool shows no last-pool line");
      const box = await page.locator("[data-pool-membership-dialog]").boundingBox();
      if (!box || box.x < 0 || box.x + box.width > width + 0.5) fail(tag, "dialog outside the screen");
      if (errors.length > 0) fail(tag, `page errors ${errors.length}: ${errors[0]}`);
      await page.screenshot({ path: `${out}/${tag}.png` });
      console.log(JSON.stringify({ shot: tag, errors: errors.length }));
      await context.close();
    }
  }
}
await browser.close();
console.log(`SHOOT-FAILURES ${failures}`);
if (failures > 0) process.exit(1);
