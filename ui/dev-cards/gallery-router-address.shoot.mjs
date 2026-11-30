/**
 * Screenshots of a CLIProxyAPI router on the Accounts page (`gallery-router-address.html`), light and dark, at a
 * desktop width and at 390 px on a touch device: the row of a router saved without its address (`missing-row`), the
 * same router's window with Address "Not set" (`missing-detail`), the window of a router with its address
 * (`set-detail`), and the card its Change opens (`set-change`). Logs what a person would notice: the row's tag and
 * notice, the Address fact's text and button, the card's title and starting address, sideways scroll and page errors.
 * Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-router-address.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. The runner has no network, so the
 * font stylesheet is answered empty and the runner's sans face stands in (its default sans is a monospace face).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const SANS =
  'body *:not(.font-mono):not(.font-mono *) { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 900, true],
];
let failed = false;

async function open(theme, size, state) {
  const [, width, height, touch] = size;
  const context = await (touch ? phoneBrowser : browser).newContext({
    viewport: { width, height },
    hasTouch: touch,
    isMobile: touch,
    colorScheme: theme,
    deviceScaleFactor: 2,
  });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await page.goto(`${base}/dev-cards/gallery-router-address.html?theme=${theme}&state=${state}`, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.addStyleTag({ content: SANS });
  await page.locator('[data-routing-row="cliproxy:providers-1p-dev"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  return { context, page, errors };
}

const settle = async (page) => {
  await page.waitForTimeout(300);
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
};

async function openDetail(page) {
  // At the control's left edge (the rank), clear of the row's name, which is a rename button.
  await page
    .locator('[data-routing-row="cliproxy:providers-1p-dev"] [role="button"][aria-label$=": details"]')
    .click({ position: { x: 6, y: 10 } });
  await page.locator("[data-provider-detail]").waitFor();
  await settle(page);
}

async function addressFacts(page) {
  return page.evaluate(() => {
    const label = [...document.querySelectorAll("[data-provider-detail] dt")].find((dt) => dt.textContent === "Address");
    const dd = label?.nextElementSibling;
    return {
      address: dd?.childNodes[0]?.textContent ?? null,
      button: dd?.querySelector("button")?.textContent ?? null,
      buttonBox: dd?.querySelector("button")?.getBoundingClientRect().height ?? null,
      valueFont: dd?.firstElementChild && dd.firstElementChild.tagName !== "BUTTON" ? getComputedStyle(dd.firstElementChild).fontFamily : dd ? getComputedStyle(dd).fontFamily : null,
      buttonFont: dd?.querySelector("button") ? getComputedStyle(dd.querySelector("button")).fontFamily : null,
    };
  });
}

for (const theme of ["light", "dark"]) {
  for (const size of SIZES) {
    const tag = `${size[0]}-${theme}`;
    // A router saved without its address: the row, then its window.
    {
      const { context, page, errors } = await open(theme, size, "missing");
      const row = page.locator('[data-routing-row="cliproxy:providers-1p-dev"]');
      await row.screenshot({ path: path.join(out, `missing-row-${tag}.png`) });
      await page.screenshot({ path: path.join(out, `missing-page-${tag}.png`), fullPage: true });
      const facts = {
        shot: `missing-${tag}`,
        tag: await page.locator('[data-needs-address="cliproxy:providers-1p-dev"]').textContent(),
        tagVisible: await page.locator('[data-needs-address="cliproxy:providers-1p-dev"]').isVisible(),
        notice: await page.locator('[data-needs-address-notice="cliproxy:providers-1p-dev"]').textContent(),
        claudeTag: await page.locator('[data-needs-address="anthropic:d1"]').count(),
        sideways: await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      };
      await openDetail(page);
      await page.locator("[data-provider-detail]").screenshot({ path: path.join(out, `missing-detail-${tag}.png`) });
      facts.detail = await addressFacts(page);
      facts.errors = errors;
      console.log(JSON.stringify(facts));
      if (!facts.tag?.includes("Needs address") || facts.detail.address !== "Not set" || facts.detail.button !== "Set" || errors.length) failed = true;
      await context.close();
    }
    // A router with its address: its window, then the card Change opens.
    {
      const { context, page, errors } = await open(theme, size, "set");
      const facts = {
        shot: `set-${tag}`,
        tag: await page.locator("[data-needs-address]").count(),
        notice: await page.locator("[data-needs-address-notice]").count(),
      };
      await openDetail(page);
      await page.locator("[data-provider-detail]").screenshot({ path: path.join(out, `set-detail-${tag}.png`) });
      facts.detail = await addressFacts(page);
      await page.getByRole("button", { name: "Change the router's address" }).click();
      const input = page.getByLabel("Router address");
      try {
        await input.waitFor({ timeout: 15_000 });
      } catch (error) {
        await page.screenshot({ path: path.join(out, `set-change-fail-${tag}.png`) });
        console.log(JSON.stringify({ shot: `set-${tag}`, changeFailed: String(error).split("\n")[0], errors }));
        failed = true;
        await context.close();
        continue;
      }
      await settle(page);
      await page.screenshot({ path: path.join(out, `set-change-${tag}.png`) });
      facts.change = {
        detailOpen: await page.locator("[data-provider-detail]").count(),
        title: await page.getByRole("dialog").locator("h2").first().textContent(),
        startsFrom: await input.inputValue(),
      };
      facts.errors = errors;
      console.log(JSON.stringify(facts));
      if (
        facts.tag !== 0 ||
        facts.detail.address !== "providers.1p.dev/v1" ||
        facts.detail.button !== "Change" ||
        facts.change.startsFrom !== "https://providers.1p.dev/v1" ||
        !facts.change.title?.includes("Change CLIProxyAPI's address") ||
        errors.length
      )
        failed = true;
      await context.close();
    }
  }
}
// A router shared by two accounts, with its management key linked: a new address names what moves with it, and Save
// waits for the tick.
for (const theme of ["light", "dark"]) {
  const tag = `desktop-${theme}`;
  const { context, page, errors } = await open(theme, SIZES[0], "shared");
  await openDetail(page);
  await page.getByRole("button", { name: "Change the router's address" }).click();
  const input = page.getByLabel("Router address");
  await input.waitFor();
  await input.fill("https://other.example.com/v1");
  await page.getByLabel("API key").fill("gallery-client-key");
  const terms = page.getByRole("checkbox", { name: /I understand/ });
  if (!(await terms.isChecked())) await terms.check();
  await settle(page);
  const save = page.getByRole("button", { name: "Save provider" });
  const facts = {
    shot: `shared-${tag}`,
    notice: await page.locator("[data-address-also-moves]").textContent(),
    saveDisabledBeforeTick: await save.isDisabled(),
  };
  await page.screenshot({ path: path.join(out, `shared-change-${tag}.png`) });
  await page.getByRole("checkbox", { name: "Move them to the new address too" }).check();
  facts.saveDisabledAfterTick = await save.isDisabled();
  facts.errors = errors;
  console.log(JSON.stringify(facts));
  if (!facts.notice?.includes("Work router") || !facts.notice.includes("management key") || !facts.saveDisabledBeforeTick || facts.saveDisabledAfterTick || errors.length)
    failed = true;
  await context.close();
}
await browser.close();
await phoneBrowser.close();
console.log(failed ? "ROUTER-ADDRESS FAIL" : "ROUTER-ADDRESS OK");
process.exit(failed ? 1 : 0);
