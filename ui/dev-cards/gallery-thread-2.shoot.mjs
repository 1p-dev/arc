/**
 * Shots and measurements of the thread-2 gallery (gallery-thread-2.tsx) at 1280 and 320 wide, light. Run vite from
 * `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3291 --strictPort`), copy the live check's records
 * beside the page (`cp .local/cards-shots/live-check/2026-10-08T09-33-55Z/card-records.json
 * ui/dev-cards/thread-2-cases.json`), then:
 *
 *   node ui/dev-cards/gallery-thread-2.shoot.mjs http://127.0.0.1:3291 .local/cards-shots/thread-2/after
 *
 * Per width: the head section (what heads the card, and its distance from the reply's text), the tabs section
 * (the card's height and the next line's place for every tab), and the two follow columns (where the reply and
 * the card sit before and after the card grows, from the page's per-frame record). Writes result.json and PNGs.
 * Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3291";
const out = path.resolve(process.argv[3] ?? ".local/cards-shots/thread-2/after");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

const SIZES = [
  ["desktop", 1280, 900],
  ["phone", 320, 700],
];
const page0 = (section, extra = "") => `${base}/dev-cards/gallery-thread-2.html?only=${section}${extra}`;

async function open(page, url) {
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
}

const result = { base, sizes: {} };
for (const [name, width, height] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const r = (result.sizes[name] = { errors });

  // Fault 1: the head.
  await open(page, page0("head"));
  await page.waitForSelector('[data-section="head"] [data-ui-cards="surface"]');
  await page.waitForTimeout(800);
  r.head = await page.evaluate(() => {
    const section = document.querySelector('[data-section="head"]');
    const mount = section.querySelector('[data-ui-cards="mount"]');
    const text = section.querySelector("[data-reply] > .prose");
    const head = mount.querySelector('[data-ui-cards="head"]');
    const title = head?.querySelector(".uc-head-title");
    const sub = head?.querySelector(".uc-head-sub");
    const first = mount.querySelector('[data-ui-cards="surface"]');
    const box = (el) => (el ? el.getBoundingClientRect() : null);
    const style = (el) => (el ? getComputedStyle(el) : null);
    return {
      frame: mount.getAttribute("data-frame"),
      title: title?.textContent ?? null,
      titleSize: style(title)?.fontSize ?? null,
      titleWeight: style(title)?.fontWeight ?? null,
      summary: sub?.textContent ?? null,
      summarySize: style(sub)?.fontSize ?? null,
      summaryColour: style(sub)?.color ?? null,
      headFromText: head ? Math.round(box(head).top - box(text).bottom) : null,
      mountFromText: Math.round(box(mount).top - box(text).bottom),
      titleToSummary: title && sub ? Math.round(box(sub).top - box(title).bottom) : null,
      headToCard: head ? Math.round(box(first).top - box(head).bottom) : null,
      leftEdge: Math.round(box(mount).left - box(text).left),
      mountShadow: style(mount).boxShadow,
    };
  });
  await page.locator('[data-section="head"]').screenshot({ path: path.join(out, `head-${name}.png`) });
  {
    const reply = page.locator('[data-section="head"] [data-reply]');
    const rect = await reply.boundingBox();
    await page.screenshot({ path: path.join(out, `head-${name}-top.png`), clip: { x: 0, y: Math.max(0, rect.y - 40), width, height: Math.min(520, height) } });
  }

  // Fault 3: the tabs.
  await open(page, page0("tabs"));
  await page.waitForSelector('[data-section="tabs"] [role="tab"]');
  await page.waitForTimeout(1500);
  const tabs = page.locator('[data-section="tabs"] [role="tab"]');
  const count = await tabs.count();
  r.tabs = [];
  for (let i = 0; i < count; i += 1) {
    await tabs.nth(i).click();
    await page.waitForTimeout(450);
    const m = await page.evaluate(() => {
      const section = document.querySelector('[data-section="tabs"]');
      const mount = section.querySelector('[data-ui-cards="mount"]');
      const after = section.querySelector("[data-after]");
      const chosen = section.querySelector('[role="tab"][aria-selected="true"]');
      const panel = section.querySelector('[role="tabpanel"]:not([hidden])');
      return {
        tab: chosen?.textContent ?? null,
        card: Math.round(mount.getBoundingClientRect().height),
        panel: Math.round(panel?.getBoundingClientRect().height ?? 0),
        nextLineY: Math.round(after.getBoundingClientRect().top + window.scrollY),
      };
    });
    r.tabs.push(m);
    if (i === 0 || i === 1) await page.locator('[data-section="tabs"]').screenshot({ path: path.join(out, `tabs-${name}-${i}.png`) });
  }
  const heights = r.tabs.map((t) => t.card);
  r.tabsSpread = Math.max(...heights) - Math.min(...heights);

  // Fault 2: the follow columns.
  for (const section of ["follow", "follow-short"]) {
    await page.setViewportSize({ width, height });
    await page.goto(page0(section, "&delay=1500"), { waitUntil: "domcontentloaded" });
    await page.waitForSelector("body[data-gallery-ready]");
    await page.waitForTimeout(5000);
    const frames = await page.evaluate(() => window.__frames ?? []);
    const placeholder = [...frames].reverse().find((f) => f.cardHeight !== null && f.cardHeight < 140) ?? null;
    const last = frames[frames.length - 1] ?? null;
    const grownAt = frames.findIndex((f) => placeholder && f.t > placeholder.t && f.cardHeight > 140);
    r[section] = {
      frames: frames.length,
      beforeGrowth: placeholder,
      firstGrownFrame: grownAt >= 0 ? frames[grownAt] : null,
      end: last,
      replyTopMoved: placeholder && last && placeholder.replyTop !== null && last.replyTop !== null ? last.replyTop - placeholder.replyTop : null,
      cardTopMoved: placeholder && last ? last.cardTop - placeholder.cardTop : null,
    };
    writeFileSync(path.join(out, `${section}-${name}-frames.json`), JSON.stringify(frames));
    await page.locator(`[data-section="${section}"] [data-follow-viewport]`).screenshot({ path: path.join(out, `${section}-${name}.png`) });
  }
  await context.close();
}
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 1));
