/**
 * Shots and measurements of the polish gallery (gallery-polish.tsx) and of the demo's sections it is judged against
 * (private-repo/1p/plans/ui-cards/: stays, the stack's opened card, places, menu), at 1280 and 390 wide,
 * light and dark. Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3395 --strictPort`), then:
 *
 *   node ui/dev-cards/gallery-polish.shoot.mjs http://127.0.0.1:3395 .local/cards-shots/polish/gallery-before
 *   node ui/dev-cards/gallery-polish.shoot.mjs --demo .local/cards-shots/polish/demo
 *
 * The gallery's own cases are in the page; `--cases ./polish-cases.json` adds the untracked live records and the
 * stored cards as controls. Per theme, width and case: a screenshot of the section and the lane's measure
 * (polish-measure.mjs: each part's type and box, the gaps down each column). Writes result.json. Chrome is the
 * keyring-free launch (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { measureCard } from "./polish-measure.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const demo = process.argv.includes("--demo");
const valued = new Set(["--widths", "--themes", "--cases", "--only"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = demo ? null : (positional[0] ?? "http://127.0.0.1:3395");
const out = path.resolve(demo ? positional[0] : positional[1]);
const widths = arg("--widths", "1280,390").split(",").map(Number);
const themes = arg("--themes", "light,dark").split(",");
const cases = arg("--cases", null);
const only = arg("--only", null);
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

/** The demo's own parts, measured as the lane's measure reads a card: type, boxes and the gaps that make its rhythm. */
function measureDemo(section) {
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }; };
  const type = (el) => { const s = getComputedStyle(el); return { size: s.fontSize, weight: s.fontWeight, lh: s.lineHeight, ls: s.letterSpacing, color: s.color, bg: s.backgroundColor }; };
  const pick = ["card-title", "card-sub", "hotel", "pic", "b", "badge", "total", "line", "row", "name", "rcard", "thumb", "t", "s", "fan-detail", "btn", "facts", "dish", "desc", "two-up", "rows"];
  const parts = [];
  for (const el of section.querySelectorAll("*")) {
    const cls = [...el.classList].find((c) => pick.includes(c));
    if (!cls || el.getBoundingClientRect().height === 0) continue;
    const s = getComputedStyle(el);
    parts.push({ cls: [...el.classList].join(" "), text: (el.innerText || "").trim().slice(0, 30), box: r(el), type: type(el), pad: s.padding, gap: s.gap, radius: s.borderRadius, shadow: s.boxShadow });
    if (parts.length > 80) break;
  }
  return parts;
}

const result = {};
for (const theme of themes) {
  for (const width of widths) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: theme });
    const page = await context.newPage();
    const key = `${theme}-${width}`;
    result[key] = {};
    if (demo) {
      await page.goto(pathToFileURL(path.join(repo, "..", "private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")).href, { waitUntil: "networkidle" });
      await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
      await page.waitForSelector("#hotels");
      await page.evaluate(() => document.fonts.ready);
      await sleep(800);
      for (const id of ["hotels", "places", "menu", "stack"]) {
        const section = page.locator(`#${id}`);
        await section.scrollIntoViewIfNeeded();
        await sleep(400);
        await section.screenshot({ path: path.join(out, `demo-${id}-${key}.png`) });
        result[key][id] = await section.evaluate(measureDemo);
      }
      // The stack's opened card, the detail: open the fan, open the front card, shoot the overlay
      await page.locator("#stack .deck").click();
      await sleep(900);
      // The fan focuses its front card on open; Enter opens it (a click lands on the card fanned over it)
      await page.locator(".fan-card").last().focus();
      await page.keyboard.press("Enter");
      await sleep(900);
      await page.screenshot({ path: path.join(out, `demo-detail-${key}.png`) });
      result[key].detail = await page.locator(".fan-card.focused").evaluate(measureDemo);
    } else {
      const query = new URLSearchParams({ theme });
      if (cases) query.set("cases", cases);
      if (only) query.set("only", only);
      await page.goto(`${base}/dev-cards/gallery-polish.html?${query}`, { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60000 });
      for (const section of await page.locator("[data-section]").all()) {
        const id = await section.getAttribute("data-section");
        await section.scrollIntoViewIfNeeded();
        await section.evaluate(async (e) => {
          for (const img of e.querySelectorAll("img")) img.loading = "eager";
          await Promise.all([...e.querySelectorAll("img")].map((img) => (img.complete ? null : new Promise((res) => { img.onload = img.onerror = res; setTimeout(res, 6000); }))));
        });
        await sleep(250);
        await section.screenshot({ path: path.join(out, `${id}-${key}.png`) });
        const mount = section.locator('[data-ui-cards="mount"]');
        result[key][id] = await mount.evaluate(measureCard);
      }
    }
    await context.close();
    console.log(key, Object.keys(result[key]).length);
  }
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
await browser.close();
