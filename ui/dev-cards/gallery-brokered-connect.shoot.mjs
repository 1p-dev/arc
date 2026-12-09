/**
 * Captures real Chromium screenshots of the Connections page, Google Connect dialog
 * (fake brokered client present vs Use your own app vs declined via mayOffer vs absent),
 * and chat Connect cards. Run on a browser runner (RUN_ON_IMAGE=browser).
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
const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, colorScheme: "light", deviceScaleFactor: 2 });

async function shoot(fileName, query, afterLoad) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  await page.goto(`${base}/dev-cards/gallery-brokered-connect.html?${query}`, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  if (afterLoad) {
    await afterLoad(page);
    await page.waitForTimeout(300);
  }
  const dest = path.join(out, fileName);
  await page.screenshot({ path: dest, fullPage: true });
  console.log(JSON.stringify({ shot: fileName, errors }));
  await page.close();
}

await shoot("01-connections-page-brokered-present.png", "mode=present");
await shoot("02-google-dialog-brokered-present.png", "mode=present&open=google-workspace");
await shoot("03-google-dialog-use-own-app.png", "mode=present&open=google-workspace", async (page) => {
  await page.getByRole("button", { name: /^use your own app$/i }).click();
});
await shoot("04-google-dialog-brokered-absent.png", "mode=absent&open=google-workspace");
await shoot("05-google-dialog-mayoffer-declined.png", "mode=declined&open=google-workspace");
await shoot("06-connect-cards-compare.png", "mode=cards");

await context.close();
await browser.close();
