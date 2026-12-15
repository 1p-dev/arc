/**
 * Shots, measurements and pairs for the products gallery (gallery-products.tsx) against the demo's stays and its
 * opened stack card (private-repo/1p/plans/ui-cards/ has no products section), at 1280 and 390 wide, light
 * and dark. Build the cases and run vite from `ui/` on a free port first:
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-recipe-cases.mts
 *   cd ui && VITE_NO_HTTPS=1 npx vite --port 3397 --strictPort --host 127.0.0.1
 *   node ui/dev-cards/gallery-products.shoot.mjs http://127.0.0.1:3397 .local/cards-shots/products/gallery
 *   node ui/dev-cards/gallery-products.shoot.mjs --demo .local/cards-shots/products/demo
 *   node ui/dev-cards/gallery-products.shoot.mjs --pair .local/cards-shots/products
 *
 * The gallery: the section and the card, each product tile alone, and polish-measure's reading of the card (each
 * part's type and box, the gaps down each column), every picture waited for. The demo: the stays card and a stay
 * tile, and the opened card (the stack's front card opened with Enter), with the demo's own parts measured. The
 * pairs: the card beside the demo's stays, and the first tile beside a stay tile and the opened card, per theme and
 * width, from the two directories under the given root. Writes result.json in each. Chrome is the keyring-free launch
 * (DECISIONS 34).
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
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
const mode = process.argv.includes("--demo") ? "demo" : process.argv.includes("--pair") ? "pair" : "gallery";
const valued = new Set(["--widths", "--themes"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = mode === "gallery" ? (positional[0] ?? "http://127.0.0.1:3397") : null;
const out = path.resolve(mode === "gallery" ? positional[1] : positional[0]);
const widths = arg("--widths", "1280,390").split(",").map(Number);
const themes = arg("--themes", "light,dark").split(",");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

/** The demo's own parts, as polish's shooter measures them: type, boxes, padding, gaps, radius and shadow. */
function measureDemo(section) {
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }; };
  const type = (el) => { const s = getComputedStyle(el); return { size: s.fontSize, weight: s.fontWeight, lh: s.lineHeight, ls: s.letterSpacing, color: s.color, bg: s.backgroundColor }; };
  const pick = ["card-title", "card-sub", "hotel", "pic", "b", "badge", "total", "line", "stars", "rcard", "thumb", "t", "s", "fan-detail", "btn", "facts", "two-up"];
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

/** Two or three shots side by side with a label over each, as one PNG. */
async function pair(shots, file) {
  const uri = (f) => `data:image/png;base64,${readFileSync(f).toString("base64")}`;
  const cells = shots.map(([label, f]) => `<div class="c"><p>${label}</p><img src="${uri(f)}"></div>`).join("");
  const page = await browser.newPage({ viewport: { width: 3200, height: 2400 }, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#e9e9ee;font:600 13px Inter,system-ui,sans-serif;color:#333}
.w{display:inline-flex;gap:16px;padding:16px;align-items:flex-start}.c{background:#fff;padding:10px;border-radius:8px}.c p{margin:0 0 8px}img{display:block;max-width:none}</style><div class="w">${cells}</div>`);
  await sleep(200);
  await page.locator(".w").screenshot({ path: file });
  await page.close();
}

const result = {};
if (mode === "pair") {
  const g = path.join(out, "gallery");
  const d = path.join(out, "demo");
  const p = path.join(out, "pairs");
  mkdirSync(p, { recursive: true });
  for (const theme of themes) {
    for (const width of widths) {
      const key = `${theme}-${width}`;
      const need = [path.join(g, `card-${key}.png`), path.join(d, `stays-${key}.png`), path.join(g, `tile-1-${key}.png`), path.join(d, `stay-${key}.png`), path.join(d, `detail-${key}.png`)];
      if (!need.every(existsSync)) {
        console.log("missing shots for", key);
        continue;
      }
      await pair([["v3 demo: stays", need[1]], ["Player One (main's UI): products", need[0]]], path.join(p, `card-${key}.png`));
      await pair([["v3 demo: a stay", need[3]], ["Player One: a product", need[2]], ["v3 demo: the opened card", need[4]]], path.join(p, `tile-${key}.png`));
    }
  }
  console.log("pairs in", p);
} else {
  for (const theme of themes) {
    for (const width of widths) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
      const page = await context.newPage();
      const key = `${theme}-${width}`;
      result[key] = {};
      if (mode === "demo") {
        await page.goto(pathToFileURL(path.join(repo, "..", "private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")).href, { waitUntil: "networkidle" });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector("#hotels");
        await page.evaluate(() => document.fonts.ready);
        // The demo's sticky section bar would sit over a card scrolled to the top of the window
        await page.evaluate(() => { for (const el of document.querySelectorAll("body *")) if (getComputedStyle(el).position === "sticky") el.style.visibility = "hidden"; });
        await sleep(800);
        const stays = page.locator("#hotels > .card, #hotels > .stream").first();
        await stays.scrollIntoViewIfNeeded();
        await sleep(400);
        await stays.screenshot({ path: path.join(out, `stays-${key}.png`) });
        await page.locator("#hotels .hotel").first().screenshot({ path: path.join(out, `stay-${key}.png`) });
        result[key].stays = await page.locator("#hotels").evaluate(measureDemo);
        // The stack's opened card: open the fan, focus its front card, open it with Enter
        await page.locator("#stack .deck").click();
        await sleep(900);
        await page.locator(".fan-card").last().focus();
        await page.keyboard.press("Enter");
        await sleep(900);
        await page.locator(".fan-card.focused").screenshot({ path: path.join(out, `detail-${key}.png`) });
        result[key].detail = await page.locator(".fan-card.focused").evaluate(measureDemo);
      } else {
        await page.goto(`${base}/dev-cards/gallery-products.html?theme=${theme}`, { waitUntil: "networkidle" });
        await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60000 });
        const section = page.locator('[data-section="products"]');
        await section.scrollIntoViewIfNeeded();
        result[key].pictures = await section.evaluate(async (e) => {
          for (const img of e.querySelectorAll("img")) img.loading = "eager";
          await Promise.all([...e.querySelectorAll("img")].map((img) => (img.complete ? null : new Promise((res) => { img.onload = img.onerror = res; setTimeout(res, 15000); }))));
          return [...e.querySelectorAll("img")].map((img) => ({ src: img.currentSrc.slice(0, 80), natural: `${img.naturalWidth}x${img.naturalHeight}`, fit: getComputedStyle(img).objectFit }));
        });
        await sleep(300);
        await section.screenshot({ path: path.join(out, `section-${key}.png`) });
        const mount = section.locator('[data-ui-cards="mount"]');
        await mount.screenshot({ path: path.join(out, `card-${key}.png`) });
        const tiles = mount.locator('[data-view="Card"]');
        for (let i = 0; i < (await tiles.count()); i++) await tiles.nth(i).screenshot({ path: path.join(out, `tile-${i + 1}-${key}.png`) });
        result[key].card = await mount.evaluate(measureCard);
        result[key].overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      }
      await context.close();
      console.log(key, Object.keys(result[key]).join(", "));
    }
  }
  writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
}
await browser.close();
