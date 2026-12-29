/**
 * Shots of a chat's own picture, 1280 and 390 wide, light and dark, with invented data:
 *
 * - `list-*`: the chat list with an image, icons, letters and the number of agents;
 * - `menu-*`: a row's menu with "Change picture" (its dots on a phone, a right-click elsewhere);
 * - `picker-*`, `picker-letters-*`: the picker open for a chat, on icons and on letters;
 * - `saved-*`: the row after an icon was picked;
 * - `project-*`: the same picker on a project's page, `before` and `after`. Exits 1 when a pair is not the same picture.
 *
 * From `ui/`. The first line saves the picker the `before` shots show:
 *
 *   git show <commit>:ui/src/components/projects/ProjectAvatarPicker.tsx > dev-cards/ProjectAvatarPicker.before.tsx
 *   VITE_NO_HTTPS=1 npx vite --port 3474 --strictPort --host 127.0.0.1
 *   node dev-cards/gallery-chat-picture.shoot.mjs http://127.0.0.1:3474 <out>
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3474";
const out = path.resolve(process.argv[3] ?? "shots");
mkdirSync(out, { recursive: true });
const failures = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CHAT = "Notes from the Tuesday call";
const BOAT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#9cc4d6"/><path d="M8 25h24l-4 7H12z" fill="#7a4a2b"/><path d="M20 7v16h11z" fill="#fff"/></svg>';

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function withPage(name, [width, height], url, run) {
  const phone = width < 768;
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: phone, hasTouch: phone, locale: "en-GB", timezoneId: "UTC" });
  try {
    await context.clock.setFixedTime(new Date("2026-12-23T15:00:00Z"));
    await context.route("**/__avatars__/chats/*.webp", (route) => route.fulfill({ contentType: "image/svg+xml", body: BOAT }));
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => failures.push(`${name}: ${error.message}`));
    await page.goto(`${base}/dev-cards/${url}`, { waitUntil: "load", timeout: 180_000 });
    await run(page, async (shot) => {
      await page.evaluate(() => document.fonts.ready);
      await sleep(700);
      console.log(`SHOT ${shot}`);
      return page.screenshot({ path: path.join(out, `${shot}.png`), caret: "hide", animations: "disabled" });
    });
  } catch (error) {
    failures.push(`${name}: ${String(error).split("\n")[0]}`);
  } finally {
    await context.close();
  }
}

async function chatShots(size, theme) {
  const phone = size[0] < 768;
  const end = `${size[0]}-${theme}`;
  const url = phone ? `gallery-shell-frame.html?page=chat&pictures=1&theme=${theme}` : `gallery-shell.html?controls=0&state=pinned&pictures=1&theme=${theme}`;
  await withPage(`chat-${end}`, size, url, async (page, snap) => {
    if (phone) await page.locator("[data-sidebar-toggle]").click();
    const title = page.locator("[data-sidebar-chat-row]").getByText(CHAT, { exact: true });
    await title.waitFor();
    await snap(`list-${end}`);
    if (phone) await page.getByRole("button", { name: `${CHAT} chat actions` }).tap();
    else await title.click({ button: "right" });
    const item = page.getByRole("menuitem", { name: "Change picture" });
    await item.waitFor();
    await snap(`menu-${end}`);
    await item.click();
    const dialog = page.getByRole("dialog", { name: "Change picture" });
    await dialog.waitFor();
    await snap(`picker-${end}`);
    await dialog.getByRole("tab", { name: "Letters" }).click();
    await snap(`picker-letters-${end}`);
    await dialog.getByRole("tab", { name: "Icons" }).click();
    await dialog.getByRole("option", { name: "Home", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await sleep(2_500);
    await snap(`saved-${end}`);
  });
}

async function projectShots(size, theme) {
  const shots = { before: [], after: [] };
  for (const when of ["before", "after"]) {
    for (const avatar of ["default", "icon"]) {
      const end = `${avatar}-${size[0]}-${theme}-${when}`;
      await withPage(`project-${end}`, size, `gallery-project-picture.html?theme=${theme}&avatar=${avatar}${when === "before" ? "&before=1" : ""}`, async (page, snap) => {
        const take = async (part) => shots[when].push([`${part}-${avatar}`, await snap(`project-${part}-${end}`)]);
        const button = page.getByRole("button", { name: "Change project avatar" });
        await button.waitFor();
        await take("closed");
        await button.click();
        for (const tab of ["Icons", "Upload", "Initials"]) {
          await page.getByRole("tab", { name: tab }).click();
          await take(tab.toLowerCase());
        }
      });
    }
  }
  for (const [index, [part, picture]] of shots.after.entries()) {
    const same = shots.before[index]?.[1].equals(picture) === true;
    console.log(`${same ? "SAME" : "DIFFERENT"} project ${part} ${size[0]} ${theme}`);
    if (!same) failures.push(`the project's picker changed: ${part} ${size[0]} ${theme}`);
  }
  if (shots.after.length !== 8) failures.push(`project ${size[0]} ${theme}: ${shots.after.length} of 8 shots`);
}

try {
  for (const size of [[1280, 800], [390, 844]]) {
    for (const theme of ["light", "dark"]) {
      await chatShots(size, theme);
      await projectShots(size, theme);
    }
  }
} finally {
  await browser.close();
}
for (const failure of failures) console.log(`FAILED ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
