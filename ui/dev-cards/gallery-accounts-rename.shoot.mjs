/**
 * Screenshots of the Accounts page's rename field and its Pay per use chip (`gallery-accounts-groups.html`), at
 * desktop width and at 390 px on a touch device: the field open on a row (D1), the field open in the account window
 * (D1's details, renamed from its title), and the page with its API keys' Pay per use chips beside the API tag. Logs the
 * field's box against the title's it replaces (so a person can see nothing jumps), the buttons' sizes and page errors.
 * Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-accounts-rename.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 1100, false],
  ["phone", 390, 1500, true],
];

for (const [name, width, height, touch] of SIZES) {
  const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await page.goto(`${base}/dev-cards/gallery-accounts-groups.html`, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.locator('[data-used-for="openai:g1"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);

  // The Pay per use chips, beside the API tags of the two keys.
  await page.screenshot({ path: path.join(out, `pay-per-use-${name}.png`), fullPage: true });
  console.log(JSON.stringify({ shot: `pay-per-use-${name}`, chips: await page.locator("[data-billing='pay_per_use']").count() }));

  // The chain between the group's rows: where its icon sits against the card's centre, and the dotted segments' insets.
  const card = await page.locator('[role="list"]').first().boundingBox();
  const link = await page.locator('[data-routing-row="anthropic:d2"] [data-group-link]').evaluate((el) => {
    const glyph = el.querySelector("svg").getBoundingClientRect();
    const [a, b] = [...el.querySelectorAll(":scope > span")].map((span) => span.getBoundingClientRect());
    return { glyphCentre: glyph.x + glyph.width / 2, insetLeft: a.left, insetRight: b.right };
  });
  console.log(JSON.stringify({ shot: `chain-centred-${name}`, cardCentre: card.x + card.width / 2, glyphCentre: link.glyphCentre, insetLeft: link.insetLeft - card.x, insetRight: card.x + card.width - link.insetRight }));
  await page.locator('[role="list"]').first().screenshot({ path: path.join(out, `chain-centred-${name}.png`) });

  // The field open on a row: the box of the title it replaces, then the field's.
  const row = page.locator('[data-routing-row="anthropic:d1"]');
  const title = row.locator("[data-rename-account]");
  const before = await title.boundingBox();
  await title.click();
  const field = row.getByRole("textbox", { name: "Connection name" });
  await field.waitFor();
  await page.waitForTimeout(200);
  const after = await field.boundingBox();
  const buttons = await row.locator("[data-account-name-field] button").evaluateAll((els) => els.map((el) => ({ name: el.getAttribute("aria-label"), w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) })));
  await row.screenshot({ path: path.join(out, `rename-row-${name}.png`) });
  console.log(JSON.stringify({ shot: `rename-row-${name}`, titleBox: before, fieldBox: after, buttons, sideways: await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) }));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);

  // The account window: D1's details, then its title renamed in place.
  // The row's body opens the account; the title line is the rename's, so press on the logo's side of it.
  await row.locator('[role="button"][aria-label$=": details"]').click({ position: { x: 52, y: 22 } });
  await page.locator("[data-provider-detail]").waitFor();
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: "Rename connection" }).click();
  await page.getByRole("textbox", { name: "Connection name" }).waitFor();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(out, `rename-window-${name}.png`) });
  const words = await page.locator("[data-provider-detail] form button").evaluateAll((els) => els.map((el) => ({ text: el.textContent, h: Math.round(el.getBoundingClientRect().height) })));
  console.log(JSON.stringify({ shot: `rename-window-${name}`, words }));
  console.log(JSON.stringify({ name, errors }));
  await context.close();
}
await browser.close();
await phoneBrowser.close();
