/**
 * Real Chrome Playwright screenshots for P4-2 (`gallery-p4-2-tiles-modal.html`):
 * - Header usage tiles (direct + via CLIProxyAPI side-by-side, clean tile faces, `Through CLIProxyAPI` in popup only)
 * - Floating two-column Account Detail modal for a `via CLIProxyAPI` account (usage bars, billing, Used-for with
 *   D-1204 "Plan, can cost extra" + Allow, `Managed in CLIProxyAPI`, and Clear cooldown -> routerHolds confirm state)
 *
 * Captures light + dark, desktop (1280x860) + mobile (390x844), verifying 0 console/page errors and zero leaked
 * internal `via:cliproxy:` ids. Run on a browser runner (`RUN_ON_IMAGE=browser`):
 *
 *   node dev-cards/gallery-p4-2-tiles-modal.shoot.mjs http://127.0.0.1:3442 /tmp/p4-2-shots
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3442";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: [
    "--no-first-run",
    "--disable-gpu",
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  ],
});

const SIZES = [
  ["desktop", 1280, 860, false],
  ["mobile", 390, 844, true],
];

let totalErrors = 0;

for (const theme of ["light", "dark"]) {
  for (const [sizeName, width, height, touch] of SIZES) {
    // 1. Header usage tiles view
    {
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
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });

      await page.goto(`${base}/dev-cards/gallery-p4-2-tiles-modal.html?view=tiles&theme=${theme}`, {
        waitUntil: "networkidle",
      });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.locator('[data-gallery-corner] button[aria-label^="Provider status"]').click();
      await page.locator("[data-provider-status-panel]").waitFor();
      await page.getByRole("tab", { name: /Studio Max/i }).click();
      await page.waitForTimeout(350);
      await page.evaluate(() => document.fonts.ready);

      const check = await page.evaluate(() => {
        const panel = document.querySelector("[data-provider-status-panel]");
        const tabs = Array.from(panel?.querySelectorAll('[role="tab"]') ?? []);
        const tabTexts = tabs.map((t) => (t.textContent ?? "").trim());
        const detailText = panel?.querySelector("[data-account-detail]")?.textContent ?? "";
        const bodyText = document.body.innerText ?? "";
        return {
          tileCount: tabs.length,
          tabTexts,
          hasViaOnFace: tabTexts.some((t) => /via\s+cliproxy/i.test(t)),
          hasThroughInPopup: /Through CLIProxyAPI/.test(detailText),
          leaksInternalId: /via:cliproxy/i.test(bodyText),
        };
      });

      if (check.hasViaOnFace) errors.push("Tile face leaked 'via CLIProxyAPI'");
      if (!check.hasThroughInPopup) errors.push("Popup missing 'Through CLIProxyAPI'");
      if (check.leaksInternalId) errors.push("Leaked internal via:cliproxy id in tiles view");

      const file = `p4-2-header-tiles-${sizeName}-${theme}.png`;
      await page.screenshot({ path: path.join(out, file) });
      console.log(JSON.stringify({ shot: file, ...check, errors }));
      totalErrors += errors.length;
      await context.close();
    }

    // 2. Floating Account Detail modal view (with Clear cooldown -> routerHolds state active)
    {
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
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });

      await page.goto(`${base}/dev-cards/gallery-p4-2-tiles-modal.html?view=modal&theme=${theme}`, {
        waitUntil: "networkidle",
      });
      await page.waitForSelector("body[data-gallery-ready]");
      const dialog = page.locator('[data-provider-detail="true"]');
      await dialog.waitFor();
      await dialog.getByText("Managed in CLIProxyAPI").waitFor();
      await dialog.getByRole("button", { name: /Clear cooldown/i }).click();
      await dialog.getByText(/CLIProxyAPI still holds a rate-limit pause/i).waitFor();
      await page.waitForTimeout(300);
      await page.evaluate(() => document.fonts.ready);

      const check = await page.evaluate(() => {
        const dlg = document.querySelector('[data-provider-detail="true"]');
        const text = dlg?.textContent ?? "";
        const tabs = dlg?.querySelectorAll('[role="tablist"]').length ?? 0;
        const allowBtn = dlg?.querySelector('[data-paid-extra-allow]')?.textContent?.trim() ?? null;
        return {
          tablists: tabs,
          hasThrough: /Through CLIProxyAPI/.test(text),
          hasManagedIn: /Managed in CLIProxyAPI/.test(text),
          hasPaidExtra: /Plan, can cost extra/.test(text),
          allowBtn,
          hasRouterHold: /CLIProxyAPI still holds a rate-limit pause/.test(text),
          hasClearConfirm: /Clear in CLIProxyAPI/.test(text),
          leaksInternalId: /via:cliproxy/i.test(text),
        };
      });

      if (check.tablists !== 0) errors.push("Modal rendered unexpected tablist");
      if (!check.hasThrough) errors.push("Modal missing 'Through CLIProxyAPI'");
      if (!check.hasManagedIn) errors.push("Modal missing 'Managed in CLIProxyAPI'");
      if (!check.hasPaidExtra || check.allowBtn !== "Allow") errors.push("Modal missing D-1204 paidExtra Allow");
      if (!check.hasRouterHold || !check.hasClearConfirm) errors.push("Modal missing routerHolds note/confirm");
      if (check.leaksInternalId) errors.push("Leaked internal via:cliproxy id in modal view");

      const file = `p4-2-account-modal-${sizeName}-${theme}.png`;
      await page.screenshot({ path: path.join(out, file) });
      console.log(JSON.stringify({ shot: file, ...check, errors }));
      totalErrors += errors.length;
      await context.close();
    }
  }
}

await browser.close();
await phoneBrowser.close();

if (totalErrors > 0) {
  console.error(`FAIL: ${totalErrors} error(s) across P4-2 screenshot capture`);
  process.exit(1);
}
