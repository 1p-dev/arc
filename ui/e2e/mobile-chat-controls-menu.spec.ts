/**
 * The chat's controls on a phone, measured in a real browser (Frank, 2026-11-13: "lets move the info and the 3 dots
 * back to the top left bar, and leave this new control just for share and settings.. when share is on the share
 * button should be red (like alerts)"; private-repo/1p/tasks/chat-controls-strip-beside-the-input.md): information
 * and the actions ⋮ stand in the floating lane at the top, as they did before the strip, and there is no room beside
 * the input for the strip, so "Share…" and "Chat settings…" lead the ⋮'s menu. The ⋮ wears a red mark while the chat
 * shares (the waiting count when join requests wait). Nothing of the chat's controls stands above the input, and the
 * composer is untouched: its own ⋮ and buttons are where they were.
 *
 * Gateway-agnostic: the page is the shell-phone gallery (ui/dev-cards/gallery-shell-phone.tsx), the real Thread,
 * composer and ChatHeaderControls in a stand-in shell, served by the dev server Playwright points at:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3471 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=mobile mobile-chat-controls-menu.spec.ts
 */
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-shell-phone.html";
const PHONE = { width: 390, height: 844 } as const;

type Box = { x: number; y: number; width: number; height: number };
const right = (b: Box) => b.x + b.width;
const bottom = (b: Box) => b.y + b.height;

async function boxOf(locator: Locator): Promise<Box> {
  const found = await locator.boundingBox();
  if (!found) throw new Error("not on screen");
  return found;
}

/**
 * A person's pace between steps: a dialog is read before it is closed, and the ⋮ pressed once focus is back on it.
 * Pressed within milliseconds of each other, the reopened menu closed again while the last dialog's and menu's focus
 * hand-offs were still in flight; with 400 ms between steps it held at every step, so the test keeps that pace.
 */
const PACE_MS = 400;

async function open(browser: Browser, baseURL: string | undefined, query = "", size: { width: number; height: number } = PHONE) {
  const context = await browser.newContext({ baseURL, viewport: size, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await page.goto(`${GALLERY}?thread=short${query}`, { timeout: 120_000 });
  await page.getByTestId("chat-header-controls").waitFor({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(1200);
  return { page, close: () => context.close() };
}

const bar = (page: Page) => page.getByTestId("chat-header-controls");
const dots = (page: Page) => bar(page).getByRole("button", { name: "Chat actions" });
const labelsOf = (locator: Locator) => locator.getByRole("button").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label")));
const menuItems = (page: Page) =>
  page.getByRole("menu").getByRole("menuitem").evaluateAll((all) => all.map((item) => (item.textContent ?? "").trim()));
const alertRed = (page: Page) => page.evaluate(() => {
  const probe = document.createElement("span");
  probe.className = "bg-destructive";
  document.body.appendChild(probe);
  const colour = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return colour;
});
const fill = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).backgroundColor);

test("information and the ⋮ stand in the lane at the top, and nothing of the controls stands above the input", async ({ browser, baseURL }) => {
  const { page, close } = await open(browser, baseURL);
  try {
    await expect(bar(page)).toHaveAttribute("data-chat-controls", "menu");
    expect(await page.evaluate(() => {
      const slot = document.querySelector("[data-shell-phone-lane-slot]");
      return !!slot?.querySelector("[data-testid=chat-header-controls]");
    }), "the controls are in the lane").toBe(true);
    expect(await labelsOf(bar(page))).toEqual(["Chat information", "Chat actions"]);
    const b = await boxOf(bar(page));
    expect(b.y, "on the top row's 6px inset").toBeCloseTo(6, 0);
    // No strip beside the input, and no ⋮ above it: the composer area holds only the composer and its pills.
    await expect(page.locator("[data-chat-controls-strip]")).toBeHidden();
    const area = await boxOf(page.locator("[data-thread-composer-area]"));
    const above = await page.evaluate((top) => {
      const hits = [8, 30, 60].map((dx) => document.elementFromPoint(window.innerWidth - dx, top - 20)?.closest("[data-testid=chat-header-controls], [data-chat-controls-strip]"));
      return hits.filter(Boolean).length;
    }, area.y);
    expect(above, "none of the chat's controls just above the input's right corner").toBe(0);
    // The composer's own ⋮ is where it was.
    await expect(page.getByRole("button", { name: "More composer options" })).toBeVisible();
  } finally {
    await close();
  }
});

test("the ⋮ leads with Share… and Chat settings…, then Files and the rest, and each closes back onto it", async ({ browser, baseURL }) => {
  const { page, close } = await open(browser, baseURL);
  try {
    const d = await boxOf(dots(page));
    await dots(page).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await page.waitForTimeout(250);
    const items = await menuItems(page);
    expect(items.slice(0, 4)).toEqual(["Share…", "Chat settings…", "Files", "Rename"]);
    expect(items).toEqual(expect.arrayContaining(["Fork", "Move to folder…", "Move to project…"]));
    expect(items.filter((item) => item === "Chat settings…")).toHaveLength(1);
    const m = await boxOf(menu);
    expect(m.y, "the menu drops down from the ⋮").toBeGreaterThanOrEqual(bottom(d) - 0.5);
    expect(m.x).toBeGreaterThanOrEqual(0);
    expect(right(m), "inside the screen").toBeLessThanOrEqual(PHONE.width + 0.5);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    for (const [item, dialog] of [["Share…", "Share"], ["Chat settings…", "Chat settings"]] as const) {
      await page.waitForTimeout(PACE_MS);
      await dots(page).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.getByRole("menuitem", { name: item }).click();
      await expect(page.getByRole("dialog", { name: dialog })).toBeVisible();
      await page.waitForTimeout(PACE_MS);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: dialog })).toBeHidden();
      await expect(dots(page), `focus back on the ⋮ after ${dialog}`).toBeFocused();
    }

    // The information panel drops down from its own button in the lane.
    await page.waitForTimeout(PACE_MS);
    const info = bar(page).getByRole("button", { name: "Chat information" });
    await info.click();
    const panel = page.getByRole("dialog", { name: "Chat information" });
    await expect(panel).toBeVisible();
    await page.waitForTimeout(250);
    const p = await boxOf(panel);
    expect(p.y, "below the information button").toBeGreaterThanOrEqual(bottom(await boxOf(info)) - 0.5);
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(right(p)).toBeLessThanOrEqual(PHONE.width + 0.5);
    await page.keyboard.press("Escape");

    // The moves open as sheets on a phone.
    await page.waitForTimeout(PACE_MS);
    await dots(page).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.getByRole("menuitem", { name: "Move to folder…" }).click();
    await expect(page.getByRole("dialog", { name: "Move to folder" })).toBeVisible();
  } finally {
    await close();
  }
});

