/**
 * Screenshots of the header's provider status panel (`gallery-provider-status.html`), light and dark, at a desktop
 * width and at 390 px on a touch device, for three sets of accounts: one paused Claude account, that account and a
 * ChatGPT sign-in, and the full set (several Claude accounts, ChatGPT and xAI). The one-account set is also shot at
 * 320 px, the narrowest phone, and the full set again with the ChatGPT and the xAI tiles chosen. Each shot logs what a person would notice: the panel's width (which must not follow
 * the number of tiles), how many lines the pause takes (one, or two at most), every tile's words, sideways overflow,
 * page errors and, on a phone, touch targets under 44 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-provider-status.shoot.mjs http://127.0.0.1:3438 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3438";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// A phone's coarse pointer and no hover, which the 44 px targets key on ([@media(pointer:coarse)]).
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 820, false],
  ["phone", 390, 844, true],
];
const SETS = [
  ["one-paused", "one"],
  ["two-accounts", "two"],
  ["full-set", "full"],
];
const url = (set, theme) => `${base}/dev-cards/gallery-provider-status.html?set=${set}&theme=${theme}`;

/** What a person would notice in the open panel. */
async function measure(page, touch) {
  return page.evaluate((touch) => {
    const panel = document.querySelector("[data-provider-status-panel]");
    if (!panel) return { panel: null };
    const rect = panel.getBoundingClientRect();
    const alert = panel.querySelector("[data-account-alert]");
    let alertLines = null;
    if (alert) {
      const lineHeight = parseFloat(getComputedStyle(alert).lineHeight) || 28;
      alertLines = Math.round(alert.getBoundingClientRect().height / lineHeight);
    }
    const small = [];
    if (touch) {
      for (const el of panel.querySelectorAll('button, a[href], [role="tab"]')) {
        const box = el.getBoundingClientRect();
        if (box.width === 0) continue;
        const reach = el.querySelector("[data-shell-touch-reach]")?.getBoundingClientRect();
        const h = Math.max(box.height, reach?.height ?? 0);
        const w = Math.max(box.width, reach?.width ?? 0);
        if (Math.min(h, w) < 44) small.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim()}: ${Math.round(w)}x${Math.round(h)}`);
      }
    }
    return {
      panel: { width: Math.round(rect.width), height: Math.round(rect.height), left: Math.round(rect.left), top: Math.round(rect.top) },
      tiles: Array.from(panel.querySelectorAll('[role="tab"]')).map((tab) => tab.getAttribute("aria-label")),
      alert: alert?.textContent?.trim() ?? null,
      alertLines,
      freshness: panel.querySelector("[data-panel-freshness]")?.textContent ?? null,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      small,
    };
  }, touch);
}

async function openPanel(page) {
  await page.locator('[data-gallery-corner] button[aria-label^="Provider status"]').click();
  await page.locator("[data-provider-status-panel]").waitFor();
  // The account's billing chips arrive with its Used for answer.
  await page.locator("[data-account-detail] [data-billing]").first().waitFor({ timeout: 3000 }).catch(() => undefined);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(450);
}

async function shoot(page, file, touch) {
  const box = await page.locator("[data-provider-status-panel]").boundingBox();
  // A desktop shot frames the corner and the panel; a phone shot is the whole screen.
  const clip =
    !touch && box
      ? { x: Math.max(0, box.x - 32), y: 0, width: Math.min(box.width + 64, 1280 - Math.max(0, box.x - 32)), height: Math.min(820, box.y + box.height + 32) }
      : undefined;
  await page.screenshot({ path: path.join(out, file), ...(clip ? { clip } : {}) });
}

async function run(set, label, theme, name, width, height, touch, pick = null) {
  const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await page.goto(url(set, theme), { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await openPanel(page);
  if (pick) {
    // Choose another account by its tile, as a person would; the strip scrolls it into view.
    await page.getByRole("tab", { name: pick[1] }).click();
    await page.waitForTimeout(400);
  }
  const file = `${label}${pick ? `-${pick[0]}` : ""}-${name}-${theme}.png`;
  await shoot(page, file, touch);
  console.log(JSON.stringify({ shot: file, ...(await measure(page, touch)), errors }));
  await context.close();
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    for (const [label, set] of SETS) await run(set, label, theme, name, width, height, touch);
  }
}
// The narrowest phone, where the pause has the least room.
await run("one", "one-paused", "light", "phone-320", 320, 640, true);
// The full set with an account in use, and the xAI sign-in counted by tokens, chosen by their tiles.
await run("full", "full-set", "light", "desktop", 1280, 820, false, ["chatgpt", /31% of 5h used/]);
await run("full", "full-set", "dark", "phone", 390, 844, true, ["xai", /tokens in the last 24 hours/]);

await browser.close();
await phoneBrowser.close();
