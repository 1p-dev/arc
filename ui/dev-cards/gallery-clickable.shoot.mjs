/**
 * Shots and checks for lane cards-clickable (ruling 74: a card about one thing with a page opens it).
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-recipe-cases.mts
 *   cd ui && VITE_NO_HTTPS=1 npx vite --port 3398 --strictPort --host 127.0.0.1
 *   node ui/dev-cards/gallery-clickable.shoot.mjs --recipes http://127.0.0.1:3398 <out> [--cases <url>]
 *   node ui/dev-cards/gallery-clickable.shoot.mjs --gallery http://127.0.0.1:3398 <out>
 *
 * `--recipes`: the recipes a page now opens from (products, accommodation, deck) through gallery-recipes.html, at
 * 1280 and 390, light and dark, at rest (the mount; for the deck also its opened front card), so the shots before and
 * after the lane can be compared pixel for pixel: nothing may move. `--gallery`: gallery-clickable.html at the same
 * sizes, at rest, with the pointer over a card and with the keyboard's focus on one, and what each press opened (the
 * card's body, its picture, its inner link, a card in a choice, Enter on the card), written to result.json. Chrome is
 * the keyring-free launch (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const mode = process.argv.includes("--gallery") ? "gallery" : "recipes";
const valued = new Set(["--widths", "--themes", "--cases", "--only"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = positional[0] ?? "http://127.0.0.1:3398";
const out = path.resolve(positional[1] ?? ".local/cards-shots/clickable/shots");
const widths = arg("--widths", "1280,390").split(",").map(Number);
const themes = arg("--themes", "light,dark").split(",");
const cases = arg("--cases", "");
const only = arg("--only", "products,accommodation,deck");
const chrome = process.env.CARDS_CHROME ?? "/home/operator/.local/opt/google-chrome/opt/google/chrome/chrome";
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

/** Every picture in the page loaded, retried twice when a maker's CDN drops one, so two shots of the same card compare. */
async function pictures(page) {
  await page.evaluate(async () => {
    const settle = (img) => (img.complete && img.naturalWidth > 0 ? null : new Promise((res) => { img.onload = img.onerror = res; setTimeout(res, 15000); }));
    for (const img of document.querySelectorAll("img")) img.loading = "eager";
    for (let attempt = 0; attempt < 3; attempt++) {
      const missing = [...document.querySelectorAll("img")].filter((img) => !(img.complete && img.naturalWidth > 0));
      if (!missing.length) break;
      if (attempt > 0) for (const img of missing) img.src = `${img.src.split("#")[0]}#retry${attempt}`;
      await Promise.all(missing.map(settle));
    }
  });
  await sleep(300);
}

/** What a press opened: a new page (https in a new tab), the page's own address (a path in Easy), the viewer, or nothing. */
async function press(context, page, locator, how = "click") {
  const before = page.url();
  const popup = context.waitForEvent("page", { timeout: 1500 }).catch(() => null);
  if (how === "click") await locator.click();
  else {
    await locator.focus();
    await page.keyboard.press("Enter");
  }
  const opened = await popup;
  await sleep(250);
  const viewer = await page.locator(".uc-lightbox").count();
  const record = { newTab: opened ? opened.url() : null, opener: opened ? await opened.evaluate(() => window.opener === null ? "none" : "kept").catch(() => "unknown") : null, sameTab: page.url() !== before ? page.url() : null, viewer: viewer > 0 };
  if (opened) await opened.close();
  if (viewer > 0) {
    await page.keyboard.press("Escape");
    await sleep(300);
  }
  if (record.sameTab) {
    await page.goBack();
    await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60000 });
    await pictures(page);
  }
  return record;
}

