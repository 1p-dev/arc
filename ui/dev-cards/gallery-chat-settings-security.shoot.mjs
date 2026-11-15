/**
 * Shots of Chat settings › All chats › Security (gallery-chat-settings.tsx with gallery-chat-settings-permissions.ts):
 * Permissions for Mai with its three levels and Set for all agents, the confirmation for a level and the stronger one
 * for Everything, and All chats › Messages as it stands without the key warning. Run vite from `ui/` on a free port
 * first (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then, from `ui/`:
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
  await dialog.locator("h3").first().waitFor({ timeout: 60_000 });
  if (query.settings === "all/security") await dialog.getByRole("radiogroup").waitFor({ timeout: 30_000 });
  await sleep(500);
  // As a person opens it, with a press: no keyboard ring on the open tab.
  await dialog.locator("h2").first().click();
  await dialog.locator("[role=tab][aria-selected=true]").click();
  await sleep(150);
  return { page, dialog };
}

async function confirmFor(dialog, page, level) {
  await dialog.getByRole("switch", { name: "Set for all agents" }).click();
  await sleep(300);
  await dialog.getByRole("radio", { name: new RegExp(`^${level}`) }).click();
  await page.locator("[data-all-agents-confirm]").waitFor({ timeout: 10_000 });
  await sleep(400);
}

const shoot = (page, name) => page.screenshot({ path: path.join(out, `${name}.png`) });

try {
  for (const theme of ["light", "dark"]) {
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: theme });
    let { page, dialog } = await openModal(desktop, { theme, settings: "all/security" });
    await shoot(page, `security-${theme}`);
    await confirmFor(dialog, page, "Everything");
    await shoot(page, `security-confirm-everything-${theme}`);
    await page.close();

    ({ page, dialog } = await openModal(desktop, { theme, settings: "all/security" }));
    await confirmFor(dialog, page, "Conservative");
    await shoot(page, `security-confirm-conservative-${theme}`);
    await page.close();

    ({ page } = await openModal(desktop, { theme, settings: "all/messages" }));
    await shoot(page, `messages-${theme}`);
    await page.close();
    await desktop.close();

    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: theme,
    });
    ({ page, dialog } = await openModal(phone, { theme, settings: "all/security" }));
    await shoot(page, `phone-security-${theme}`);
    await dialog.getByRole("switch", { name: "Warn about keys" }).scrollIntoViewIfNeeded();
    await sleep(250);
    await shoot(page, `phone-security-scrolled-${theme}`);
    await confirmFor(dialog, page, "Everything");
    await shoot(page, `phone-security-confirm-everything-${theme}`);
    await page.close();
    await phone.close();
  }
} finally {
  await browser.close();
  console.log(JSON.stringify({ consoleErrors }, null, 2));
}
