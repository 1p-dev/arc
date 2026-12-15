/**
 * Shots and live presses for lane cards-clickable-rows (DECISIONS 90: a row, tile or item with one link opens it).
 *
 *   cd ui && VITE_NO_HTTPS=1 npx vite --port 3471 --strictPort --host 127.0.0.1
 *   node ui/dev-cards/gallery-clickable-rows.shoot.mjs --rest http://127.0.0.1:3471 <out>
 *   node ui/dev-cards/gallery-clickable-rows.shoot.mjs --live http://127.0.0.1:3471 <out>
 *
 * `--rest`: every case of gallery-clickable-rows.html at 1280 and 390, light and dark, at rest (no pointer, no focus),
 * so the shots before and after the lane compare pixel for pixel. `--live`: in a real Chrome, what each press opened
 * (a new tab and whether it kept an opener, this tab's address, the viewer, a pick, a press sent), the pointer over a
 * row (the cursor and the lift, shot) and the keyboard's focus on a row's link (its ring, shot), on the gallery's cases
 * and on the recipes' rows through gallery-recipes.html (its cases from make-recipe-cases.mts). The pictures are served
 * from .local/cards-shots/parity/pictures and every page a press opens is a stub, so nothing leaves the box but the
 * fonts and the recipes' sample pictures. Chrome is the keyring-free launch (DECISIONS 34). Nothing here ships.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const mode = process.argv.includes("--live") ? "live" : "rest";
const valued = new Set(["--widths", "--themes", "--only"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = positional[0] ?? "http://127.0.0.1:3471";
const out = path.resolve(positional[1] ?? ".local/cards-shots/clickable-rows/shots");
const widths = arg("--widths", "1280,390").split(",").map(Number);
const themes = arg("--themes", mode === "live" ? "light" : "light,dark").split(",");
const only = arg("--only", "");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const PICS = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../.local/cards-shots/parity/pictures");
/** Hosts the page itself needs; any other page a press opens is answered with a stub. */
const KEEP = new Set(["127.0.0.1", "fonts.googleapis.com", "fonts.gstatic.com", "upload.wikimedia.org", "images.example.com"]);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

async function contextFor(theme, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
  await context.route("https://images.example.com/**", (route) => {
    const file = path.join(PICS, path.basename(new URL(route.request().url()).pathname));
    return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
  });
  await context.route(
    (url) => !KEEP.has(url.hostname),
    (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>stub</title><p>stub page</p>" }),
  );
  return context;
}

/** Every picture in the page loaded, retried when a CDN drops one, so two shots of the same card compare. */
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

async function open(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120000 });
  await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60000 });
  await pictures(page);
}

/**
 * What a press opened: every new tab (its address and whether it can reach back), this tab's new address (a page in
 * Player One), the viewer. `how` is a click, Enter or Space on the focused element.
 */
