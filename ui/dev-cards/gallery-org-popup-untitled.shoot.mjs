/**
 * Shots of the org pop-up with chats that have no title (A-1125-11, 25 Nov 2026: five "Unnamed chat" rows under the
 * operator's chat). It opens `gallery-org-popup.html?untitled=1&empty=1` (no questions, so the tree is in view), where three chats under the Arc manager have no
 * title: one is named by its description, one by its first line, one by its agent. Run vite from `ui/` on a free port
 * first (`VITE_NO_HTTPS=1 npx vite --port 3441 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-org-popup-untitled.shoot.mjs http://127.0.0.1:3441 /path/to/out
 *
 * It writes `org-untitled{,-dark}.png` and `org-untitled-check.json`, and fails when a row says "Unnamed chat", shows a
 * session key, or the page logs an error. Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev
 * machine.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3441";
const out = path.resolve(process.argv[3] ?? "org-untitled-shots");
mkdirSync(out, { recursive: true });

const WANTED = [
  "Collect the open review threads for #245",
  "From the Arc lead: check the runner queue before noon",
  "record-keeper chat",
];
/** The runner's sans-serif is a monospace face: name real sans faces first (gallery-team-view.shoot.mjs). */
const SANS = `body, body * { font-family: "Inter", "Liberation Sans", "DejaVu Sans", "Noto Sans", Arial, sans-serif !important; }`;

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const report = { shots: [], rows: {} };

for (const theme of ["light", "dark"]) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    // A failed load is recorded with its address below, where the response says which.
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
      errors.push(message.text().slice(0, 300));
    }
  });
  page.on("response", (response) => {
    // The dev server's generated avatar has no picture for an agent the gallery's stand-in roster lacks: not this check's.
    if (response.status() >= 400 && !response.url().includes("/__avatars__/generated/")) {
      errors.push(`${response.status()} ${response.url()}`.slice(0, 300));
    }
  });
  const url = `${base}/dev-cards/gallery-org-popup.html?untitled=1&empty=1&theme=${theme}`;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.addStyleTag({ content: SANS });
  const popup = page.getByTestId("org-popup");
  await popup.waitFor({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  for (const name of WANTED) {
    await popup.getByText(name, { exact: false }).first().waitFor({ timeout: 30_000 });
  }
  await popup.getByText(WANTED[2]).first().scrollIntoViewIfNeeded();
  await sleep(500);
  // A long name is cut inside its row, never over the time beside it.
  const overflow = await popup.locator("b[title]").evaluateAll((names) =>
    names.filter((name) => name.scrollWidth > name.clientWidth + 1 && getComputedStyle(name).textOverflow !== "ellipsis").length,
  );
  const text = (await popup.innerText()).replace(/\s+/g, " ");
  report.rows[theme] = {
    named: WANTED.filter((name) => text.includes(name)),
    unnamed: (text.match(/Unnamed chat/g) ?? []).length,
    keys: (text.match(/agent:[a-z0-9-]+:/gi) ?? []).length,
    overflow,
  };
  const shot = path.join(out, `org-untitled${theme === "dark" ? "-dark" : ""}.png`);
  await popup.screenshot({ path: shot });
  report.shots.push(path.basename(shot));
  await context.close();
}

await browser.close();
report.errors = errors;
writeFileSync(path.join(out, "org-untitled-check.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
const failed = Object.values(report.rows).some(
  (row) => row.named.length !== WANTED.length || row.unnamed > 0 || row.keys > 0 || row.overflow > 0,
);
process.exit(failed || errors.length > 0 ? 1 : 0);
