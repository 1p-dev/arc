/**
 * Scoped Chromium verification and after-shot capture for the real Accounts &
 * Pools page (`ProvidersSection`) dropping computers' own sign-ins.
 *
 * Run on a browser runner (RUN_ON_IMAGE=browser):
 *   node dev-cards/gallery-accounts-machine-sign-ins.shoot.mjs http://127.0.0.1:3479 /tmp/accounts-shots
 * Prints `SHOT <name> <base64>` when SHOTS_AS_BASE64=1.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3479";
const out = process.argv[3] ?? "/tmp/accounts-shots";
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
  const { context, page, errors } = await openCleanPage(theme);
  const shotName = `after-${theme}`;
  const file = path.join(out, `${shotName}.png`);
  try {
    await page.goto(`${base}/dev-cards/gallery-accounts-machine-sign-ins.html?theme=${theme}`, {
      waitUntil: "networkidle",
    });
    await page.addStyleTag({ content: SANS });
    await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
    await page.locator('[data-routing-row="anthropic:work"]').waitFor({ timeout: 20000 });
    await page.locator("[data-machine-sign-ins-link]").waitFor({ timeout: 20000 });

    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(350);
    await page.screenshot({ path: file, fullPage: false });
    emit(shotName, file);

    const layout = await checkLayout(page);
    const summary = await page.evaluate(() => {
      const link = document.querySelector("[data-machine-sign-ins-link] a");
      return {
        title: document.querySelector("h1")?.textContent?.trim() ?? "",
        defaultTab: document.querySelector('[data-pool-tab="default"]')?.textContent?.trim() ?? "",
        rows: [...document.querySelectorAll("[data-routing-row]")].map((el) => el.getAttribute("data-routing-row")),
        machineLinkText: document.querySelector("[data-machine-sign-ins-link]")?.textContent?.trim() ?? "",
        machineLinkHref: link?.getAttribute("href") ?? "",
      };
    });

    // Also open the pool's Add account popover and verify the machine row is excluded there.
    await page.locator("[data-pool-add-account]").click();
    await page.locator("[data-pool-add-account-popover]").waitFor({ timeout: 10000 });
    const popoverText = await page.locator("[data-pool-add-account-popover]").innerText();
    const popoverClean = !popoverText.includes("workstation-wsl") && !popoverText.includes("Google Antigravity");

    const hasMachineRow = summary.rows.includes("google-antigravity:node-workstation-wsl");
    const ok =
      errors.length === 0 &&
      layout.overflow <= 0 &&
      layout.brokenImages.length === 0 &&
      !hasMachineRow &&
      summary.rows.length === 3 &&
      summary.title.includes("(3)") &&
      summary.defaultTab.includes("3") &&
      summary.machineLinkText === "Computers' own sign-ins are managed in Admin › Harnesses › Machines." &&
      summary.machineLinkHref === "/admin/harnesses?tab=machines" &&
      popoverClean;
    if (!ok) failures += 1;
    console.log(JSON.stringify({ shot: shotName, ok, layout, summary, popoverClean, errors }));
  } catch (err) {
    failures += 1;
    console.log(JSON.stringify({ shot: shotName, error: String(err), errors }));
  }
  await context.close();
}

await browser.close();
process.exit(failures ? 1 : 0);