async function press(context, page, locator, how = "click") {
  const before = page.url();
  const tabs = [];
  const onPage = (tab) => tabs.push(tab);
  context.on("page", onPage);
  await locator.scrollIntoViewIfNeeded();
  if (how === "click") await locator.click();
  else {
    await locator.focus();
    await page.keyboard.press(how);
  }
  await sleep(1200);
  context.off("page", onPage);
  const newTabs = [];
  for (const tab of tabs) {
    await tab.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
    newTabs.push({ url: tab.url(), opener: await tab.evaluate(() => (window.opener === null ? "none" : "kept")).catch(() => "unknown") });
    await tab.close();
  }
  const viewer = (await page.locator(".uc-lightbox").count()) > 0;
  const record = { newTabs, sameTab: page.url() !== before ? page.url() : null, viewer };
  if (viewer) {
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
    const context = await contextFor(theme, width);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    result[key] = {};
    await open(page, `${base}/dev-cards/gallery-clickable-rows.html?theme=${theme}${only ? `&only=${only}` : ""}`);
    if (mode === "rest") {
      for (const section of await page.locator("[data-section]").all()) {
        const id = await section.getAttribute("data-section");
        await section.scrollIntoViewIfNeeded();
        await sleep(150);
        await section.screenshot({ path: path.join(out, `${id}-${key}.png`) });
        result[key][id] = await section.evaluate((el) => ({ h: Math.round(el.getBoundingClientRect().height), links: el.querySelectorAll("a").length, opens: el.querySelectorAll("[data-opens]").length }));
      }
    } else {
      const section = (id) => page.locator(`[data-section="${id}"]`);
      const engines = section("official-sites");
      const rows = engines.locator('[data-view="List"] > li');
      const row = (n) => rows.nth(n);
      // The pointer over the third row: the cursor and the lift; then the keyboard's focus on the second row's link.
      const restShadow = await row(2).locator('[data-view="Card"]').evaluate((el) => getComputedStyle(el).boxShadow);
      await row(2).locator(".uc-text").last().hover();
      await sleep(250);
      result[key].hover = await row(2).evaluate((li) => {
        const card = li.querySelector('[data-view="Card"]');
        return { marked: li.hasAttribute("data-opens"), cursor: getComputedStyle(card).cursor, shadow: getComputedStyle(card).boxShadow, linkUnderline: getComputedStyle(li.querySelector(".uc-link")).textDecorationColor };
      });
      result[key].hover.restShadow = restShadow;
      await engines.screenshot({ path: path.join(out, `official-sites-hover-${key}.png`) });
      await page.mouse.move(0, 0);
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      let guard = 0;
      await page.keyboard.press("Tab");
      while (guard++ < 30 && !(await page.evaluate(() => document.activeElement?.closest?.('[data-section="official-sites"]') && document.activeElement.classList.contains("uc-link")))) await page.keyboard.press("Tab");
      await sleep(200);
      result[key].focus = await page.evaluate(() => {
        const link = document.activeElement;
        const li = link.closest("li");
        const card = li.querySelector('[data-view="Card"]');
        return { tabsToReach: 0, name: link.textContent, role: link.tagName, rowMarked: li.hasAttribute("data-opens"), rowRing: getComputedStyle(card).outlineStyle + " " + getComputedStyle(card).outlineWidth, linkRing: getComputedStyle(link).outlineStyle };
      });
      result[key].focus.tabsToReach = guard;
      await engines.screenshot({ path: path.join(out, `official-sites-focus-${key}.png`) });
      result[key].links = { officialSites: await engines.getByRole("link").count(), names: await engines.getByRole("link").allTextContents() };

      const p = {};
      p.engineSentence = await press(context, page, row(0).getByText(/strongest engine/));
      p.engineName = await press(context, page, row(1).getByText("Leela Chess Zero"));
      p.engineSurface = await press(context, page, row(2).locator('[data-view="Card"]'), "click");
      p.engineLink = await press(context, page, row(3).getByRole("link"));
      p.engineEnter = await press(context, page, row(0).getByRole("link"), "Enter");
      p.engineSpace = await press(context, page, row(1).getByRole("link"), "Space");
      const mixed = section("mixed").locator('[data-view="List"] > li');
      p.playerOnePage = await press(context, page, mixed.nth(0).getByText("Our opening prep chat"));
      p.twoLinks = await press(context, page, mixed.nth(1).getByText("Two places to look"));
      p.noLink = await press(context, page, mixed.nth(2).getByText(/no link/));
      p.refused = await press(context, page, mixed.nth(3).getByText(/Plain http/));
      const car = section("controls").locator('[data-view="List"] > li').first();
      p.picture = await press(context, page, car.locator(".uc-img-open"));
      p.disclosure = await press(context, page, car.getByRole("button", { name: "Details" }));
      p.disclosure.expanded = await car.getByRole("button", { name: "Details" }).getAttribute("aria-expanded");
      p.disclosureBody = await press(context, page, car.getByText("10 to 80 % in 28 min"));
      p.button = await press(context, page, car.getByRole("button", { name: "Ask about it" }));
      p.button.sent = await section("controls").locator("[data-log]").textContent().catch(() => null);
      p.carLink = await press(context, page, car.getByRole("link"));
      p.carLine = await press(context, page, car.getByText("Electric · 410 km range"));
      const dealer = section("input-row");
      p.field = await press(context, page, dealer.getByRole("textbox"));
      await page.keyboard.type("Saturday");
      p.field.typed = await dealer.getByRole("textbox").inputValue();
      p.dealerName = await press(context, page, dealer.getByText("Kestrel, Islington"));
      p.tile = await press(context, page, section("tiles").getByText("From £27,450"));
      p.tilePicture = await press(context, page, section("tiles").locator(".uc-img-open").first());
      p.plainRow = await press(context, page, section("plain-rows").getByText("The largest, with lessons"));
      p.stripItem = await press(context, page, section("strip").getByText("Arden Hybrid"));
      p.stripPicture = await press(context, page, section("strip").locator(".uc-img-open").first());
      p.repeatedCard = await press(context, page, section("repeated-column").getByText("Leela Chess Zero"));
      p.writtenText = await press(context, page, section("repeated-column").getByText("Rating lists change monthly."));
      const written = section("written-column");
      p.writtenCardName = await press(context, page, written.getByText("Komodo Dragon"));
      p.writtenCardSentence = await press(context, page, written.getByText(/strongest engine/));
      p.writtenCardSurface = await press(context, page, written.locator('[data-view="Card"]').nth(1));
      p.writtenLine = await press(context, page, section("written-lines").getByText("Lichess, free and open source"));
      p.writtenClosing = await press(context, page, section("written-lines").getByText("Both have a free tier."));
      p.singleCard = await press(context, page, section("single-card").getByText("The strongest engine on most rating lists."));
      p.singleCardLink = await press(context, page, section("single-card").getByRole("link"));
      result[key].gallery = p;

      // The recipes' rows: picks stay picks, the Card's own page opens once, linked-rows' rows open their link.
      await open(page, `${base}/dev-cards/gallery-recipes.html?theme=${theme}&only=linked-rows,rows-that-open,picture-tiles,product-tiles,route-rows`);
      const recipe = (id) => page.locator(`section[data-section="${id}"]`);
      const r = {};
      r.linkedRow = await press(context, page, recipe("linked-rows").locator('[data-view="List"] > li').nth(1).locator(".uc-text").last());
      const place = recipe("rows-that-open").getByRole("radio").nth(1);
      r.placeRow = await press(context, page, place.locator(".uc-text").first());
      r.placeRow.picked = await place.getAttribute("aria-checked");
      const stay = recipe("picture-tiles").getByRole("radio").nth(1);
      r.stayTile = await press(context, page, stay.locator(".uc-text").first());
      r.stayTile.picked = await stay.getAttribute("aria-checked");
      const fare = recipe("route-rows").getByRole("radio").nth(2);
      r.fareRow = await press(context, page, fare.getByText("£176"));
      r.fareRow.picked = await fare.getAttribute("aria-checked");
      const first = recipe("route-rows").getByRole("radio").first();
      r.fareRules = await press(context, page, first.getByRole("button", { name: "Fare rules" }));
      r.fareRules.expanded = await first.getByRole("button", { name: "Fare rules" }).getAttribute("aria-expanded");
      r.viewFare = await press(context, page, first.getByRole("link"));
      r.product = await press(context, page, recipe("product-tiles").getByText("Mac Studio, M5 Ultra"));
      r.marked = await page.locator("[data-opens]").count();
      result[key].recipes = r;
    }
    result[key].errors = errors;
    await context.close();
    console.log(key, JSON.stringify(result[key]).slice(0, 300));
  }
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
await browser.close();