const result = {};
for (const theme of themes) {
  for (const width of widths) {
    const key = `${theme}-${width}`;
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
    const page = await context.newPage();
    result[key] = {};
    if (mode === "recipes") {
      await page.goto(`${base}/dev-cards/gallery-recipes.html?theme=${theme}&only=${only}${cases ? `&cases=${encodeURIComponent(cases)}` : ""}`, { waitUntil: "domcontentloaded", timeout: 120000 });
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60000 });
      await pictures(page);
      for (const id of only.split(",")) {
        const mount = page.locator(`[data-section="${id}"] [data-ui-cards="mount"]`);
        await mount.scrollIntoViewIfNeeded();
        await mount.screenshot({ path: path.join(out, `${id}-${key}.png`) });
        result[key][id] = await mount.evaluate((el) => ({ h: el.getBoundingClientRect().height, links: [...el.querySelectorAll("a")].map((a) => a.className) }));
        if (id === "deck") {
          // The opened front card (ruling 54), where a face's own link is live.
          await mount.locator(".uc-deck").click();
          await sleep(500);
          const front = page.locator(".uc-fan-card").last();
          await front.focus();
          await page.keyboard.press("Enter");
          await sleep(600);
          await pictures(page);
          await page.locator('.uc-fan-card[aria-pressed="true"]').screenshot({ path: path.join(out, `deck-opened-${key}.png`) });
          await page.keyboard.press("Escape");
          await page.keyboard.press("Escape");
          await sleep(500);
        }
      }
    } else {
      await page.goto(`${base}/dev-cards/gallery-clickable.html?theme=${theme}`, { waitUntil: "domcontentloaded", timeout: 120000 });
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60000 });
      await pictures(page);
      for (const section of await page.locator("[data-section]").all()) {
        const id = await section.getAttribute("data-section");
        await section.scrollIntoViewIfNeeded();
        await section.screenshot({ path: path.join(out, `${id}-${key}.png`) });
      }
      // The pointer over the first product (the surface's own lift), then the keyboard's focus on it (the ring).
      const product = page.locator('[data-section="products"] [data-view="Card"]:has(> a.uc-card-link)').first();
      await product.hover({ position: { x: 40, y: 260 } });
      await sleep(250);
      await page.locator('[data-section="products"]').screenshot({ path: path.join(out, `products-hover-${key}.png`) });
      result[key].cursor = await product.evaluate((el) => getComputedStyle(el).cursor);
      result[key].hoverShadow = await product.evaluate((el) => getComputedStyle(el).boxShadow);
      await page.mouse.move(0, 0);
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await page.keyboard.press("Tab");
      let guard = 0;
      while (guard++ < 40 && !(await page.evaluate(() => document.activeElement?.classList.contains("uc-card-link")))) await page.keyboard.press("Tab");
      await sleep(150);
      result[key].focused = await page.evaluate(() => ({ name: document.activeElement?.getAttribute("aria-label"), href: document.activeElement?.getAttribute("href"), ring: getComputedStyle(document.activeElement).outlineStyle }));
      await page.locator('[data-section="products"]').screenshot({ path: path.join(out, `products-focus-${key}.png`) });
      if (theme === "light") {
        const card = page.locator('[data-section="products"] [data-view="Card"]:has(> a.uc-card-link)').first();
        result[key].presses = {
          body: await press(context, page, card.locator(".uc-text").first()),
          picture: await press(context, page, card.locator(".uc-img-open").first()),
          innerLink: await press(context, page, card.locator(".uc-link").first()),
          enter: await press(context, page, card.locator(".uc-card-link"), "enter"),
          pathCard: await press(context, page, page.locator('[data-section="easy-path"] [data-view="Card"]:has(> a.uc-card-link) .uc-text').first()),
          choiceOption: await press(context, page, page.locator('[data-section="choice"] .uc-choice').first().locator(".uc-text").first()),
        };
        result[key].presses.choiceOption.picked = await page.locator('[data-section="choice"] .uc-choice').first().getAttribute("aria-checked");
        // The deck: the closed deck opens the fan, a fanned card opens, and only then does a press open its page.
        const deckSection = page.locator('[data-section="deck"]');
        await deckSection.scrollIntoViewIfNeeded();
        result[key].deck = { closedLinks: await deckSection.locator("a.uc-card-link").count() };
        await deckSection.locator(".uc-deck").click();
        await sleep(500);
        result[key].deck.fannedLinks = await page.locator(".uc-overlay a.uc-card-link").count();
        // Opened from the keyboard: on a phone the fanned cards overlap, and the front one takes the pointer.
        await page.locator(".uc-fan-card").last().focus();
        await page.keyboard.press("Enter");
        await sleep(600);
        result[key].deck.openedLinks = await page.locator('.uc-fan-card[aria-pressed="true"] a.uc-card-link').count();
        result[key].deck.openedName = await page.locator('.uc-fan-card[aria-pressed="true"] a.uc-card-link').getAttribute("aria-label");
        await pictures(page);
        await page.locator('.uc-fan-card[aria-pressed="true"]').screenshot({ path: path.join(out, `deck-opened-${key}.png`) });
        result[key].deck.openedBody = await press(context, page, page.locator('.uc-fan-card[aria-pressed="true"] .uc-text[data-variant="body"]').first());
        result[key].deck.stillOpen = await page.locator('.uc-fan-card[aria-pressed="true"]').count();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await sleep(400);
      }
    }
    await context.close();
    console.log(key, JSON.stringify(result[key]).slice(0, 400));
  }
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
await browser.close();
