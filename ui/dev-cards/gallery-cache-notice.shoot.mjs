/**
 * The end-of-chat cache line (A-1126-39) in a real browser, on the shell gallery's chat page (the real Thread over the
 * stand-in gateway, `gallery-shell-gateway.ts`, whose `cache=` parameter sets the chat's compaction read): the
 * summarising countdown and summarised where idle is at work, and where it is off the cold countdown, the last two
 * minutes in seconds and gone quiet with New chat; the Help sidebar's lines, with no links. Each state is checked and shot;
 * typing hides the line and an emptied box brings it back; "Change this" opens Chat settings at the idle setting,
 * marked. A chat under 200k tokens at the countdown's moment shows no line (Frank, 26 Nov 2026 23:39). The line's mark
 * is in the avatar column on a desktop and an accent edge on a phone (23:48), and its arrival is sampled frame by frame
 * (its room's height, its opacity and its rise) and shot mid-move and at rest. Run vite from `ui/` first, then:
 *
 *   node dev-cards/gallery-cache-notice.shoot.mjs http://127.0.0.1:3441 <out-dir>
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const [base, out] = process.argv.slice(2);
if (!base || !out) throw new Error("usage: gallery-cache-notice.shoot.mjs <base-url> <out-dir>");
mkdirSync(out, { recursive: true });

const QUIET = "This chat has gone quiet, so your next message will take a little longer and cost more. A new chat is cheaper.";
const SUMMARISED = "Earlier messages were summarised while you were away, so your next reply is quick and cheap.";
// A-1127-03: where idle summarising is at work, the line says it will summarise; where it is off, the cold line.
const CASES = [
  { cache: "summarising", kind: "summarising", text: /In (10m|9m), earlier messages will be summarised to keep this chat quick and cheap\./ },
  { cache: "summarised", kind: "summarised", text: SUMMARISED },
  { cache: "countdown", kind: "countdown", text: "This chat goes quiet in 5m" },
  // Read once the arrival has played, so a second or two may have gone.
  { cache: "seconds", kind: "countdown", text: /This chat goes quiet in 1m(30|29|28)s/ },
  { cache: "quiet", kind: "quiet", text: QUIET, newChat: true },
];

const browser = await chromium.launch();
let failed = false;
const errors = [];
const check = (ok, what) => {
  if (!ok) {
    failed = true;
    console.log(`FAIL ${what}`);
  }
};

for (const viewport of [{ name: "desktop", width: 1280, height: 860 }, { name: "phone", width: 390, height: 844 }]) {
  for (const c of CASES) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.name === "phone" ? 2 : 1 });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(`${viewport.name}/${c.cache}: ${error.message}`));
    // Samples the line's arrival each frame for 400 ms from the moment it is drawn.
    await page.addInitScript(() => {
      const samples = [];
      window.__cacheArrival = samples;
      const watch = () => {
        const p = document.querySelector("[data-cache-notice]");
        if (!p) return requestAnimationFrame(watch);
        const room = p.closest("[data-cache-notice-room]");
        const t0 = performance.now();
        const step = () => {
          const t = Math.round(performance.now() - t0);
          const style = getComputedStyle(p);
          samples.push([t, room ? Math.round(room.getBoundingClientRect().height) : -1, Number(Number(style.opacity).toFixed(2)), style.transform]);
          if (t < 400) requestAnimationFrame(step);
        };
        step();
      };
      requestAnimationFrame(watch);
    });
    try {
      await page.goto(`${base}/dev-cards/gallery-shell.html?page=chat&cache=${c.cache}`, { waitUntil: "load", timeout: 60_000 });
      const line = page.locator("[data-cache-notice]");
      await line.waitFor({ timeout: 20_000 });
      if (c.cache === "summarising") await page.screenshot({ path: path.join(out, `cache-notice-arriving-${viewport.name}.png`) });
      await page.waitForTimeout(450);
      const arrival = await page.evaluate(() => window.__cacheArrival);
      console.log(`ARRIVAL ${viewport.name}/${c.cache} ${JSON.stringify(arrival.filter((_, i, all) => i % 3 === 0 || i === all.length - 1))}`);
      // The room only grows, to the line's height at rest: no jump at the end.
      const heights = arrival.map(([, h]) => h);
      const rest = await line.evaluate((el) => Math.round(el.closest("[data-cache-notice-room]").getBoundingClientRect().height));
      check(heights.every((h, i) => i === 0 || h >= heights[i - 1]) && Math.max(...heights) <= rest + 1, `${viewport.name}/${c.cache}: the room jumped ${JSON.stringify(heights)} rest ${rest}`);
      const facts = await line.evaluate((el) => ({
        kind: el.getAttribute("data-cache-notice"),
        text: el.textContent,
        links: [...el.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]),
        mark: (() => {
          const icon = el.querySelector('[data-cache-notice-icon="gutter"]');
          const shown = icon && getComputedStyle(icon).display !== "none";
          return {
            icon: shown ? Math.round(icon.getBoundingClientRect().left) : null,
            edge: getComputedStyle(el).borderLeftWidth,
            textLeft: Math.round(el.getBoundingClientRect().left),
          };
        })(),
      }));
      console.log(`CASE ${viewport.name}/${c.cache} ${JSON.stringify(facts)}`);
      check(facts.kind === c.kind, `${viewport.name}/${c.cache}: kind ${facts.kind}`);
      check(c.text instanceof RegExp ? c.text.test(facts.text ?? "") : facts.text?.includes(c.text), `${viewport.name}/${c.cache}: text ${facts.text}`);
      check(facts.links.some(([name, href]) => name === "Change this" && href?.includes("settings=compaction/settings/idle")), `${viewport.name}/${c.cache}: no Change this link`);
      check(!!c.newChat === facts.links.some(([name]) => name === "New chat"), `${viewport.name}/${c.cache}: New chat link`);
      // A desktop: the mark in the avatar column (32 px wide, 12 px before the words, as an avatar), no edge. A phone:
      // no column, the accent edge.
      if (viewport.name === "desktop") check(facts.mark.icon === facts.mark.textLeft - 44 && facts.mark.edge === "0px", `${viewport.name}/${c.cache}: mark ${JSON.stringify(facts.mark)}`);
      else check(facts.mark.icon === null && facts.mark.edge === "2px", `${viewport.name}/${c.cache}: mark ${JSON.stringify(facts.mark)}`);
      await line.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(out, `cache-notice-${c.cache}-${viewport.name}.png`) });
      // Typing hides it; an emptied box brings it back.
      const box = page.getByRole("textbox").last();
      await box.click();
      await page.keyboard.type("hello");
      await page.waitForTimeout(300);
      check((await line.count()) === 0, `${viewport.name}/${c.cache}: still shown while typing`);
      await page.keyboard.press("Control+A");
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(300);
      check((await line.count()) === 1, `${viewport.name}/${c.cache}: not back once the box is empty`);
      if (c.cache === "summarised" && viewport.name === "desktop") {
        await page.getByRole("link", { name: "Change this" }).click();
        const idle = page.getByRole("dialog").locator('[data-settings-item="idle"]');
        await idle.waitFor({ timeout: 15_000 });
        await page.waitForTimeout(400);
        const marked = await idle.evaluate((el) => el.hasAttribute("data-settings-item-target"));
        check(marked, "Change this: the idle setting is not marked");
        await page.screenshot({ path: path.join(out, "cache-notice-change-this-desktop.png") });
      }
    } catch (error) {
      failed = true;
      console.log(`FAIL ${viewport.name}/${c.cache}: ${String(error.message).split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }
  // No line: the cold countdown's moment on a chat of 120k tokens (only a chat of 200k or more is warned), and a chat
  // where idle is at work but under its threshold, so nothing will happen.
  for (const cache of ["small", "under"]) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.name === "phone" ? 2 : 1 });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(`${viewport.name}/${cache}: ${error.message}`));
    try {
      await page.goto(`${base}/dev-cards/gallery-shell.html?page=chat&cache=${cache}`, { waitUntil: "load", timeout: 60_000 });
      await page.getByRole("textbox").last().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(3000);
      const shown = await page.locator("[data-cache-notice]").count();
      console.log(`CASE ${viewport.name}/${cache} ${JSON.stringify({ shown })}`);
      check(shown === 0, `${viewport.name}/${cache}: a line where none belongs`);
      if (cache === "small") await page.screenshot({ path: path.join(out, `cache-notice-small-${viewport.name}.png`) });
    } catch (error) {
      failed = true;
      console.log(`FAIL ${viewport.name}/${cache}: ${String(error.message).split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }
}

// The Help sidebar (the chat settings gallery's real SiteAssistPanel, `?help=1`): its lines, with no links.
for (const cache of ["summarising", "summarised"]) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`sidebar/${cache}: ${error.message}`));
  try {
    await page.goto(`${base}/dev-cards/gallery-chat-settings.html?help=1&cache=${cache}`, { waitUntil: "load", timeout: 60_000 });
    const line = page.locator("[data-site-assist-panel] [data-cache-notice]");
    await line.waitFor({ timeout: 20_000 });
    await page.waitForTimeout(450);
    const facts = await line.evaluate((el) => ({
      kind: el.getAttribute("data-cache-notice"),
      text: el.textContent,
      links: el.querySelectorAll("a").length,
    }));
    console.log(`CASE sidebar/${cache} ${JSON.stringify(facts)}`);
    check(facts.kind === cache, `sidebar/${cache}: kind ${facts.kind}`);
    check(facts.links === 0, `sidebar/${cache}: ${facts.links} links in the sidebar`);
    await line.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(out, `cache-notice-sidebar-${cache}.png`) });
  } catch (error) {
    failed = true;
    console.log(`FAIL sidebar/${cache}: ${String(error.message).split("\n")[0]}`);
  } finally {
    await context.close();
  }
}


await browser.close();
console.log(errors.length ? `errors:\n${errors.join("\n")}` : "no page errors");
process.exit(failed || errors.length ? 1 : 0);
