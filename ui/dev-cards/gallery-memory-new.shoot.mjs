/**
 * Screenshots of the Memories page's New and the chat it opens (`gallery-project-lists.html?page=memories&accounts=on`, and
 * `gallery-kickoff-chat.tsx` at `/chat/*`), light and dark, at a desktop width and at 390 px on a touch device: the page
 * with its header row, and the chat as New leaves the operator in it, with the request already sent and the
 * `memory-system` skill's first question under it. Each shot logs what a person would notice: sideways scroll, page
 * errors, the route the router is on and the kickoff the chat was given. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-memory-new.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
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
// A phone's coarse pointer and no hover.
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
let failures = 0;

/** The first load of a gallery page can make vite optimise dependencies and reload: one more try. */
async function go(page, url) {
  try {
    await page.goto(url, { waitUntil: "networkidle" });
  } catch {
    await page.waitForTimeout(1500);
    await page.goto(url, { waitUntil: "networkidle" });
  }
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    // The dev server has no avatar service: a plain tile stands in, so no shot shows a broken image.
    await page.route("**/__avatars__/**", (route) =>
      route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#b8b2a8"/></svg>' }));
    page.on("pageerror", (error) => errors.push(String(error)));
    // A console line for a failed request does not say which one: name the distinct paths instead.
    const failed = new Set();
    page.on("response", (response) => response.status() >= 400 && failed.add(`${response.status()} ${new URL(response.url()).pathname}`));
    page.on("console", (message) => message.type() === "error" && !message.text().startsWith("Failed to load resource") && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    const shoot = async (label) => {
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(450);
      await page.screenshot({ path: path.join(out, `new-${tag}-${label}.png`) });
      const facts = await page.evaluate(() => ({
        route: document.querySelector("[data-gallery-path]")?.textContent,
        kickoff: document.querySelector("[data-gallery-kickoff]")?.getAttribute("data-gallery-kickoff") ?? null,
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        assigned: window.galleryAssigned ?? [],
      }));
      if (facts.pageOverflow > 0 || errors.length > 0) failures += 1;
      console.log(JSON.stringify({ shot: `new-${tag}-${label}`, ...facts, errors: errors.splice(0), failedRequests: [...failed].slice(0, 12) }));
    };
    try {
      await go(page, `${base}/dev-cards/gallery-project-lists.html?page=memories&accounts=on&theme=${theme}`);
      await page.getByText("Launch notes").first().waitFor();
      await shoot("page");

      await page.getByRole("button", { name: "New", exact: true }).click();
      await page.getByText("What would you like to remember in it?").waitFor();
      await shoot("chat");
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ shot: `new-${tag}-failed`, error: String(error), errors }));
      await page.screenshot({ path: path.join(out, `new-${tag}-failed.png`) }).catch(() => {});
    }
    await context.close();
  }
}
await browser.close();
await phoneBrowser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures > 0 ? 1 : 0);
