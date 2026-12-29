import { expect, test, type Page } from "@playwright/test";
import { hitsUnderCorner } from "./header-clearance-probe.mjs";
import { sidebarSelectionBar, trashListPosition } from "./selection-bar-probe.mjs";

/**
 * The two selection bars keep their page still and their count whole (Frank's live checks of 17 Nov, rolls 122 and 123):
 *
 * - Trash: choosing a chat put its three actions on two extra lines at tablet width and pushed the list down 60px. The
 *   list, and the row above it, now stay put at every width, and the actions share one line.
 * - The sidebar: its bar cut the count to "5 se..." at the default sidebar width. The count reads in full; the other
 *   parts give way first.
 *
 * jsdom cannot lay either out, so this measures the real ones: Trash in the header-clearance gallery, and the sidebar in
 * the shell gallery on a chats' page, since no other page has the chat list. Gateway-agnostic; the config's web server
 * serves both.
 */

const GALLERY = "/dev-cards/gallery-header-clearance.html";
const SIDEBAR_GALLERY = "/dev-cards/gallery-shell.html";
const TRASH_WIDTHS = [390, 768, 820, 1024, 1280, 1440];
const SIDEBAR_WIDTHS = [220, 272, 320, 420];
const SIDEBAR_CHATS = [
  "Pottery studio timetable",
  "Trip to Lisbon in March",
  "Quarterly numbers",
  "Reading list for the holiday",
  "Garden plan",
];

/** A chat's row by its title alone: the row's button may also hold the agent's name and the time. */
const chatRow = (page: Page, title: string) => page.locator("[data-sidebar-chat-row]").getByText(title, { exact: true });

/** Ctrl, or Cmd on a Mac, where Ctrl with a click opens the context menu. */
async function chooseSidebarChats(page: Page) {
  for (const title of SIDEBAR_CHATS) await chatRow(page, title).click({ modifiers: ["ControlOrMeta"] });
}

async function openSidebar(page: Page, sidebarWidth: number) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${SIDEBAR_GALLERY}?controls=0&list=${sidebarWidth}`, { timeout: 120_000 });
  await chatRow(page, SIDEBAR_CHATS[0]).waitFor({ timeout: 60_000 });
  // The web fonts swap in when they arrive and change every width in the bar.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${GALLERY}?route=${encodeURIComponent("/trash?scope=all")}`, { timeout: 120_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
  // The page's own lazy chunk and its first reads settle.
  await page.waitForTimeout(1200);
}

for (const width of TRASH_WIDTHS) {
  test(`Trash at ${width}px keeps its list still when a chat is chosen`, async ({ page }) => {
    await open(page, width);
    const before = await page.evaluate(trashListPosition);
    expect(before.listTop).not.toBeNull();

    await page.getByRole("checkbox", { name: /^Select / }).first().click();
    await expect(page.getByRole("button", { name: "Clear selection" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Restore selection (1)" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Delete selection (1)" })).toBeVisible();

    const after = await page.evaluate(trashListPosition);
    expect(after.listTop).toBe(before.listTop);
    expect(after.rowHeight).toBe(before.rowHeight);
    // The title and the three actions lie on one line, and every action is inside the row.
    expect(after.lines).toBe(1);
    expect(after.actionsInRow).toBe(true);
    // And nothing the row draws is under the status corner (a phone's corner stands in the frame's own row).
    if (width >= 768) expect((await page.evaluate(hitsUnderCorner)).hits).toEqual([]);

    // The count reads in full beside the actions.
    await expect(page.getByText("1 selected", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Clear selection" }).click();
    const cleared = await page.evaluate(trashListPosition);
    expect(cleared.listTop).toBe(before.listTop);
    expect(cleared.rowHeight).toBe(before.rowHeight);
  });
}

for (const sidebarWidth of SIDEBAR_WIDTHS) {
  test(`the sidebar's selection bar reads "5 selected" in full at a sidebar ${sidebarWidth}px wide`, async ({ page }) => {
    await openSidebar(page, sidebarWidth);
    await chooseSidebarChats(page);
    await page.mouse.move(700, 500);

    const bar = await page.evaluate(sidebarSelectionBar);
    expect(bar).not.toBeNull();
    expect(bar!.text).toBe("5 selected");
    expect(bar!.clipped).toBe(false);
    expect(bar!.ellipsis).toBe(false);
    expect(bar!.overflow).toBe(false);
    // Every action is still there, each by its name.
    for (const name of ["Hide selected chats", "Move selected chats to a folder", "Move selected chats to a project", "Delete selected chats", "Cancel"]) {
      await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
    }
  });
}

test("the sidebar's count stays whole at 272px with three digits", async ({ page }) => {
  await openSidebar(page, 272);
  await chooseSidebarChats(page);
  await page.mouse.move(700, 500);
  // The same box with the longest count a person is likely to meet.
  await page.evaluate(() => {
    const count = [...document.querySelectorAll("[aria-live=polite]")].find((el) => /^\d+ selected$/.test((el.textContent || "").trim()));
    if (count) count.textContent = "120 selected";
  });
  const bar = await page.evaluate(sidebarSelectionBar);
  expect(bar!.clipped).toBe(false);
  expect(bar!.ellipsis).toBe(false);
  expect(bar!.overflow).toBe(false);
});
