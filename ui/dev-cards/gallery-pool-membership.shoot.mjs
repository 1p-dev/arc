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
  "one-account-remove": ["Remove Claude G1 from G1?", "Also remove it from those", "Remove from G1"],
  edit: ["Claude Work is in no other pool.", "Disconnect and save"],
  delete: ["Move them to Default instead", "Disconnect and delete"],
  stopped: ["1 of 2 disconnected"],
};
const onlyCases = process.env.GALLERY_CASES ? new Set(process.env.GALLERY_CASES.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const onlySizes = process.env.GALLERY_SIZES ? new Set(process.env.GALLERY_SIZES.split(",").map((s) => s.trim()).filter(Boolean)) : null;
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
    if (onlySizes && !onlySizes.has(size)) continue;
    for (const scenario of Object.keys(EXPECT)) {
      if (onlyCases && !onlyCases.has(scenario)) continue;
      const tag = `${scenario}-${size}-${theme}`;
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await page.goto(`${base}/dev-cards/gallery-pool-membership.html?theme=${theme}&case=${scenario}`, { waitUntil: "networkidle" });
      await page.addStyleTag({ content: SANS });
      if (scenario === "one-account-remove") {
        await page.waitForSelector('[data-routing-row-menu="anthropic:g1"]');
        await page.locator('[data-routing-row-menu="anthropic:g1"]').click();
        await page.getByRole("menuitem", { name: "Remove from G1" }).click();
      }
      await page.waitForSelector("[data-pool-membership-dialog]");
      await page.waitForTimeout(500);
      const dialog = page.locator("[data-pool-membership-dialog]");
      const check = async (shotTag) => {
        const box = await dialog.boundingBox();
        if (!box || box.x < 0 || box.x + box.width > width + 0.5) fail(shotTag, "dialog outside the screen");
        for (const button of await dialog.getByRole("button").all()) {
          const b = await button.boundingBox();
          if (box && b && (b.x < box.x - 0.5 || b.x + b.width > box.x + box.width + 0.5 || b.y + b.height > box.y + box.height + 0.5)) {
            fail(shotTag, `button "${(await button.innerText()).trim()}" outside the dialog`);
          }
        }
        await page.screenshot({ path: `${out}/${shotTag}.png` });
      };
      const text = await dialog.innerText();
      for (const words of EXPECT[scenario]) {
        if (!text.includes(words)) fail(tag, `missing "${words}"`);
      }
      await check(tag);
      if (scenario === "remove-others") {
        // Ticking every other pool turns the same dialog into the last-pool disconnect (one ask, D-1207).
        for (const box of await page.getByRole("checkbox").all()) await box.click();
        await page.waitForTimeout(200);
        const ticked = await dialog.innerText();
        if (!ticked.includes("This is its last pool, so this disconnects the account.")) fail(tag, "ticking every pool shows no last-pool line");
        if (!/\bDisconnect\b/u.test(ticked)) fail(tag, "ticking every pool shows no Disconnect");
        await check(`remove-all-ticked-${size}-${theme}`);
      }
      if (errors.length > 0) fail(tag, `page errors ${errors.length}: ${errors[0]}`);
      console.log(JSON.stringify({ shot: tag, errors: errors.length }));
      await context.close();
    }
  }
}
await browser.close();
console.log(`SHOOT-FAILURES ${failures}`);
if (failures > 0) process.exit(1);
