/**
 * Shots and measurements of the choice-cap gallery (gallery-choice-cap.tsx) at 1280 and 320 wide, light and dark. Run
 * vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-choice-cap.shoot.mjs http://127.0.0.1:3431 .local/cards-shots/choice-cap
 *
 * Per width and theme: `<section>-<width>-<theme>.png`, and in result.json, per strip (a Row of pictures only) how many
 * pictures it holds and how many are drawn (a box wider than nothing), the deck faces' counts (the strip row's
 * `::after`), the tick rows drawn, and any page error. Pictures for images.example.com/demo/* are the parity lane's
 * drawings. Chrome is the keyring-free launch (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3431";
const out = path.resolve(process.argv[3] ?? ".");
const widths = (process.argv[4] ?? "1280,320").split(",").map(Number);
const themes = (process.argv[5] ?? "light,dark").split(",");
const SECTIONS = ["strip", "choice", "deck", "ticks"];
const CHROME = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const PICTURES = process.env.CARDS_PICTURES ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.local/cards-shots/parity/pictures");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { base, at: new Date().toISOString() };
try {
  for (const theme of themes) {
    for (const width of widths) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme });
      await context.route("https://images.example.com/**", (route) => {
        const file = path.join(PICTURES, path.basename(new URL(route.request().url()).pathname));
        return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
      page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
      await page.goto(`${base}/dev-cards/gallery-choice-cap.html?theme=${theme}`, { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
      await page.waitForFunction(() => [...document.images].every((img) => img.complete), null, { timeout: 10000 }).catch(() => undefined);
      await sleep(500);
      const measured = await page.evaluate(() => {
        const strips = [...document.querySelectorAll(".uc-row")].filter((row) => row.children.length > 0 && [...row.children].every((child) => child.matches(".uc-figure")));
        return {
          strips: strips.map((row) => {
            const figures = [...row.children];
            return {
              section: row.closest("[data-section]")?.getAttribute("data-section"),
              pictures: figures.length,
              drawn: figures.filter((figure) => figure.getBoundingClientRect().width > 0).length,
              lines: new Set(figures.filter((figure) => figure.getBoundingClientRect().width > 0).map((figure) => Math.round(figure.getBoundingClientRect().top))).size,
              count: getComputedStyle(row, "::after").content,
            };
          }),
          ticks: document.querySelectorAll('[data-section="ticks"] [role="checkbox"]').length,
          ticked: document.querySelectorAll('[data-section="ticks"] [role="checkbox"][aria-checked="true"], [data-section="ticks"] [role="checkbox"][data-state="checked"]').length,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      result[`${theme}-${width}`] = { ...measured, errors };
      for (const section of SECTIONS) {
        await page.locator(`[data-section="${section}"]`).screenshot({ path: path.join(out, `${section}-${width}-${theme}.png`) });
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 1));
