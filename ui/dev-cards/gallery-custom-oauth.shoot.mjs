/**
 * Real-Chromium screenshots of the Custom OAuth Connections page and 3-step capture dialog
 * (`gallery-custom-oauth.html`), light and dark, desktop (1280x900) and phone (390x844 touch):
 *   - connected rows (`YouTube Read-Only` + `Linear Workspace`)
 *   - Step 1: Endpoints, API base URL, scopes, and HTTP method access (Read-only default + GET/GraphQL note)
 *   - Step 2: Client credentials (capture form + Existing Vault item toggle)
 *   - Step 3: Review & confirm (punycode hosts, exact trailing-slash API target, scopes, HTTP access badge)
 *
 * Run on a browser runner (`RUN_ON_IMAGE=browser`):
 *   node dev-cards/gallery-custom-oauth.shoot.mjs http://127.0.0.1:3439 /tmp/custom-oauth-shots
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3439";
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
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];

let failures = 0;

async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
}

async function measure(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const rect = dialog?.getBoundingClientRect();
    const scrollers = dialog
      ? [...dialog.querySelectorAll("*")].filter(
          (el) => el.scrollWidth - el.clientWidth > 2 && ["auto", "scroll"].includes(getComputedStyle(el).overflowX),
        )
      : [];
    return {
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      dialog: rect
        ? {
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
          }
        : null,
      dialogOutside: rect ? rect.left < -1 || rect.right > window.innerWidth + 1 : false,
      sideways: scrollers.map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}`),
    };
  });
}

for (const theme of ["light", "dark"]) {
  for (const [size, width, height, touch] of SIZES) {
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

    const tag = `${size}-${theme}`;
    const shoot = async (name) => {
      await settle(page);
      const file = `${name}-${tag}.png`;
      await page.screenshot({ path: path.join(out, file) });
      const facts = await measure(page);
      if (facts.pageOverflow > 1 || facts.dialogOutside || errors.length > 0) {
        failures += 1;
      }
      console.log(JSON.stringify({ shot: file, ...facts, errors: errors.splice(0) }));
    };

    try {
      await page.goto(`${base}/dev-cards/gallery-custom-oauth.html?theme=${theme}`, { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.getByText("YouTube Read-Only").waitFor();

      // 1. Connected rows on /admin/connections
      await shoot("connected-rows");

      // 2. Open Custom OAuth connect dialog (Step 1: Endpoints, API base URL, scopes, HTTP access)
      await page.getByRole("button", { name: /^(Add another|Connect)$/i }).first().click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor();
      await dialog.getByLabel(/Connection name/i).fill("YouTube Read-Only");
      await dialog.getByLabel(/Authorization URL/i).fill("https://accounts.google.com/o/oauth2/v2/auth");
      await dialog.getByLabel(/Token URL/i).fill("https://oauth2.googleapis.com/token");
      await dialog.getByLabel(/API base URL/i).fill("https://youtube.googleapis.com/youtube/v3/");
      await dialog.getByLabel(/OAuth scopes/i).fill("https://www.googleapis.com/auth/youtube.readonly");
      await shoot("dialog-step1-endpoints");

      // 3. Step 2: Client credentials (capture mode)
      await dialog.getByRole("button", { name: "Continue" }).click();
      await dialog.getByRole("radio", { name: "Enter or upload client" }).waitFor();
      await shoot("dialog-step2-capture");

      // 3b. Step 2: Existing Vault item picker (desktop dark + phone dark for extra clarity, plus proceed via existing)
      await dialog.getByRole("radio", { name: "Use existing Vault item" }).click();
      await dialog.getByText("Google OAuth Web Client (YouTube)").waitFor();
      await dialog.getByText("Google OAuth Web Client (YouTube)").click();
      if (theme === "dark") {
        await shoot("dialog-step2-existing-vault");
      }

      // 4. Step 3: Review & confirm
      await dialog.getByRole("button", { name: "Review & confirm" }).click();
      await dialog.getByText("Review every destination below before signing in.").waitFor();
      await shoot("dialog-step3-review");
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ shot: `failed-${tag}`, error: String(error), errors }));
      await page.screenshot({ path: path.join(out, `failed-${tag}.png`) }).catch(() => {});
    } finally {
      await context.close();
    }
  }
}

await browser.close();
await phoneBrowser.close();
if (failures > 0) {
  console.error(`gallery-custom-oauth: ${failures} check failure(s)`);
  process.exit(1);
}
