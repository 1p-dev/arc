/**
 * Shots of an arc's go-ahead in its main chat's information panel (src/components/chat/ArcGoAhead.tsx), on the chat
 * settings gallery as an arc's management chat (`gallery-chat-settings.html?arc=main`, a main chat that leads no
 * division, the shape of every arc made since 17 Nov 2026): at desktop width before it is given, and at a phone's
 * width after "Give this arc the go-ahead" was pressed, each in light and in dark. It also opens the old shape
 * (`?arc=old`, a main chat that led the first division itself), which shows it, and a division's lead
 * (`?arc=division`), which does not. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-arc-go-ahead.shoot.mjs http://127.0.0.1:3431 /path/to/out
 *
 * It writes `arc-approve-{desktop,phone}[-dark].png`, and prints what a person would notice: the state the panel
 * says, the button's words, sideways scroll and every console error. Meant for a runner (RUN_ON_IMAGE=browser):
 * never start vite on the dev machine.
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

async function open(context, arc = "main", theme = "light", expectPanel = true) {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text().slice(0, 300));
  });
  const url = `${base}/dev-cards/gallery-chat-settings.html?arc=${arc}&theme=${theme}`;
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
  if (expectPanel) await page.locator("[data-arc-go-ahead]").waitFor({ timeout: 30_000 });
  await sleep(expectPanel ? 300 : 1200);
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
  for (const theme of ["light", "dark"]) {
    const suffix = theme === "dark" ? "-dark" : "";
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: theme });
    const wide = await open(desktop, "main", theme);
    await wide.screenshot({ path: path.join(out, `arc-approve-desktop${suffix}.png`), clip: { x: 0, y: 0, width: 520, height: 600 } });
    console.log(JSON.stringify(await facts(wide, `arc-approve-desktop${suffix}`)));
    await desktop.close();

    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: theme,
    });
    const narrow = await open(phone, "main", theme);
    await narrow.locator("[data-arc-go-ahead]").getByRole("button", { name: "Give this arc the go-ahead" }).click();
    await narrow.locator('[data-arc-go-ahead="given"]').waitFor({ timeout: 10_000 });
    await sleep(300);
    await narrow.screenshot({ path: path.join(out, `arc-approve-phone${suffix}.png`) });
    console.log(JSON.stringify(await facts(narrow, `arc-approve-phone${suffix}`)));
    await phone.close();
  }

  const shapes = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "light" });
  const old = await open(shapes, "old");
  console.log(JSON.stringify(await facts(old, "old-shape-main-chat")));
  const division = await open(shapes, "division", "light", false);
  console.log(JSON.stringify({ shot: "division-lead", goAheadPanels: await division.locator("[data-arc-go-ahead]").count() }));
  await shapes.close();
} finally {
  console.log(JSON.stringify({ errors }));
  await browser.close();
}
