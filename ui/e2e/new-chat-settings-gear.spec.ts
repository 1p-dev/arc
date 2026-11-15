/**
 * The Chat settings gear on the new chat page, measured in a real browser (Frank, 2026-11-15: "can we put a settings
 * cog (the one in the chat input) somewhere on the new chat page.. maybe in the same place? just a single icon etc").
 *
 * - Desktop, room beside the input: the gear alone in the strip just outside the input's right edge, 8px out, centred
 *   on the input, the strip's 32px button; nothing at the top left.
 * - Desktop, under 875px of thread (a 1024px window with the sidebar pinned): the gear alone on the top-left pill, 10px
 *   down, as a chat's controls stand there; nothing beside the input. An open modal stays open across the line.
 * - Phone: the gear alone in the floating lane's middle, where a chat's controls stand; nothing beside the input.
 * - Pressed, the gear opens Chat settings on All chats (Display, Security, Messages, Voice) with no This chat and no
 *   choice of area, since there is no chat yet.
 *
 * Gateway-agnostic: the pages are the shell galleries' new chat page (ui/dev-cards/gallery-shell.tsx `?page=new`, and
 * gallery-shell-phone.tsx `?thread=new`), the real Thread, composer, NewChatControls and Chat settings modal over a
 * fake gateway, served by the dev server Playwright points at. From ui/, with a server of its own on a free port:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3475 --strictPort --host 127.0.0.1
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3475 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=chromium new-chat-settings-gear.spec.ts
 *
 * NEWCHAT_SHOTS_DIR, when set, takes screenshots of each case in light and dark.
 */
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

const DESKTOP_GALLERY = "/dev-cards/gallery-shell.html";
const PHONE_GALLERY = "/dev-cards/gallery-shell-phone.html";
const STRIP_BUTTON_PX = 32;
const PILL_BUTTON_PX = 26;
const PHONE = { width: 390, height: 844 } as const;

type Box = { x: number; y: number; width: number; height: number };
const right = (b: Box) => b.x + b.width;
const centreY = (b: Box) => b.y + b.height / 2;

async function boxOf(locator: Locator): Promise<Box> {
  const found = await locator.boundingBox();
  if (!found) throw new Error("not on screen");
  return found;
}

async function settle(page: Page) {
  await page.locator(".composer-root").first().waitFor({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(900);
}

async function openDesktop(page: Page, width: number, theme: "light" | "dark" = "light") {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${DESKTOP_GALLERY}?page=new&controls=0&theme=${theme}`, { timeout: 120_000 });
  await settle(page);
}

async function openPhone(browser: Browser, baseURL: string | undefined, theme: "light" | "dark" = "light") {
  const context = await browser.newContext({ baseURL, viewport: PHONE, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await page.goto(`${PHONE_GALLERY}?thread=new&theme=${theme}`, { timeout: 120_000 });
  await settle(page);
  return { page, close: () => context.close() };
}

async function shoot(page: Page, name: string) {
  const dir = process.env.NEWCHAT_SHOTS_DIR;
  if (!dir) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${dir}/${name}.png` });
}

const gears = (page: Page) => page.getByRole("button", { name: "Chat settings" });
const strip = (page: Page) => page.locator("[data-chat-controls-strip]");
const pill = (page: Page) => page.getByTestId("new-chat-controls");
const input = (page: Page) => page.locator(".composer-root").first();
const dialog = (page: Page) => page.getByRole("dialog", { name: "Chat settings" });

/** The open modal holds All chats alone, on Display. */
async function expectAllChatsOnly(page: Page) {
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toHaveAttribute("data-chat-settings-area", "all");
  await expect(dialog(page).getByRole("radiogroup", { name: "Settings for" })).toHaveCount(0);
  await expect(dialog(page).getByText("This chat", { exact: true })).toHaveCount(0);
  expect(await dialog(page).getByRole("tab").allTextContents()).toEqual(["Display", "Security", "Messages", "Voice"]);
  await expect(dialog(page).getByRole("tab", { name: "Display" })).toHaveAttribute("aria-selected", "true");
}

for (const theme of ["light", "dark"] as const) {
  test(`desktop, ${theme}: the gear alone beside the input, centred on it, opening All chats`, async ({ page }) => {
    await openDesktop(page, 1440, theme);
    await expect(gears(page)).toHaveCount(1);
    await expect(pill(page)).toHaveCount(0);
    await expect(strip(page)).toBeVisible();
    await expect(page.getByRole("button", { name: /^Share/ })).toHaveCount(0);

    const s = await boxOf(strip(page));
    const field = await boxOf(input(page));
    expect(s.x - right(field), "8px out from the input's right edge").toBeCloseTo(8, 0);
    expect(Math.abs(centreY(s) - centreY(field)), "centred on the input's height").toBeLessThanOrEqual(1);
    const g = await boxOf(gears(page));
    expect(g.width, "the strip's 32px button").toBeCloseTo(STRIP_BUTTON_PX, 0);
    expect(g.height).toBeCloseTo(STRIP_BUTTON_PX, 0);
    await shoot(page, `desktop-${theme}`);

    await gears(page).hover();
    await shoot(page, `desktop-${theme}-hover`);
    await gears(page).click();
    await expectAllChatsOnly(page);
    await shoot(page, `desktop-${theme}-modal`);
  });
}

test("desktop, under the line: the gear alone on the top-left pill, and an open modal stays open across the line", async ({ page }) => {
  await openDesktop(page, 1024);
  await expect(strip(page)).toBeHidden();
  await expect(pill(page)).toBeVisible();
  const p = await boxOf(pill(page));
  expect(p.y, "10px down").toBeCloseTo(10, 0);
  const g = await boxOf(pill(page).getByRole("button", { name: "Chat settings" }));
  expect(g.width, "the pill's 26px button").toBeCloseTo(PILL_BUTTON_PX, 0);
  await shoot(page, "desktop-narrow-light");

  await pill(page).getByRole("button", { name: "Chat settings" }).click();
  await expectAllChatsOnly(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);
  await expect(dialog(page)).toHaveCount(1);
  await expect(dialog(page)).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.waitForTimeout(400);
  await expect(dialog(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) {
  test(`phone, ${theme}: the gear alone in the lane's middle, opening All chats`, async ({ browser, baseURL }) => {
    const { page, close } = await openPhone(browser, baseURL, theme);
    try {
      const lane = page.locator("[data-shell-phone-lane-slot]");
      const gear = lane.getByRole("button", { name: "Chat settings" });
      await expect(gear).toBeVisible();
      await expect(strip(page)).toBeHidden();
      const g = await boxOf(gear);
      expect(g.y + g.height, "in the lane, above the thread").toBeLessThan(60);
      expect(g.width, "the pill's 26px button").toBeCloseTo(PILL_BUTTON_PX, 0);
      await shoot(page, `phone-${theme}`);

      await gear.tap();
      await expectAllChatsOnly(page);
      await expect(dialog(page)).toHaveAttribute("data-chat-settings-layout", "sheet");
      await shoot(page, `phone-${theme}-modal`);
    } finally {
      await close();
    }
  });
}
