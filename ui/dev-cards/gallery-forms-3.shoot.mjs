/**
 * Shots and measurements of the forms-3 gallery (gallery-forms-3.tsx) at 1280 and 390 wide, light. Run vite from
 * `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3293 --strictPort`), then, under the browser lock:
 *
 *   node ui/dev-cards/gallery-forms-3.shoot.mjs http://127.0.0.1:3293 .local/cards-shots/forms-3/after [sections]
 *
 * Sections (comma separated, default all):
 * - `enter`: click the first field, then only keys: type, Enter, type, Enter, type, Enter. After every Enter it
 *   records, in the same task as the key, where focus is and whether the step that holds it is in place (no
 *   transform, opacity 1), and shoots the card.
 *
 * - `draft`: at 1280, the name, Enter, half the city, an account name and a secret; then the viewport crosses to
 *   390 (the page's tree swaps and remounts the cards, as the chat's does), the page reloads, and the viewport goes
 *   back to 1280; each time it records the step, the values and what sessionStorage holds, and shoots the section.
 *   Then the form is finished and sent, and the storage is read again.
 *
 * - `viewer`: at each width, a picture opened full screen; a reply started from the page (no focus moved); Esc;
 *   then Esc in the composer. Records where focus is, whether the viewer is open and whether the reply runs after
 *   each step, and shoots the page. Pictures for images.example.com/demo/* come from the parity lane's drawings.
 *
 * Writes result.json and PNGs into the out directory. Chrome is the keyring-free launch the repo requires
 * (DECISIONS 34).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const base = process.argv[2] ?? "http://127.0.0.1:3293";
const out = path.resolve(process.argv[3] ?? ".local/cards-shots/forms-3/after");
const sections = (process.argv[4] ?? "enter,draft,viewer").split(",");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

const SIZES = [
  ["desktop", 1280, 900],
  ["phone", 390, 844],
];
const PICTURES = process.env.CARDS_PICTURES ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.local/cards-shots/parity/pictures");
const servePictures = (context) =>
  context.route("https://images.example.com/**", (route) => {
    const file = path.join(PICTURES, path.basename(new URL(route.request().url()).pathname));
    return existsSync(file) ? route.fulfill({ status: 200, contentType: "image/png", body: readFileSync(file) }) : route.fulfill({ status: 404, body: "" });
  });
const url = (section, extra = "") => `${base}/dev-cards/gallery-forms-3.html?only=${section}${extra}`;

async function open(page, address) {
  await page.goto(address, { waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.evaluate(() => document.fonts.ready);
}

/** Where focus is, and whether what holds it is drawn in place: read in the page, in one task. */
const focusNow = () =>
  ({
    tag: document.activeElement?.tagName ?? null,
    label: document.activeElement?.labels?.[0]?.innerText?.replace(/\s*\*$/, "").trim() ?? document.activeElement?.getAttribute("aria-label") ?? null,
    inert: Boolean(document.activeElement?.closest("[inert], [hidden]")),
    stepTransform: document.activeElement?.closest(".uc-form-step") ? getComputedStyle(document.activeElement.closest(".uc-form-step")).transform : null,
    stepOpacity: document.activeElement?.closest(".uc-form-step") ? getComputedStyle(document.activeElement.closest(".uc-form-step")).opacity : null,
    step: document.querySelector(".uc-form")?.getAttribute("data-step") ?? null,
  });

const result = { base, sizes: {} };
for (const [name, width, height] of sections.includes("enter") ? SIZES : []) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const r = (result.sizes[name] = { errors });

  if (sections.includes("enter")) {
    await open(page, url("enter"));
    const section = page.locator('[data-section="enter"]');
    await page.locator('input[placeholder="What should I call you?"]').click();
    const steps = [];
    for (const [i, text] of ["Ada Lovelace", "Valletta", "Blue"].entries()) {
      await page.keyboard.type(text);
      await section.screenshot({ path: path.join(out, `enter-${width}-${i + 1}-typed.png`) });
      await page.keyboard.press("Enter");
      // In the same task as the key's handlers: no frame has run yet.
      const atOnce = await page.evaluate(focusNow);
      await page.waitForTimeout(600);
      const later = await page.evaluate(focusNow);
      await section.screenshot({ path: path.join(out, `enter-${width}-${i + 1}-after-enter.png`) });
      steps.push({ typed: text, atOnce, later });
    }
    r.enter = { steps, log: await page.locator("[data-focus-log]").innerText() };
  }
  await context.close();
}

