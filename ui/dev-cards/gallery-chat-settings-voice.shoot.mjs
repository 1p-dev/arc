/**
 * Shots of the agent's voice, tidied (Frank, 2026-11-16: "it has gotten a bit messy - plus when fast voice is on then
 * most of the rest of the stuff can be hidden", then "the voice modal is very messy, it needs tabs i think"): Chat
 * settings › All chats › Voice (gallery-chat-settings.tsx with gallery-chat-settings-voice.ts), its Calls tab with Fast
 * voice off (Fast voice, then the source, then the picker, its list bounded) and on (Fast voice, then the "Spoken
 * replies (outside calls)" fold, closed and opened), then its Voice messages tab (one list of rows whose controls end
 * at one right edge) and its All agents tab, at 1280 and at 390, light and dark; and the agent page's Voice section
 * (gallery-voice.html) both ways. Run vite from `ui/` on a free port first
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

/** A tab of All chats › Voice that is not Calls, which has no Fast voice switch to wait for. */
async function openTab(context, query, ready) {
  const page = await context.newPage();
  page.on("pageerror", (error) => consoleErrors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text().slice(0, 300));
  });
  await page.goto(`${base}/dev-cards/gallery-chat-settings.html?${new URLSearchParams(query)}`, {
    waitUntil: "load",
    timeout: 60_000,
  });
  await page.locator(ready).waitFor({ timeout: 60_000 });
  await sleep(500);
  return page;
}

/** The pane's title, the three tabs under it with `open` chosen, and nothing wider than the window. */
async function checkTabs(page, name, open) {
  const dialog = page.locator("[data-chat-settings-dialog]");
  // The pane's title is drawn on a desktop; a phone's sheet names the open item in its menu instead.
  if ((await dialog.locator("[data-chat-settings-pane-title]").count()) > 0) {
    const title = (await dialog.locator("[data-chat-settings-pane-title]").first().innerText()).replace(/\s+/g, " ");
    check(/All chats\s*›?\s*Voice/.test(title), `${name}: the pane is titled All chats › Voice (${title})`);
  }
  // The pane's pages strip: its tabs, which may fold into a More menu on a phone, so their labels are read as written.
  const strip = dialog.getByRole("navigation", { name: "Voice pages" });
  // Only the strip's own row: the header also holds a hidden measuring copy of the tabs.
  const row = strip.locator("[data-tab-header-tabs] [data-chat-settings-page]");
  const labels = await row.evaluateAll((tabs) => tabs.map((tab) => tab.textContent?.trim()));
  check(
    JSON.stringify(labels) === JSON.stringify(["Calls", "Voice messages", "All agents"]),
    `${name}: three tabs (${labels})`,
  );
  const current = await strip.locator('[data-tab-header-tabs] [data-chat-settings-page][aria-current="page"]').evaluateAll((tabs) =>
    tabs.map((tab) => tab.textContent?.trim()),
  );
  check(current.includes(open), `${name}: ${open} is the open tab (${current})`);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(overflow <= 0, `${name}: nothing wider than the window (${overflow}px over)`);
}

/** Voice messages' rows are one surface, and on a desktop every row's control ends at one right edge. */
async function checkRowsAligned(page, name, desktop) {
  const body = page.locator('[data-testid="voice-options-body"]');
  check((await body.getAttribute("data-layout")) === "rows", `${name}: the voice options are settings rows`);
  if (!desktop) return;
  const rights = await page.evaluate(() =>
    [...document.querySelectorAll("[data-voice-option-control], [data-chat-wide-control]")].map((el) =>
      Math.round(el.getBoundingClientRect().right),
    ),
  );
  check(rights.length >= 4 && Math.max(...rights) - Math.min(...rights) <= 1, `${name}: controls end at one edge (${rights})`);
}

async function checkOff(page, name) {
  const section = page.getByTestId("agent-voice");
  // Chat settings' Calls tab keeps the voice under one row, closed: open it to see the source and the voices.
  const row = section.getByRole("button", { name: /^Voice/ });
  if ((await row.count()) > 0) {
    await row.click();
    await sleep(300);
  }
  await section.locator("[data-voice-choice]").first().waitFor({ timeout: 30_000 });
  check((await section.locator("[data-voice-source]").getByRole("radio").count()) === 2, `${name}: two source radios`);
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
  check(!(await section.getByTestId("agent-voice-list").isVisible()), `${name}: no list while folded`);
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

      let page = await open(context, "gallery-chat-settings.html", { theme, settings: "voice/calls" });
      await checkTabs(page, `${prefix}calls-${theme}`, "Calls");
      await checkOff(page, `${prefix}off-${theme}`);
      check(
        (await page.locator("[data-agent-voice-answers]").count()) === 0,
        `${prefix}calls-${theme}: no every-use list in the tab`,
      );
      await shoot(page, `${prefix}voice-fast-off-${theme}`);
      await page.close();

      page = await openTab(context, { theme, settings: "voice/messages" }, "[data-voice-messages]");
      await checkTabs(page, `${prefix}messages-${theme}`, "Voice messages");
      await checkRowsAligned(page, `${prefix}messages-${theme}`, device === "desktop");
      await shoot(page, `${prefix}voice-messages-${theme}`);
      await page.close();

      page = await openTab(context, { theme, settings: "voice/all-agents" }, "[data-voice-all-agents]");
      await checkTabs(page, `${prefix}all-agents-${theme}`, "All agents");
      await shoot(page, `${prefix}voice-all-agents-${theme}`);
      await page.close();

      page = await open(context, "gallery-chat-settings.html", { theme, settings: "voice/calls", fastVoice: "1" });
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