test("while the chat shares the ⋮ wears the alerts' red mark, and the waiting count when requests wait", async ({ browser, baseURL }) => {
  const plain = await open(browser, baseURL);
  try {
    await expect(dots(plain.page).locator("[data-share-menu-mark], [data-share-pill-badge]")).toHaveCount(0);
  } finally {
    await plain.close();
  }
  const shared = await open(browser, baseURL, "&shared=1");
  try {
    const { page } = shared;
    const mark = dots(page).locator("[data-share-menu-mark]");
    await expect(mark).toBeVisible();
    expect(await fill(mark)).toBe(await alertRed(page));
    await expect(dots(page)).toHaveAccessibleName("Chat actions");
    await expect(dots(page)).toHaveAccessibleDescription("Sharing is on");
    // The mark sits on the ⋮'s top right, inside the lane's pill.
    const m = await boxOf(mark);
    const d = await boxOf(dots(page));
    expect(right(m)).toBeCloseTo(right(d), 0);
    expect(m.y).toBeCloseTo(d.y, 0);
    await dots(page).click();
    await expect(page.getByRole("menuitem", { name: "Share…, sharing is on, 1 member" })).toBeVisible();
  } finally {
    await shared.close();
  }
  const waiting = await open(browser, baseURL, "&shared=1&requests=3");
  try {
    const { page } = waiting;
    const badge = dots(page).locator("[data-share-pill-badge]");
    await expect(badge).toHaveText("3");
    expect(await fill(badge)).toBe(await alertRed(page));
    await expect(dots(page)).toHaveAccessibleDescription("Sharing is on, 3 share requests waiting");
  } finally {
    await waiting.close();
  }
});

test("the Live call badge leads the controls' pill in the lane during a call", async ({ browser, baseURL }) => {
  const { page, close } = await open(browser, baseURL, "&call=1");
  try {
    const badge = page.locator("[data-shell-phone-lane-slot] [data-testid=chat-header-controls] [data-live-call-badge]");
    await expect(badge).toBeVisible();
    expect(await bar(page).evaluate((el) => el.firstElementChild?.hasAttribute("data-live-call-badge"))).toBe(true);
  } finally {
    await close();
  }
});

test("a read-only chat has information and a ⋮ that holds only Chat settings…", async ({ browser, baseURL }) => {
  const { page, close } = await open(browser, baseURL, "&readonly=1");
  try {
    expect(await labelsOf(bar(page))).toEqual(["Chat information", "Chat actions"]);
    await dots(page).click();
    expect(await menuItems(page)).toEqual(["Chat settings…"]);
    await page.getByRole("menuitem", { name: "Chat settings…" }).click();
    await expect(page.getByRole("dialog", { name: "Chat settings" })).toBeVisible();
  } finally {
    await close();
  }
});
