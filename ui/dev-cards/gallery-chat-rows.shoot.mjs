/**
 * Shots of a chat's two-line row in every state (gallery-chat-rows.html), at the list's default width of 320, its
 * narrowest and widest (220 and 420) and a phone's 288 beside the app rail, light and dark, twice the size. Exits 1 when a
 * row isn't 56px, a time or a mark is cut or leaves its row, or a reply beside a name has no room.
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3474 --strictPort --host 127.0.0.1
 *   node dev-cards/gallery-chat-rows.shoot.mjs http://127.0.0.1:3474 <out>
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3474";
const out = path.resolve(process.argv[3] ?? "shots");
mkdirSync(out, { recursive: true });
const failures = [];

/** Runs in the page: what is wrong with each row. */
function faults() {
  return [...document.querySelectorAll("[data-sidebar-navigation-row]")].flatMap((row) => {
    const name = row.querySelector("button").title;
    const box = row.getBoundingClientRect();
    const found = box.height === 56 ? [] : [`${name}: ${box.height}px tall`];
    for (const part of row.querySelectorAll("[data-sidebar-chat-time], [data-sidebar-chat-needs-you], [data-sidebar-chat-unread-badge], [data-sidebar-chat-agent-count]")) {
      const r = part.getBoundingClientRect();
      if (r.right > box.right || r.left < box.left || part.scrollWidth > Math.ceil(r.width)) found.push(`${name}: "${part.textContent}" is cut`);
    }
    const reply = row.querySelector("[data-sidebar-chat-last-reply]");
    if (reply && reply.getBoundingClientRect().width < 40) found.push(`${name}: no room for the reply`);
    return found;
  });
}

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
try {
  for (const width of [220, 288, 320, 420]) {
    for (const theme of ["light", "dark"]) {
      const name = `chat-rows-${width}-${theme}`;
      const context = await browser.newContext({ viewport: { width: 440, height: 960 }, deviceScaleFactor: 2, locale: "en-GB", timezoneId: "UTC" });
      try {
        await context.clock.setFixedTime(new Date("2026-12-23T15:00:00Z"));
        const page = await context.newPage();
        page.on("pageerror", (error) => failures.push(`${name}: ${error.message}`));
        await page.goto(`${base}/dev-cards/gallery-chat-rows.html?theme=${theme}&width=${width}`, { waitUntil: "load", timeout: 180_000 });
        const list = page.locator("[data-chat-rows]");
        await list.waitFor();
        await page.evaluate(() => document.fonts.ready);
        await list.screenshot({ path: path.join(out, `${name}.png`) });
        failures.push(...(await page.evaluate(faults)).map((fault) => `${name}: ${fault}`));
        console.log(`SHOT ${name}`);
      } catch (error) {
        failures.push(`${name}: ${String(error).split("\n")[0]}`);
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
}
for (const failure of failures) console.log(`FAILED ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
