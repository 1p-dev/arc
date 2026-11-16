/**
 * Shots of the agent's voice, tidied (Frank, 2026-11-16: "it has gotten a bit messy - plus when fast voice is on then
 * most of the rest of the stuff can be hidden"): Chat settings › All chats › Voice (gallery-chat-settings.tsx with
 * gallery-chat-settings-voice.ts) with Fast voice off (Fast voice, then the source, then the picker, its list bounded)
 * and on (Fast voice, then the "Spoken replies (outside calls)" fold, closed and opened), desktop and phone, light and
 * dark; and the agent page's Voice section (gallery-voice.html) both ways. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-chat-settings-voice.shoot.mjs http://127.0.0.1:3431 ../.local/voice-page-shots
 *
 * It checks what each shot should show, and prints the failed checks and the console errors.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3431";
const out = path.resolve(process.argv[3] ?? "voice-page-shots");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const consoleErrors = [];
const failures = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (ok, what) => {
  if (!ok) failures.push(what);
};

async function open(context, file, query) {
  const page = await context.newPage();
  page.on("pageerror", (error) => consoleErrors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text().slice(0, 300));
  });
  const target = `${base}/dev-cards/${file}?${new URLSearchParams(query)}`;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(target, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.getByRole("switch", { name: "Fast voice (OpenAI Realtime)" }).waitFor({ timeout: 60_000 });
  await sleep(600);
  return page;
}

const shoot = (page, name) => page.screenshot({ path: path.join(out, `${name}.png`) });

async function checkOff(page, name) {
  const section = page.getByTestId("agent-voice");
  await section.locator("[data-voice-choice]").first().waitFor({ timeout: 30_000 });
  check((await section.getByRole("radio").count()) === 2, `${name}: two source radios`);
  check((await section.getByText(/either way/).count()) === 0, `${name}: no "either way" note`);
  const order = await section.evaluate((root) => {
    const at = (selector) => {
      const el = root.querySelector(selector);
      return el ? el.getBoundingClientRect().top : -1;
    };
    return [at("[data-fast-voice-setting]"), at("[data-voice-source]"), at("[data-voice-picker]")];
  });
  check(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], `${name}: Fast voice, then source, then picker (${order})`);
  const list = section.getByTestId("agent-voice-list");
  const sizes = await list.evaluate((el) => ({ client: el.clientHeight, scroll: el.scrollHeight }));
  check(sizes.scroll > sizes.client + 20, `${name}: the list scrolls inside its surface (${JSON.stringify(sizes)})`);
}

async function checkOn(page, name) {
  const section = page.getByTestId("agent-voice");
  const fold = section.getByRole("button", { name: /Spoken replies \(outside calls\)/ });
  await fold.waitFor({ timeout: 30_000 });
  check((await fold.getAttribute("aria-expanded")) === "false", `${name}: fold closed`);
  check((await section.getByRole("radio").count()) === 0, `${name}: no radios while folded`);
  check((await section.getByTestId("agent-voice-list").count()) === 0, `${name}: no list while folded`);
  return fold;
}

try {
  for (const theme of ["light", "dark"]) {
    for (const device of ["desktop", "phone"]) {
      const context = await browser.newContext(
        device === "desktop"
          ? { viewport: { width: 1280, height: 860 }, colorScheme: theme }
          : { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: theme },
      );
      const prefix = device === "desktop" ? "" : "phone-";

      let page = await open(context, "gallery-chat-settings.html", { theme, settings: "all/voice" });
      await checkOff(page, `${prefix}off-${theme}`);
      await shoot(page, `${prefix}voice-fast-off-${theme}`);
      await page.locator("[data-voice-calls]").scrollIntoViewIfNeeded();
      await sleep(250);
      await shoot(page, `${prefix}voice-fast-off-scrolled-${theme}`);
      await page.close();

      page = await open(context, "gallery-chat-settings.html", { theme, settings: "all/voice", fastVoice: "1" });
      const fold = await checkOn(page, `${prefix}on-${theme}`);
      await shoot(page, `${prefix}voice-fast-on-${theme}`);
      await fold.click();
      await page.getByTestId("agent-voice").getByRole("radio").first().waitFor({ timeout: 10_000 });
      await sleep(400);
      await shoot(page, `${prefix}voice-fast-on-open-${theme}`);
      await page.close();

      if (device === "desktop") {
        page = await open(context, "gallery-voice.html", { view: "agent", theme });
        await shoot(page, `agent-page-fast-off-${theme}`);
        await page.close();
        page = await open(context, "gallery-voice.html", { view: "agent", theme, fastVoice: "1" });
        await checkOn(page, `agent-page-on-${theme}`);
        await shoot(page, `agent-page-fast-on-${theme}`);
        await page.close();
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  console.log(JSON.stringify({ failures, consoleErrors }, null, 2));
}
