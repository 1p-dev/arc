/**
 * Shots of the thread layout gallery (gallery-thread-layout.tsx). Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3441 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-thread-layout.shoot.mjs http://127.0.0.1:3441 <out dir> <label>
 *
 * It writes `<label>-<mode>-<theme>-<view>.png` for compact and hide, the theme(s) in `THEMES` (default `light`), a
 * desktop page (1280 wide) and a phone (390 wide), and, per shot, counts what the thread drew: the footers, the rows
 * with a footer and nothing else (`data-reply-steps-only`) and the team-chat lines or markers, so what the pictures show
 * can be read as numbers, and, for the chip, its box, its footer's box and the height of the message with and without it
 * (it is out of the flow, so they are the same). `SHOTS=mode:theme:view,...` takes only some; `OPEN=1` also opens the
 * team-chat chip first (`-open` shots); `THREAD=solo` shoots the chat with nobody but the operator and the agent (no
 * chip: `WAIT=[data-message-id]` waits for a message instead); the names left out are counted as `names`. The browser is Playwright's own Chromium (`npx playwright install chromium`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3441";
const out = path.resolve(process.argv[3] ?? "thread-layout-shots");
const label = process.argv[4] ?? "shot";
const extra = new URLSearchParams(process.argv[5] ?? "");
mkdirSync(out, { recursive: true });

const VIEWS = {
  page: { viewport: { width: 1280, height: 780 } },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};
// The dev server proxies generated avatars to a runtime that is not here: a plain disc stands in for each.
const AVATAR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#d9d4cc"/></svg>';
// The runner has no Inter and no network, and its `sans-serif` is a monospace face: the chrome falls back to these.
const SANS = '* { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; } .font-mono, .font-mono * { font-family: "DejaVu Sans Mono", "Liberation Mono", monospace !important; }';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const result = { base, label, at: new Date().toISOString(), counts: {}, consoleErrors: [] };

async function shoot(mode, theme, view, open, expandLog = false) {
  const context = await browser.newContext({ ...VIEWS[view], colorScheme: theme });
  await context.route("**/__avatars__/**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: AVATAR }));
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const page = await context.newPage();
  page.on("pageerror", (error) => result.consoleErrors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") result.consoleErrors.push(message.text().slice(0, 300));
  });
  const query = new URLSearchParams({ mode, theme, ...(process.env.THREAD ? { thread: process.env.THREAD } : {}), ...Object.fromEntries(extra) });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-thread-layout.html?${query}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.addStyleTag({ content: SANS });
  await page.waitForSelector(process.env.WAIT ?? "[data-team-chat-run]", { timeout: 60_000 });
  await sleep(900);
  if (open) {
    await page.locator("[data-team-chat-run]").first().click();
    await sleep(700);
  }
  if (expandLog) {
    const toggle = page.locator('[data-reply-steps-only] button[aria-controls]').first();
    if ((await toggle.count()) > 0) {
      await toggle.click();
      await sleep(700);
    }
  }
  const key = `${mode}-${theme}-${view}${open ? "-open" : ""}${expandLog ? "-log" : ""}`;
  result.counts[key] = await page.evaluate(() => ({
    footers: document.querySelectorAll("[data-progress-slot]").length,
    footerOnlyRows: document.querySelectorAll("[data-reply-steps-only]").length,
    teamChatLines: document.querySelectorAll("[data-team-chat-run]").length,
    noticeStrips: [...document.querySelectorAll("[data-notice]")].map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()),
    reminderHeader: document.querySelector("[data-progress-log-reminders]")?.textContent?.trim() ?? null,
    reminderRows: [...document.querySelectorAll("[data-turn-log-reminder]")].map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()),
    lineLabels: [...document.querySelectorAll("[data-team-chat-run]")].map((el) => el.getAttribute("aria-label")),
    footerTexts: [...document.querySelectorAll("[data-progress-slot]")].map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()),
    // The names over messages: the operator's and the agent's. Each is a link or a bold line of text.
    names: [...document.querySelectorAll("button[title^='Open '][title$=\"'s page\"], .text-xs.font-semibold")].map((el) => (el.textContent ?? "").trim()).filter(Boolean),
  }));
  const rect = (r) => (r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null);
  const box = async (selector) => rect(await page.locator(selector).first().boundingBox().catch(() => null));
  result.counts[key].chip = await box("[data-team-chat-chip]");
  result.counts[key].footer = await box("[data-progress-slot]");
  result.counts[key].heights = await page.evaluate(() => {
    const slot = document.querySelector("[data-team-chat-chip-slot]");
    const host = slot?.closest("[data-progress-slot]")?.parentElement;
    if (!slot || !host) return null;
    const withChip = host.getBoundingClientRect().height;
    slot.style.display = "none";
    const without = host.getBoundingClientRect().height;
    slot.style.display = "";
    return { withChip, without };
  });
  await page.screenshot({ path: path.join(out, `${label}-${key}.png`) });
  await context.close();
}

const themes = (process.env.THEMES ?? "light").split(",");
const wanted = process.env.SHOTS
  ? process.env.SHOTS.split(",").map((item) => item.split(":"))
  : ["compact", "hide"].flatMap((mode) => themes.flatMap((theme) => ["page", "phone"].map((view) => [mode, theme, view])));
for (const [mode, theme, view] of wanted) {
  await shoot(mode, theme, view, false, false);
  if (process.env.OPEN === "1") await shoot(mode, theme, view, true, false);
  if (process.env.EXPAND_LOG === "1") await shoot(mode, theme, view, false, true);
}
await browser.close();
writeFileSync(path.join(out, `${label}-result.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