if (sections.includes("viewer")) {
  result.viewer = {};
  for (const [name, width, height] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: "light" });
    await servePictures(context);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    const steps = [];
    const look = async (label) => {
      const state = await page.evaluate(() => ({
        log: document.querySelector("[data-viewer-log]")?.textContent ?? null,
        viewer: Boolean(document.querySelector(".uc-lightbox")),
        focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.getAttribute("placeholder") ?? document.activeElement?.tagName ?? null,
      }));
      steps.push({ label, ...state });
      await page.screenshot({ path: path.join(out, `viewer-${width}-${steps.length}-${label}.png`) });
    };
    await open(page, url("viewer"));
    await page.waitForTimeout(400);
    await page.locator("button.uc-img-open").first().click();
    await page.waitForSelector(".uc-lightbox");
    await page.waitForTimeout(900);
    await look("open");
    await page.evaluate(() => window.__startReply());
    await page.waitForTimeout(700);
    await look("reply-started");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(700);
    await look("after-esc");
    // With the viewer still open (main), the composer is under it: the run ends here.
    if (!(await page.locator(".uc-lightbox").count())) {
      await page.locator('textarea[placeholder="Write to Mai"]').click();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
      await look("composer-esc");
    }
    result.viewer[name] = { errors, steps };
    await context.close();
  }
}

if (sections.includes("draft")) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1100 }, deviceScaleFactor: 1, colorScheme: "light" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  const r = (result.draft = { errors, frames: [] });
  const section = page.locator('[data-section="draft"]');
  const look = async (label) => {
    const state = await page.evaluate(() => {
      const forms = [...document.querySelectorAll('[data-section="draft"] .uc-form')];
      return {
        tree: document.querySelector("[data-tree]")?.getAttribute("data-tree"),
        forms: forms.map((form) => ({
          sub: form.querySelector(".uc-form-sub")?.textContent ?? null,
          values: [...form.querySelectorAll("input")].map((input) => (input.type === "password" ? `password:${input.value.length}` : input.value)),
        })),
        log: document.querySelector("[data-draft-log]")?.textContent ?? null,
      };
    });
    r.frames.push({ label, width: page.viewportSize().width, ...state });
    await section.screenshot({ path: path.join(out, `draft-${r.frames.length}-${label}.png`) });
  };
  await open(page, url("draft"));
  await page.locator('input[placeholder="What should I call you?"]').click();
  await page.keyboard.type("Ada Lovelace");
  await page.keyboard.press("Enter");
  await page.locator('input[placeholder="City"]').click();
  await page.keyboard.type("Vall");
  await page.locator('input[placeholder="Acme Ltd"]').click();
  await page.keyboard.type("Acme Ltd");
  await page.locator('input[type="password"]').click();
  await page.keyboard.type("sk_live_gallery_never_stored");
  await page.waitForTimeout(300);
  await look("typed-1280");
  await page.setViewportSize({ width: 390, height: 1100 });
  await page.waitForTimeout(700);
  await look("crossed-to-390");
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("body[data-gallery-ready]");
  await page.waitForTimeout(500);
  await look("reloaded-390");
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.waitForTimeout(700);
  await look("back-to-1280");
  // Finished from where the draft left it; a form that went back to step 1 (main) is recorded as reset.
  const city = page.locator('input[placeholder="City"]');
  if (await city.isVisible()) {
    await city.click();
    await page.keyboard.press("End");
    await page.keyboard.type("etta");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Blue");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);
    await look("sent");
  } else {
    r.reset = true;
  }
  r.secretInStorage = await page.evaluate(() => Object.keys(sessionStorage).some((key) => (sessionStorage.getItem(key) ?? "").includes("sk_live_gallery_never_stored")));
  await context.close();
}
await browser.close();
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1).slice(0, 4000));
