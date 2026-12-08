/**
 * Screenshots of the Add an account dialog (`gallery-add-account.html`), light and dark, at a desktop width and at
 * 390 px on a touch device: the chooser opened from the Accounts page's title button, a search, an API-key provider's
 * form, a sign-in provider's form, Image Models with its "Add an image provider" button and the dialog it opens on
 * Images, and the last step for a key added from there. Each shot logs what a person would notice: the dialog's size,
 * sideways scroll in the page or the dialog, page errors, and touch targets under 44 px on the phone. Run vite from
 * `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-add-account.shoot.mjs http://127.0.0.1:3434 /path/to/out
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
// A phone's coarse pointer and no hover, which the 44 px targets key on ([@media(pointer:coarse)]).
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 860, false],
  ["phone", 390, 844, true],
];
const url = (theme, query = "") => `${base}/dev-cards/gallery-add-account.html?theme=${theme}${query}`;
let failures = 0;

/** What a person would notice on screen. */
async function measure(page, touch) {
  return page.evaluate((touch) => {
    const dialog = document.querySelector("[data-add-account-dialog]");
    const small = [];
    if (touch && dialog) {
      for (const el of dialog.querySelectorAll('button, a[href], input, [role="tab"], [role="switch"]')) {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        const reach = el.querySelector("[data-shell-touch-reach]")?.getBoundingClientRect();
        const h = Math.max(box.height, reach?.height ?? 0);
        const w = Math.max(box.width, reach?.width ?? 0);
        if (Math.min(h, Math.max(w, 44)) < 44) small.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40)}: ${Math.round(w)}x${Math.round(h)}`);
      }
    }
    // A scroll container that scrolls sideways (a clipped or truncated line is not one).
    const scrollers = dialog
      ? [...dialog.querySelectorAll("*")].filter((el) => el.scrollWidth - el.clientWidth > 1 && ["auto", "scroll"].includes(getComputedStyle(el).overflowX))
      : [];
    const rect = dialog?.getBoundingClientRect();
    return {
      dialog: rect ? { width: Math.round(rect.width), height: Math.round(rect.height), top: Math.round(rect.top), left: Math.round(rect.left) } : null,
      layout: dialog?.getAttribute("data-add-account-layout") ?? null,
      step: dialog?.querySelector("[data-add-account-step]")?.getAttribute("data-add-account-step") ?? null,
      title: dialog?.querySelector("h2")?.textContent ?? null,
      cards: document.querySelectorAll("[data-provider-card]").length,
      chosenGroup: document.querySelector('[data-provider-group][aria-selected="true"]')?.getAttribute("data-provider-group") ?? null,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      // A tab strip scrolls sideways on purpose; anything else that does is a defect.
      sideways: scrollers.filter((el) => el.getAttribute("role") !== "tablist").map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}`),
      small,
      // How many lines each card's capability chips take: one on a desktop, wrapping neatly on a phone.
      capabilityLines: [...document.querySelectorAll("[data-provider-card] [data-provider-capabilities]")].map(
        (list) => new Set([...list.querySelectorAll("[data-capability]")].map((chip) => Math.round(chip.getBoundingClientRect().top))).size,
      ),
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
    const shoot = async (label) => {
      await settle(page);
      await page.screenshot({ path: path.join(out, `${tag}-${label}.png`) });
      const facts = await measure(page, touch);
      if (facts.pageOverflow > 0 || facts.sideways.length > 0 || facts.small.length > 0) failures += 1;
      console.log(JSON.stringify({ shot: `${tag}-${label}`, ...facts, errors: errors.splice(0) }));
    };

    try {
      // The Accounts page: its title button opens the chooser on every provider.
      await page.goto(url(theme), { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.getByRole("button", { name: "Add an account" }).first().click();
      await page.locator('[data-provider-card="elevenlabs"]').waitFor();
      await shoot("chooser");

      // A search: every group narrows, and the rail counts where the matches are.
      await page.getByRole("searchbox", { name: "Search providers" }).fill("voice");
      await shoot("search");

      // A router whose address the operator enters: CLIProxyAPI is offered like any other card.
      await page.getByRole("searchbox", { name: "Search providers" }).fill("cliproxy");
      await page.locator('[data-provider-card="cliproxy"]').waitFor();
      await shoot("search-router");

      // An API-key provider's form, beside what it brings.
      await page.getByRole("searchbox", { name: "Search providers" }).fill("");
      await page.locator('[data-provider-card="openai-api"]').click();
      await page.getByRole("button", { name: "Save provider" }).waitFor();
      await shoot("api-key");
      // The end of "About <provider>", where what it can do closes the panel.
      await page.evaluate(() => {
        document.querySelector("[data-connect-aside] > div > :last-child")?.scrollIntoView({ block: "end" });
      });
      await shoot("api-key-end");

      // A sign-in provider: the sign-in starts, waiting for the data terms tick.
      await page.locator("[data-add-account-back]").click();
      await page.locator('[data-provider-card="claude-code"]').click();
      await page.getByRole("heading", { name: "Connect Claude Subscription" }).waitFor();
      await page.getByPlaceholder("Paste code here").waitFor();
      await shoot("sign-in");

      // Image Models: its button under the list opens the same dialog, on Images.
      await page.goto(url(theme, "&page=images"), { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      const add = page.getByRole("button", { name: "Add an image provider" });
      await add.scrollIntoViewIfNeeded();
      await shoot("image-models");
      await add.click();
      await page.locator('[data-provider-card="fal"]').waitFor();
      await shoot("image-models-dialog");

      // The last step for a key added from Image Models: making images leads.
      await page.goto(url(theme, "&page=images&step=used-for"), { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.locator("[data-last-step] [role='switch']").first().waitFor();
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
