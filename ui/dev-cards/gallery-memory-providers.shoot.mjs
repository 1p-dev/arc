/**
 * Screenshots of memory providers (`gallery-memory-providers.html`), light and dark, at a desktop width and at 390 px
 * on a touch device: the Accounts page's Memory group, connecting a memory from the Fold account, the Memories page
 * with its connected memories, its "Add a memory provider" button and the dialog it opens on Memory, Fold's connect
 * step, and the last step of adding Fold. Each shot logs sideways scroll, page errors and touch targets under 44 px on
 * the phone. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-memory-providers.shoot.mjs http://127.0.0.1:3434 /path/to/out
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
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 860, false],
  ["phone", 390, 844, true],
];
const url = (theme, query = "") => `${base}/dev-cards/gallery-memory-providers.html?theme=${theme}${query}`;
let failures = 0;

/** What a person would notice: sideways scroll, and touch targets under 44 px in what is on top. */
async function measure(page, touch) {
  return page.evaluate((touch) => {
    const top = document.querySelector('[role="dialog"]') ?? document.querySelector("[data-memory-accounts], [data-connected-memories]")?.parentElement ?? document.body;
    const small = [];
    if (touch) {
      for (const el of top.querySelectorAll('button, a[href], input, [role="radio"], [role="checkbox"], [role="switch"], [role="tab"]')) {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        // A control inside a 44 px label row is reached through its row.
        const row = el.closest("label")?.getBoundingClientRect();
        const h = Math.max(box.height, row?.height ?? 0);
        if (h < 44 && !el.closest("p")) small.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40)}: ${Math.round(box.width)}x${Math.round(h)}`);
      }
    }
    const scrollers = [...top.querySelectorAll("*")].filter(
      (el) => el.scrollWidth - el.clientWidth > 1 && ["auto", "scroll"].includes(getComputedStyle(el).overflowX) && el.getAttribute("role") !== "tablist",
    );
    return {
      dialog: document.querySelector('[role="dialog"] h2')?.textContent ?? null,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      sideways: scrollers.map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}`),
      small,
    };
  }, touch);
}

async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(450);
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({
      viewport: { width, height },
      hasTouch: touch,
      isMobile: touch,
      colorScheme: theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;
    const shoot = async (label, fullPage = false) => {
      await settle(page);
      await page.screenshot({ path: path.join(out, `${tag}-${label}.png`), fullPage });
      const facts = await measure(page, touch);
      if (facts.pageOverflow > 0 || facts.sideways.length > 0) failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-${label}`, ...facts, errors: errors.splice(0) }));
    };

    try {
      // The Accounts page's Memory group.
      await page.goto(url(theme), { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.locator("[data-memory-account='fold-cloud:a1']").waitFor();
      await shoot("accounts-memory", true);

      // Connect a memory from the Fold account.
      await page.locator("[data-memory-account='fold-cloud:a1']").getByRole("button", { name: "Connect a memory" }).click();
      await page.getByRole("radio", { name: /Launch notes/ }).waitFor();
      await page.getByRole("radio", { name: /Launch notes/ }).click();
      await shoot("connect-memory");
      await page.keyboard.press("Escape");

      // Switching the paying account on asks once.
      await page.locator("[data-memory-account='fold-cloud:a1'] [role='switch']").click();
      await page.getByRole("alertdialog").waitFor();
      await shoot("use-automatically");
      await page.keyboard.press("Escape");

      // The Memories page: its Memory Spaces, then the memories connected from accounts.
      await page.goto(url(theme, "&page=memories"), { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.locator("[data-connected-memory]").first().waitFor();
      await page.locator("[data-connected-memories]").scrollIntoViewIfNeeded();
      await shoot("memories");
      await shoot("memories-full", true);

      // "Add a memory provider" opens the dialog on Memory.
      await page.getByRole("button", { name: "Add a memory provider" }).click();
      await page.locator('[data-provider-card="memory:fold-cloud"]').waitFor();
      await shoot("add-memory-provider");

      // Fold's connect step.
      await page.locator('[data-provider-card="memory:fold-cloud"]').click();
      await page.getByLabel("Query address").fill("https://query.fold.example.com");
      await page.getByLabel("Personal access token").fill("fold-pat-example");
      await shoot("connect-fold");

      // The last step of adding Fold.
      await page.goto(url(theme, "&page=last-step"), { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.locator("[data-memory-last-step]").getByRole("button", { name: "Use automatically" }).waitFor();
      await shoot("last-step");
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-failed`, error: String(error), errors }));
      await page.screenshot({ path: path.join(out, `${tag}-failed.png`) }).catch(() => {});
    }
    await context.close();
  }
}

await browser.close();
await phoneBrowser.close();
console.log(JSON.stringify({ failures }));
