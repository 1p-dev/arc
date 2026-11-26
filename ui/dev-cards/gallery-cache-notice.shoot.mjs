/**
 * The end-of-chat cache line (A-1126-39) in a real browser, on the shell gallery's chat page (the real Thread over the
 * stand-in gateway, `gallery-shell-gateway.ts`, whose `cache=` parameter sets the chat's compaction read): the
 * countdown, the last two minutes in seconds, gone quiet with New chat, and tidied up. Each state is checked and shot;
 * typing hides the line and an emptied box brings it back; "Change this" opens Chat settings at the idle setting,
 * marked. A chat under 200k tokens at the countdown's moment shows no line (Frank, 26 Nov 2026 23:39). Run vite from `ui/` first, then:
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
const CASES = [
  { cache: "countdown", kind: "countdown", text: "This chat goes quiet in 5m" },
  { cache: "seconds", kind: "countdown", text: "This chat goes quiet in 1m30s" },
  { cache: "quiet", kind: "quiet", text: QUIET, newChat: true },
  { cache: "tidied", kind: "tidied", text: "This chat was tidied up while you were away, so your next message is quick and cheap." },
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
    try {
      await page.goto(`${base}/dev-cards/gallery-shell.html?page=chat&cache=${c.cache}`, { waitUntil: "load", timeout: 60_000 });
      const line = page.locator("[data-cache-notice]");
      await line.waitFor({ timeout: 20_000 });
      const facts = await line.evaluate((el) => ({
        kind: el.getAttribute("data-cache-notice"),
        text: el.textContent,
        links: [...el.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]),
      }));
      console.log(`CASE ${viewport.name}/${c.cache} ${JSON.stringify(facts)}`);
      check(facts.kind === c.kind, `${viewport.name}/${c.cache}: kind ${facts.kind}`);
      check(facts.text?.includes(c.text), `${viewport.name}/${c.cache}: text ${facts.text}`);
      check(facts.links.some(([name, href]) => name === "Change this" && href?.includes("settings=compaction/settings/idle")), `${viewport.name}/${c.cache}: no Change this link`);
      check(!!c.newChat === facts.links.some(([name]) => name === "New chat"), `${viewport.name}/${c.cache}: New chat link`);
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
      if (c.cache === "quiet" && viewport.name === "desktop") {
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
  // The countdown's moment on a chat of 120k tokens: no line, since only a chat of 200k or more is warned.
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.name === "phone" ? 2 : 1 });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${viewport.name}/small: ${error.message}`));
  try {
    await page.goto(`${base}/dev-cards/gallery-shell.html?page=chat&cache=small`, { waitUntil: "load", timeout: 60_000 });
    await page.getByRole("textbox").last().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(3000);
    const shown = await page.locator("[data-cache-notice]").count();
    console.log(`CASE ${viewport.name}/small ${JSON.stringify({ shown })}`);
    check(shown === 0, `${viewport.name}/small: a line on a chat under 200k tokens`);
    await page.screenshot({ path: path.join(out, `cache-notice-small-${viewport.name}.png`) });
  } catch (error) {
    failed = true;
    console.log(`FAIL ${viewport.name}/small: ${String(error.message).split("\n")[0]}`);
  } finally {
    await context.close();
  }
}

await browser.close();
console.log(errors.length ? `errors:\n${errors.join("\n")}` : "no page errors");
process.exit(failed || errors.length ? 1 : 0);
