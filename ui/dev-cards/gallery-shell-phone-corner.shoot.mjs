/**
 * The phone's top row with a page's own control in the corner (A-1123-01, 25 Nov 2026): the real TopRow, the real
 * corner with its slot before the bell, and a button in the page assistant's place (a stand-in of AssistButton's size and
 * look), in `gallery-shell-phone.html?pagecontrol=1`.
 * On mai the assistant's button stood at the bell-alone offset and covered an app's menu beside the bell. This checks,
 * in a real browser, that the three stand in a row with the row's 8px gaps, that none covers another, and that the
 * assistant's button does not move once the row has settled; then shoots the row, light and dark.
 *
 *   node dev-cards/gallery-shell-phone-corner.shoot.mjs <out dir>   (GALLERY_BASE_URL: the vite server serving ui/)
 * Prints PASS or FAIL per case, and `SHOT <name> <base64>` lines when SHOTS_AS_BASE64=1.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
const base = process.env.GALLERY_BASE_URL ?? "http://127.0.0.1:5173";
const out = process.argv[2] ?? "/tmp/phone-corner";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failed = 0;

const box = (page, selector) =>
  page.locator(selector).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
  });

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
try {
  for (const theme of ["light", "dark"]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    const name = `phone-corner-${theme}`;
    try {
      await page.goto(`${base}/dev-cards/gallery-shell-phone.html?pagecontrol=1&thread=short&theme=${theme}`);
      await page.locator("[data-shell-bell]").first().waitFor({ timeout: 30_000 });
      const seen = await page.evaluate(() => ({
        slots: document.querySelectorAll("[data-shell-corner-page-slot]").length,
        control: document.querySelectorAll("[data-gallery-page-control]").length,
        assist: document.querySelectorAll("[data-phone-assist-button]").length,
      }));
      if (!seen.control || !seen.assist) throw new Error(`missing from the row: ${JSON.stringify(seen)}`);
      await sleep(800);
      const assist = await box(page, "[data-phone-assist-button]");
      const control = await box(page, "[data-gallery-page-control]");
      const bell = await box(page, "[data-shell-bell]");
      const problems = [];
      if (control.right + 8 !== bell.left) problems.push(`control to bell ${bell.left - control.right}px, not 8`);
      if (assist.right + 8 !== control.left) problems.push(`assistant to control ${control.left - assist.right}px, not 8`);
      if (assist.right > control.left) problems.push("the assistant's button covers the page's control");
      const hit = await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-gallery-page-control]"), [
        (control.left + control.right) / 2,
        (control.top + control.bottom) / 2,
      ]);
      if (!hit) problems.push("the page's control is not what a press at its centre reaches");
      await sleep(1000);
      const later = await box(page, "[data-phone-assist-button]");
      if (later.left !== assist.left) problems.push(`the assistant's button moved ${later.left - assist.left}px after the row settled`);
      const facts = JSON.stringify({ assist, control, bell });
      if (problems.length) {
        failed += 1;
        console.log(`FAIL ${name}: ${problems.join("; ")} ${facts}`);
      } else {
        console.log(`PASS ${name}: assistant, page control and bell 8px apart, none covered ${facts}`);
      }
      const file = path.join(out, `${name}.png`);
      await page.screenshot({ path: file, clip: { x: 0, y: 0, width: 390, height: 160 }, animations: "disabled" });
      if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}: ${String(error?.message ?? error).split("\n")[0]}`);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
process.exitCode = failed ? 1 : 0;
