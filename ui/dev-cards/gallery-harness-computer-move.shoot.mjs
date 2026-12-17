/**
 * Scoped Chromium verification and after-shot capture for the real
 * HarnessComputerSection machine move scope notice.
 *
 * Run on a browser runner (RUN_ON_IMAGE=browser):
 *   node dev-cards/gallery-harness-computer-move.shoot.mjs http://127.0.0.1:3479 /tmp/agents-move-shots
 * Prints `SHOT <name> <base64>` when SHOTS_AS_BASE64=1.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3479";
const out = process.argv[3] ?? "/tmp/agents-move-shots";
mkdirSync(out, { recursive: true });

const SANS = `
:root { --uc-font: "Inter", "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }
html, body, body *:not(code):not(pre):not(.font-mono):not(.font-mono *) {
  font-family: "Inter", "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important;
}
`;

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
let failures = 0;

function emit(key, file) {
  if (process.env.SHOTS_AS_BASE64 !== "1") return;
  try {
    console.log(`SHOT ${key} ${readFileSync(file).toString("base64")}`);
  } catch {
    // No shot written.
  }
}

async function openCleanPage(theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: theme,
    deviceScaleFactor: 2,
  });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) =>
    route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  return { context, page, errors };
}

async function checkLayout(page) {
  return page.evaluate(() => {
    const imgs = [...document.querySelectorAll("img")];
    const brokenImages = imgs.filter((img) => !img.complete || img.naturalWidth === 0).map((img) => img.src);
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      brokenImages,
    };
  });
}

for (const theme of ["light", "dark"]) {
  // 1. Before-save warning + after-saved confirmation + Set to Anything interaction
  {
    const { context, page, errors } = await openCleanPage(theme);
    try {
      await page.goto(`${base}/dev-cards/gallery-harness-computer-move.html?theme=${theme}`, {
        waitUntil: "networkidle",
      });
      await page.addStyleTag({ content: SANS });
      await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
      await page.waitForSelector('[data-harness-part="computer"]', { timeout: 20000 });

      const trigger = page.locator('[data-harness-part="computer"] button[role="combobox"]');
      await trigger.click();
      await page.locator('[role="option"]', { hasText: "studio-linux" }).click();

      await page.locator('[data-move-scope-notice="before-save"]').waitFor({ timeout: 10000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);

      const beforeFile = path.join(out, `after-${theme}.png`);
      await page.screenshot({ path: beforeFile, fullPage: false });
      emit(`after-${theme}`, beforeFile);

      const beforeLayout = await checkLayout(page);
      const beforeText = await page.locator('[data-move-scope-notice="before-save"]').innerText();
      const beforeOk =
        errors.length === 0 &&
        beforeLayout.overflow <= 0 &&
        beforeLayout.brokenImages.length === 0 &&
        beforeText.includes("Moving it to studio-linux limits it to its folder. You can set it back after.") &&
        beforeText.includes("Keep Anything");
      if (!beforeOk) failures += 1;
      console.log(JSON.stringify({ shot: `after-${theme}`, ok: beforeOk, layout: beforeLayout, beforeText, errors }));

      // Save and verify post-save scopeNarrowed notice
      await page.locator('[data-apply-bar="true"] button', { hasText: "Apply" }).click();
      await page.locator('[data-move-scope-notice="after-save"]').waitFor({ timeout: 10000 });
      await page.locator("code", { hasText: "Its own folder on studio-linux" }).waitFor({ timeout: 10000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);

      const savedFile = path.join(out, `after-saved-${theme}.png`);
      await page.screenshot({ path: savedFile, fullPage: false });
      emit(`after-saved-${theme}`, savedFile);

      const savedLayout = await checkLayout(page);
      const savedText = await page.locator('[data-move-scope-notice="after-save"]').innerText();
      const applyBarCount = await page.locator('[data-apply-bar="true"]').count();
      const callsAfterMove = await page.evaluate(() => window.__harnessSetCalls);
      const savedOk =
        errors.length === 0 &&
        savedLayout.overflow <= 0 &&
        savedLayout.brokenImages.length === 0 &&
        applyBarCount === 0 &&
        savedText.includes("Moved to studio-linux. Limited to its folder.") &&
        savedText.includes("Set to Anything") &&
        JSON.stringify(callsAfterMove) === JSON.stringify([{ agentId: "coder", harness: { machine: "studio-linux" } }]);
      if (!savedOk) failures += 1;
      console.log(
        JSON.stringify({
          shot: `after-saved-${theme}`,
          ok: savedOk,
          layout: savedLayout,
          savedText,
          applyBarCount,
          callsAfterMove,
          errors,
        }),
      );

      // Click "Set to Anything" and Apply; verify explicit mayChange: "anything" wire call
      await page.locator('[data-move-scope-notice="after-save"] button', { hasText: "Set to Anything" }).click();
      await page.locator('[data-apply-bar="true"] button', { hasText: "Apply" }).click();
      await page.waitForTimeout(200);
      const callsAfterRestore = await page.evaluate(() => window.__harnessSetCalls);
      const restoreOk =
        errors.length === 0 &&
        callsAfterRestore.length === 2 &&
        JSON.stringify(callsAfterRestore[1]) === JSON.stringify({ agentId: "coder", harness: { mayChange: "anything" } });
      if (!restoreOk) failures += 1;
      console.log(JSON.stringify({ check: `set-to-anything-${theme}`, ok: restoreOk, callsAfterRestore, errors }));
    } catch (err) {
      failures += 1;
      console.log(JSON.stringify({ shot: `agents-${theme}`, error: String(err), errors }));
    }
    await context.close();
  }
}

// 2. Keep Anything interaction check
{
  const { context, page, errors } = await openCleanPage("light");
  try {
    await page.goto(`${base}/dev-cards/gallery-harness-computer-move.html?theme=light`, {
      waitUntil: "networkidle",
    });
    await page.addStyleTag({ content: SANS });
    await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
    await page.waitForSelector('[data-harness-part="computer"]', { timeout: 20000 });

    const trigger = page.locator('[data-harness-part="computer"] button[role="combobox"]');
    await trigger.click();
    await page.locator('[role="option"]', { hasText: "studio-linux" }).click();
    await page.locator('[data-move-scope-notice="before-save"] button', { hasText: "Keep Anything" }).click();
    const noticeCount = await page.locator("[data-move-scope-notice]").count();
    await page.locator('[data-apply-bar="true"] button', { hasText: "Apply" }).click();
    await page.locator("code", { hasText: "Its own folder on studio-linux" }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(200);
    const afterNoticeCount = await page.locator("[data-move-scope-notice]").count();
    const calls = await page.evaluate(() => window.__harnessSetCalls);
    const ok =
      errors.length === 0 &&
      noticeCount === 0 &&
      afterNoticeCount === 0 &&
      JSON.stringify(calls) ===
        JSON.stringify([{ agentId: "coder", harness: { machine: "studio-linux", mayChange: "anything" } }]);
    if (!ok) failures += 1;
    console.log(JSON.stringify({ check: "keep-anything", ok, noticeCount, afterNoticeCount, calls, errors }));
  } catch (err) {
    failures += 1;
    console.log(JSON.stringify({ check: "keep-anything", error: String(err), errors }));
  }
  await context.close();
}

await browser.close();
process.exit(failures ? 1 : 0);
