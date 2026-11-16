/**
 * Shots of an arc's go-ahead in its main chat's information panel (src/components/chat/ArcGoAhead.tsx), on the chat
 * settings gallery as an arc's main chat (`gallery-chat-settings.html?arc=main`): at desktop width before it is given,
 * and at a phone's width after "Give this arc the go-ahead" was pressed. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-arc-go-ahead.shoot.mjs http://127.0.0.1:3431 /path/to/out
 *
 * It writes `arc-approve-desktop.png` and `arc-approve-phone.png`, and prints what a person would notice: the state
 * the panel says, the button's words, sideways scroll and every console error. Meant for a runner
 * (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3431";
const out = path.resolve(process.argv[3] ?? "arc-approve-shots");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(context) {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text().slice(0, 300));
  });
  const url = `${base}/dev-cards/gallery-chat-settings.html?arc=main`;
  // The first load compiles the page on demand.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.waitForSelector('[data-testid="chat-header-controls"]', { timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await sleep(400);
  await page.getByRole("button", { name: "Chat information" }).first().click();
  await page.locator("[data-arc-go-ahead]").waitFor({ timeout: 30_000 });
  await sleep(300);
  return page;
}

async function facts(page, shot) {
  const section = page.locator("[data-arc-go-ahead]");
  return {
    shot,
    state: await section.getAttribute("data-arc-go-ahead"),
    says: (await section.locator("[data-arc-go-ahead-state]").textContent())?.trim(),
    button: (await section.getByRole("button").textContent())?.trim(),
    sideways: await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  };
}

try {
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light" });
  const wide = await open(desktop);
  await wide.screenshot({ path: path.join(out, "arc-approve-desktop.png"), clip: { x: 0, y: 0, width: 520, height: 600 } });
  console.log(JSON.stringify(await facts(wide, "arc-approve-desktop")));
  await desktop.close();

  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: "light",
  });
  const narrow = await open(phone);
  await narrow.locator("[data-arc-go-ahead]").getByRole("button", { name: "Give this arc the go-ahead" }).click();
  await narrow.locator('[data-arc-go-ahead="given"]').waitFor({ timeout: 10_000 });
  await sleep(300);
  await narrow.screenshot({ path: path.join(out, "arc-approve-phone.png") });
  console.log(JSON.stringify(await facts(narrow, "arc-approve-phone")));
  await phone.close();
} finally {
  console.log(JSON.stringify({ errors }));
  await browser.close();
}
