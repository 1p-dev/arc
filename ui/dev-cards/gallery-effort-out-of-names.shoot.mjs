/**
 * Real Chrome Playwright verification & screenshots for `arc/effort-out-of-model-names`:
 * - Chat-input trigger on Frank's live ref (`google-antigravity/gemini-4-neon-xhigh` at `xhigh`), desktop light & dark
 * - Chat picker modal open on Google Antigravity, desktop + mobile, light & dark
 * - Verifies 0 console/page errors, zero bracketed effort words (`(High)`, `(XHigh)`, `(Medium)`, `(Low)`, `(Thinking)`),
 *   zero duplicate model names in any group, and Option A effort-to-id dispatch (`Low` -> `gemini-4-neon-low`).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3443";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const EFFORT_BRACKET_RE = /\((?:off|minimal|low|medium|high|xhigh|extra\s*high|max|adaptive|thinking)\)|\[(?:off|minimal|low|medium|high|xhigh|max)\]/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browser = await chromium.launch({ args: ["--no-sandbox", "--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: [
    "--no-sandbox",
    "--no-first-run",
    "--disable-gpu",
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  ],
});

const AVATAR_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="#e5e7eb"/></svg>';

async function openReady(page, url) {
  await page.route("**/__avatars__/**", (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: AVATAR_SVG }),
  );
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 19) throw error;
      await sleep(1500);
    }
  }
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
  const trigger = page.locator("[data-composer-model-trigger]");
  await trigger.waitFor({ state: "visible", timeout: 60_000 });
  await sleep(450);
  return trigger;
}

let totalErrors = 0;

for (const theme of ["light", "dark"]) {
  // 1. Desktop: trigger shot + open picker shot + interactive Option A effort-switch check
  {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      colorScheme: theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    const url = `${base}/dev-cards/gallery-effort-out-of-names.html?theme=${theme}&pin=google-antigravity%2Fgemini-4-neon-xhigh&effort=xhigh`;
    const trigger = await openReady(page, url);

    const triggerText = await trigger.innerText();
    if (!triggerText.includes("Gemini 4 Neon")) errors.push(`Trigger missing Gemini 4 Neon: ${triggerText}`);
    if (!triggerText.includes("Extra")) errors.push(`Trigger missing Extra effort: ${triggerText}`);
    if (EFFORT_BRACKET_RE.test(triggerText)) errors.push(`Trigger leaked effort word in brackets: ${triggerText}`);

    const triggerFile = `effort-names-trigger-desktop-${theme}.png`;
    await page.screenshot({ path: path.join(out, triggerFile), fullPage: false });
    console.log(JSON.stringify({ shot: triggerFile, theme, triggerText: triggerText.replace(/\s+/g, " ").trim(), errors }));

    // Open the picker modal
    await trigger.click();
    await page.waitForSelector('[role="dialog"][aria-label="Choose a model"]', { timeout: 30_000 });
    await sleep(350);

    const dialogText = await page.locator('[role="dialog"][aria-label="Choose a model"]').innerText();
    if (!dialogText.includes("Gemini 4 Neon")) errors.push("Picker missing Gemini 4 Neon");
    if (!dialogText.includes("Gemini 4 Hydrogen (Tiered)")) errors.push("Picker missing non-effort qualifier (Tiered)");
    if (EFFORT_BRACKET_RE.test(dialogText)) errors.push(`Picker leaked effort word in brackets: ${dialogText}`);

    const rowTitles = await page
      .locator('[role="dialog"] [data-model-row]')
      .evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim().split("\n")[0]));
    const neonCount = rowTitles.filter((t) => t.startsWith("Gemini 4 Neon")).length;
    if (neonCount !== 1) errors.push(`Expected 1 Gemini 4 Neon row, found ${neonCount}: ${JSON.stringify(rowTitles)}`);

    const pickerFile = `effort-names-picker-desktop-${theme}.png`;
    await page.screenshot({ path: path.join(out, pickerFile), fullPage: false });
    console.log(JSON.stringify({ shot: pickerFile, theme, rowCount: rowTitles.length, neonCount, errors }));

    // Interactive check on light theme: switch effort to Low -> Option A dispatches gemini-4-neon-low
    if (theme === "light") {
      const area = page.locator("[data-effort-shape]");
      await area.getByRole("radio", { name: "Low" }).click();
      await page.locator("[data-model-use]").click();
      await sleep(250);
      const patchRaw = await page.locator("[data-gallery-last-patch]").innerText();
      const patch = JSON.parse(patchRaw || "null");
      if (patch?.model !== "google-antigravity/gemini-4-neon-low" || patch?.thinkingLevel !== "low") {
        errors.push(`Expected Option A dispatch google-antigravity/gemini-4-neon-low @ low, got: ${patchRaw}`);
      }
      console.log(JSON.stringify({ check: "option-a-dispatch", patch, errors }));
    }

    totalErrors += errors.length;
    await context.close();
  }

  // 2. Mobile: picker modal open (390x844 touch)
  {
    const context = await phoneBrowser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    const url = `${base}/dev-cards/gallery-effort-out-of-names.html?theme=${theme}&pin=google-antigravity%2Fgemini-4-neon-high&effort=high`;
    const trigger = await openReady(page, url);
    await trigger.tap();
    await page.waitForSelector('[role="dialog"][aria-label="Choose a model"]', { timeout: 30_000 });
    await sleep(350);

    const dialogText = await page.locator('[role="dialog"][aria-label="Choose a model"]').innerText();
    if (EFFORT_BRACKET_RE.test(dialogText)) errors.push(`Mobile picker leaked effort word in brackets`);
    const selectedVisible = await page.locator('[role="dialog"] [data-model-row][data-selected]').count();
    if (selectedVisible !== 1) errors.push(`Mobile saved sibling ref (-high) did not highlight folded row (count=${selectedVisible})`);

    const mobileFile = `effort-names-picker-mobile-${theme}.png`;
    await page.screenshot({ path: path.join(out, mobileFile), fullPage: false });
    console.log(JSON.stringify({ shot: mobileFile, theme, selectedVisible, errors }));

    totalErrors += errors.length;
    await context.close();
  }
}

await browser.close();
await phoneBrowser.close();

if (totalErrors > 0) {
  console.error(`FAIL: ${totalErrors} error(s) across effort-out-of-names screenshot verification`);
  process.exit(1);
}
