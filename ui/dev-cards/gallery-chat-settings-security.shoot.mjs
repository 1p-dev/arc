/**
 * Shots of Chat settings › All chats › Security and Voice (gallery-chat-settings.tsx with
 * gallery-chat-settings-permissions.ts and gallery-chat-settings-voice.ts): Permissions for Mai with Use global default
 * over its three levels, the Global settings line and the Default for all agents under it, the confirmation for a
 * default and the stronger one for Everything; Voice's Calls tab (Mai's voice, the agent page's own voice section) and
 * its All agents tab with the call language picker open; and This chat's side menu, its
 * pages set in under their titles. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-chat-settings-security.shoot.mjs http://127.0.0.1:3431 ../.local/chat-perms-shots
 *
 * It writes the desktop (1280 by 860) and the phone (390 by 844), light and dark, and prints the console errors.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3431";
const out = path.resolve(process.argv[3] ?? "chat-perms-shots");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const consoleErrors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const url = (query) => `${base}/dev-cards/gallery-chat-settings.html?${new URLSearchParams(query)}`;

async function openModal(context, query) {
  const page = await context.newPage();
  page.on("pageerror", (error) => consoleErrors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text().slice(0, 300));
  });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(url(query), { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  const dialog = page.locator("[data-chat-settings-dialog]");
  await dialog.locator(query.settings === "voice/all-agents" ? "[data-voice-all-agents]" : "h3").first().waitFor({ timeout: 60_000 });
  if (query.settings === "all/security") await dialog.getByRole("radiogroup").first().waitFor({ timeout: 30_000 });
  if (query.settings === "voice/calls") await dialog.locator("[data-voice-choice]").first().waitFor({ timeout: 30_000 });
  await sleep(500);
  // As a person opens it, with a press: no keyboard ring on the open tab.
  await dialog.locator("h2").first().click();
  await dialog.locator("[role=tab][aria-selected=true]").click();
  await sleep(150);
  return { page, dialog };
}

async function confirmDefault(dialog, page, level) {
  const group = dialog.getByRole("radiogroup", { name: "Default for all agents" });
  await group.scrollIntoViewIfNeeded();
  await group.getByRole("radio", { name: new RegExp(`^${level}`) }).click();
  await page.locator("[data-default-mode-confirm]").waitFor({ timeout: 10_000 });
  await sleep(400);
}

const shoot = (page, name) => page.screenshot({ path: path.join(out, `${name}.png`) });

try {
  for (const theme of ["light", "dark"]) {
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: theme });
    let { page, dialog } = await openModal(desktop, { theme, settings: "voice/calls" });
    await shoot(page, `voice-${theme}`);
    await page.close();
    ({ page, dialog } = await openModal(desktop, { theme, settings: "voice/all-agents" }));
    await shoot(page, `voice-all-agents-${theme}`);
    await dialog.locator("[data-call-language-picker]").click();
    await sleep(400);
    await shoot(page, `voice-language-${theme}`);
    await page.keyboard.press("Escape");
    await page.close();

    ({ page } = await openModal(desktop, { theme, settings: "all/messages" }));
    await shoot(page, `messages-${theme}`);
    await page.close();

    ({ page, dialog } = await openModal(desktop, { theme, settings: "all/security" }));
    await shoot(page, `security-${theme}`);
    await dialog.getByRole("separator", { name: "Global settings" }).scrollIntoViewIfNeeded();
    await sleep(250);
    await shoot(page, `security-scrolled-${theme}`);
    await confirmDefault(dialog, page, "Everything");
    await shoot(page, `security-confirm-everything-${theme}`);
    await page.close();

    ({ page, dialog } = await openModal(desktop, { theme, settings: "all/security" }));
    await confirmDefault(dialog, page, "Conservative");
    await shoot(page, `security-confirm-conservative-${theme}`);
    await page.close();

    ({ page } = await openModal(desktop, { theme, settings: "compaction" }));
    await shoot(page, `this-chat-nav-${theme}`);
    await page.close();
    await desktop.close();

    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: theme,
    });
    ({ page, dialog } = await openModal(phone, { theme, settings: "voice/calls" }));
    await shoot(page, `phone-voice-${theme}`);
    await page.close();
    ({ page, dialog } = await openModal(phone, { theme, settings: "voice/all-agents" }));
    await shoot(page, `phone-voice-all-agents-${theme}`);
    await page.close();

    ({ page, dialog } = await openModal(phone, { theme, settings: "all/security" }));
    await shoot(page, `phone-security-${theme}`);
    await dialog.getByRole("separator", { name: "Global settings" }).scrollIntoViewIfNeeded();
    await sleep(250);
    await shoot(page, `phone-security-scrolled-${theme}`);
    await confirmDefault(dialog, page, "Everything");
    await shoot(page, `phone-security-confirm-everything-${theme}`);
    await page.close();

    ({ page } = await openModal(phone, { theme, settings: "compaction" }));
    await shoot(page, `phone-this-chat-nav-${theme}`);
    await page.close();
    await phone.close();
  }
} finally {
  await browser.close();
  console.log(JSON.stringify({ consoleErrors }, null, 2));
}
