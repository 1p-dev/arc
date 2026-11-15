/**
 * The Chat settings modal's layout, measured in a real browser (operator, 2026-11-13: "the modal can be bigger"; frame-layout.ts):
 *
 * - Desktop: a large dialog, 56rem by 44rem at most, kept 2rem off the window's sides and 3rem off its top and bottom,
 *   so it clears the chat's own controls, which float above every dialog; a 14rem rail down its left holding one list
 *   (Frank, 2026-11-16: no This chat / All chats switch, "a single list with a divider showing the change"): This
 *   chat's sections, each a title over the sidebar's rows (its pages), then the "All chats" line and its pages; and
 *   over the pane the open page's place, level with the close, and what the page applies to.
 * - Phone (390px): a sheet the whole width and the whole height under the 52px floating row, rising on the vertical
 *   axis only.
 * - The rows line up: every setting's name, control and default start at one left edge, "Use default" ends at one
 *   right edge, the choices and boxes of a row are one height, the percentage picks are one width, and every past
 *   compaction's figures end at one right edge. Buttons in one row are one size (ui-design).
 *
 * Gateway-agnostic: the page is the chat settings gallery (ui/dev-cards/gallery-chat-settings.tsx: the real chat bar
 * and the real modal, with its Compaction and Pinned items tabs, over a fake gateway and stand-ins for the compaction
 * runtime and the pins). With TEAMS_SHOTS_DIR set, each case is shot, named by TEAMS_SHOTS_TAG, and with
 * TEAMS_SHOTS_THEME=dark in the dark theme. From ui/:
 *
 *   npx playwright test --project=chromium chat-settings-layout.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-chat-settings.html";
/** The phone's floating row (SHELL_PHONE_ROW_PX in ui/src/components/shell/usePhoneShellRow.ts). */
const PHONE_ROW = 44;

type Box = { x: number; y: number; width: number; height: number };

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

async function box(target: Locator): Promise<Box> {
  const found = await target.boundingBox();
  if (!found) throw new Error("no box: the element is not on screen");
  return found;
}

async function boxes(target: Locator): Promise<Box[]> {
  return Promise.all((await target.all()).map((each) => box(each)));
}

/**
 * Opens the gallery with the modal open on a page (Compaction › Settings unless the query names another) and waits
 * for that page: its settings, or for History its list.
 */
async function openModal(page: Page, query: Record<string, string> = {}): Promise<Locator> {
  // TEAMS_SHOTS_THEME=dark draws the gallery dark, for a run that takes the shots in both themes.
  const theme = process.env.TEAMS_SHOTS_THEME === "dark" ? { theme: "dark" } : {};
  const search = new URLSearchParams({ settings: "compaction", ...theme, ...query });
  await page.goto(`${GALLERY}?${search}`);
  const dialog = page.locator("[data-chat-settings-dialog]");
  const settings = search.get("settings") ?? "";
  if (settings.startsWith("compaction/history")) {
    await expect(dialog.locator("[data-past-compaction]").first()).toBeVisible({ timeout: 60_000 });
  } else if (settings === "compaction" || settings.startsWith("compaction/")) {
    await expect(dialog.getByRole("heading", { name: "When to compact" })).toBeVisible({ timeout: 60_000 });
  } else {
    await expect(dialog.getByRole("tabpanel")).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(400);
  }
  // Opened from the address, focus lands on the open tab with no press before it, which the browser shows with the
  // keyboard ring; a person opens it with a press, which leaves none, so the shots press the title (focus leaves the
  // tab) and then the open tab, as a pointer does.
  await dialog.locator("h2").first().click();
  await dialog.locator("[role=tab][aria-selected=true]").click();
  // The entrance has finished: the box no longer moves between two frames.
  await expect
    .poll(async () => {
      const first = await box(dialog);
      await page.waitForTimeout(120);
      return JSON.stringify(first) === JSON.stringify(await box(dialog));
    })
    .toBe(true);
  return dialog;
}

const near = (actual: number, expected: number, what: string) =>
  expect(Math.abs(actual - expected), `${what}: ${actual} against ${expected}`).toBeLessThanOrEqual(1);

function sameValue(values: number[], what: string): void {
  for (const value of values) near(value, values[0], what);
}

test.describe("on a desktop", () => {
  test.use({ viewport: { width: 1280, height: 860 } });

  test("is a large dialog, 56rem by 44rem, centred, clear of the chat's own controls", async ({ page }) => {
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-desktop");
    const frame = await box(dialog);
    near(frame.width, 896, "width");
    near(frame.height, 704, "height");
    near(frame.x, (1280 - 896) / 2, "left");
    near(frame.y, (860 - 704) / 2, "top");
    expect(await dialog.getAttribute("data-chat-settings-layout")).toBe("rail");

    const controls = await box(page.getByTestId("chat-header-controls"));
    expect(controls.y + controls.height, "the chat's controls end above the dialog").toBeLessThanOrEqual(frame.y);

    const look = await dialog.evaluate((element) => {
      const style = getComputedStyle(element);
      return { radius: style.borderTopLeftRadius, border: style.borderTopWidth, shadow: style.boxShadow };
    });
    expect(look.radius).toBe("20px");
    expect(look.border).toBe("0px");
    expect(look.shadow).not.toBe("none");
  });

  test("keeps 3rem above and below in a short window and 2rem at the sides in a narrow one", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    const dialog = await openModal(page);
    const frame = await box(dialog);
    near(frame.width, 900 - 64, "width");
    near(frame.height, 640 - 96, "height");
    expect(frame.y).toBeGreaterThanOrEqual(48 - 1);
    const controls = await box(page.getByTestId("chat-header-controls"));
    expect(controls.y + controls.height).toBeLessThanOrEqual(frame.y);
  });

  test("has a rail: one list, This chat's titles over their pages, then the All chats line over its pages", async ({ page }) => {
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-desktop-sections");
    const rail = dialog.locator("[data-chat-settings-nav]");
    const railBox = await box(rail);
    near(railBox.width, 224, "rail width");
    near(railBox.height, 704, "rail height");
    const tones = await page.evaluate(() => {
      const paint = (selector: string) => getComputedStyle(document.querySelector(selector)!).backgroundColor;
      return { rail: paint("[data-chat-settings-nav]"), pane: paint("[data-chat-settings-dialog]") };
    });
    expect(tones.rail, "the rail wears the sidebar's tone, apart from the pane's").not.toBe(tones.pane);

    // No choice of area: every page is in the one list. This chat's five rows (four pages under their two titles and
    // Messages, a section of one page, which stands alone as one item with no title), then All chats' four under its
    // line. The sidebar's 34px rows, one left edge and one width for the titled pages, 2px apart in a section, a title
    // between the sections, and the titles on the rows' text inset, never pressed.
    await expect(dialog.locator("[data-chat-settings-nav]").getByRole("radio"), "no choice of area in the menu").toHaveCount(0);
    const tabs = await boxes(dialog.getByRole("tab"));
    expect(await dialog.getByRole("tab").allTextContents()).toEqual([
      "Settings",
      "History",
      "Pinned",
      "Add",
      "Messages",
      "Display",
      "Security",
      "Messages",
      "Voice",
    ]);
    for (const tab of tabs) near(tab.height, 34, "tab height");
    const titled = tabs.slice(0, 4);
    sameValue(titled.map((tab) => tab.x), "titled pages' left edge");
    sameValue(titled.map((tab) => tab.width), "titled pages' width");
    near(tabs[1].y - (tabs[0].y + tabs[0].height), 2, "gap between pages of a section");
    const titles = dialog.locator("[data-chat-settings-section-title]");
    expect(await titles.allTextContents()).toEqual(["Compaction", "Pinned items"]);
    near(tabs[0].x - (await box(titles.first())).x, 12, "pages' inset under their title");
    const second = await box(titles.nth(1));
    expect(second.y).toBeGreaterThan(tabs[1].y + tabs[1].height);
    expect(second.y + second.height).toBeLessThanOrEqual(tabs[2].y + 1);
    expect(await titles.first().evaluate((element) => element.closest("button, [role=tab]"))).toBeNull();
    // Messages has no title over it and no sub-list inset: its row starts where the titles do, ends where the other
    // rows end, and stands apart from Pinned items' pages as a title would set it.
    const messages = tabs[4];
    near(messages.x, tabs[0].x - 12, "Messages' left edge, the titles'");
    near(messages.x + messages.width, tabs[0].x + tabs[0].width, "Messages' right edge");
    expect(messages.y, "Messages stands apart from Pinned items").toBeGreaterThan(tabs[3].y + tabs[3].height + 2);

    // The All chats line stands between This chat's last row and All chats' first, the width of the rows, its words
    // in the titles' type; All chats' rows are on the rail's edge as Messages is (a titled section's rows sit 12px in
    // from them, their sub-list: Frank, 2026-11-15: "move right a little so it's known it's a sub list").
    const lineLocator = dialog.getByRole("separator", { name: "All chats" });
    const line = await box(lineLocator);
    expect(line.y, "the line under This chat's last row").toBeGreaterThan(messages.y + messages.height + 8);
    expect(line.y + line.height, "the line over All chats' first row").toBeLessThan(tabs[5].y - 8);
    near(line.x, messages.x, "line's left edge, the rows'");
    near(line.x + line.width, messages.x + messages.width, "line's right edge, the rows'");
    expect(await lineLocator.locator("span").nth(1).evaluate((element) => getComputedStyle(element).fontSize)).toBe("12px");
    const allChats = tabs.slice(5);
    sameValue([messages, ...allChats].map((tab) => tab.x), "untitled rows' left edge");
    sameValue([messages, ...allChats].map((tab) => tab.width), "untitled rows' width");
    near(tabs[0].x - allChats[0].x, 12, "titled pages' inset from the rail's edge");
    // The whole list fits the rail at this height: nothing to scroll to.
    expect(await rail.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(0);

    // The pane's title is the page's place (the section, then the page), level with the close button.
    const title = await box(dialog.locator("[data-chat-settings-pane-title]"));
    const close = await box(dialog.getByRole("button", { name: "Close" }));
    near(close.width, 32, "close width");
    near(close.height, 32, "close height");
    near(title.y + title.height / 2, close.y + close.height / 2, "title and close centres");

    await expect(dialog.locator("[data-chat-settings-pane-title]")).toHaveText("CompactionSettings");
    // Under the title, what the page applies to: the list holds both, so the page says which it edits.
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to this chat only.");

    // The keyboard's ring on a page is the site's own, drawn inside the row as the sidebar's rows draw it.
    await dialog.getByRole("button", { name: "Close" }).focus();
    await page.keyboard.press("Shift+Tab");
    const open = dialog.getByRole("tab", { name: "Settings" });
    await expect(open).toBeFocused();
    const ring = await open.evaluate((element) => {
      const style = getComputedStyle(element);
      return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset };
    });
    expect(ring).toEqual({ style: "solid", width: "2px", offset: "-2px" });

    // The arrow keys move through the pages of both sections, over the title between them, and the pane follows.
    await page.keyboard.press("ArrowDown");
    await expect(dialog.getByRole("tab", { name: "History" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(dialog.getByRole("tab", { name: "Pinned" })).toBeFocused();
    await expect(dialog.locator("[data-chat-settings-pane-title]")).toHaveText("Pinned itemsPinned");
    await page.keyboard.press("ArrowUp");
    await expect(dialog.locator("[data-chat-settings-pane-title]")).toHaveText("CompactionHistory");
    // Tab goes on to the close, not into the other section.
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  });

  test("opens on All chats › Display from its address, in the one list, and says on the page which it edits", async ({ page }) => {
    const dialog = await openModal(page, { settings: "all/display" });
    await shoot(page, "chat-settings-desktop-all-chats");
    await expect(dialog.locator("[data-chat-settings-nav]").getByRole("radio"), "no choice of area in the menu").toHaveCount(0);
    await expect(dialog.getByRole("tab")).toHaveCount(9);
    await expect(dialog.getByRole("tablist", { name: "All chats" }).getByRole("tab")).toHaveText(["Display", "Security", "Messages", "Voice"]);
    await expect(dialog.getByRole("tab", { name: "Display" })).toHaveAttribute("aria-selected", "true");
    await expect(dialog.locator("[data-chat-settings-section-title]")).toHaveText(["Compaction", "Pinned items"]);
    // The title keeps the area's name, so All chats › Messages reads apart from This chat's Messages.
    await expect(dialog.locator("[data-chat-settings-pane-title]")).toHaveText("All chatsDisplay");
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to every chat.");
    const frame = await box(dialog);
    near(frame.width, 896, "width");
    near(frame.height, 704, "height");
    // Its rows line up as This chat's do.
    const rows = await boxes(dialog.locator("[data-chat-wide-setting]"));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    sameValue(rows.map((row) => row.x), "row left edge");
    sameValue(rows.map((row) => row.width), "row width");
    const controls = await boxes(dialog.locator("[data-chat-wide-control]"));
    sameValue(controls.map((control) => control.x + control.width), "control's right edge");

    // This chat's Messages, over the line, is the chat's own page.
    await dialog.getByRole("tablist", { name: "Messages" }).getByRole("tab").click();
    await expect(dialog.locator("[data-chat-settings-pane-title]")).toHaveText("Messages");
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to this chat only.");
    // Choosing a This chat page opens it.
    await dialog.getByRole("tab", { name: "Settings" }).click();
    await expect(dialog.getByRole("heading", { name: "When to compact" })).toBeVisible();
  });

  test("lines up its rows: one left edge for names, controls and figures, one right edge for Use default", async ({ page }) => {
    // A 20% trigger and a 30% summary of the chat's own: both rows have Use default.
    const dialog = await openModal(page, { scenario: "clamped" });
    await shoot(page, "chat-settings-desktop-rows");
    const rows = dialog.locator("[data-setting-row]");
    await expect(rows).toHaveCount(3);
    sameValue((await boxes(rows)).map((row) => row.x), "row left edge");
    sameValue((await boxes(rows)).map((row) => row.width), "row width");
    sameValue((await boxes(dialog.locator("[data-setting-row] h4"))).map((title) => title.x), "setting name's left edge");
    sameValue((await boxes(dialog.locator("[data-setting-control]"))).map((control) => control.x), "control's left edge");
    sameValue((await boxes(dialog.locator("[data-setting-meta]"))).map((meta) => meta.x), "figures' left edge");

    const reset = await boxes(dialog.getByRole("button", { name: "Use default" }));
    expect(reset.length).toBeGreaterThanOrEqual(2);
    sameValue(reset.map((button) => button.x + button.width), "Use default's right edge");
    for (const button of reset) near(button.height, 32, "Use default's height");
  });

  test("gives a row's choices and box one height, and the percentage picks one width", async ({ page }) => {
    // The defaults: 95% reads as Other with its box, and the summary in tokens has its box.
    const dialog = await openModal(page);
    for (const name of ["When to compact", "Summary size"]) {
      const row = dialog.getByRole("region", { name });
      const track = await box(row.getByRole("group").first());
      const field = await box(row.getByRole("textbox"));
      near(track.height, 34, `${name}: choices`);
      near(field.height, 34, `${name}: box`);
      const picks = await boxes(row.getByRole("radio").filter({ hasText: /^\d+%$/ }));
      expect(picks.length).toBe(3);
      sameValue(picks.map((pick) => pick.width), `${name}: percentage picks`);
    }
  });

  test("puts Compact now at the top of History as its action, over the past compactions laid out as one list", async ({ page }) => {
    const dialog = await openModal(page, { settings: "compaction/history" });
    const compact = await box(dialog.getByRole("button", { name: "Compact now" }));
    const past = await box(dialog.getByRole("heading", { name: "Past compactions" }));
    expect(compact.y + compact.height, "Compact now stands above the list").toBeLessThan(past.y);
    near(compact.height, 32, "Compact now's height");
    const rows = await box(dialog.locator("[data-past-compactions-list]"));
    near(compact.x + compact.width, rows.x + rows.width, "Compact now ends at the content's right edge");

    await dialog.locator("[data-past-compactions-list]").scrollIntoViewIfNeeded();
    await shoot(page, "chat-settings-desktop-past");
    const items = await boxes(dialog.locator("[data-past-compaction] > button"));
    expect(items.length).toBeGreaterThanOrEqual(3);
    sameValue(items.map((item) => item.x), "past compaction's left edge");
    sameValue(items.map((item) => item.width), "past compaction's width");
    const figures = await boxes(dialog.locator("[data-past-compaction-sizes]"));
    expect(figures.length).toBeGreaterThanOrEqual(2);
    sameValue(figures.map((figure) => figure.x + figure.width), "the figures' right edge");
  });

  test("keeps the keyboard inside, closes on Escape, and gives focus back to the gear", async ({ page }) => {
    await page.goto(GALLERY);
    await expect(page.getByTestId("chat-header-controls")).toBeVisible({ timeout: 60_000 });
    const gear = page.getByRole("button", { name: "Chat settings" });
    await gear.focus();
    await page.keyboard.press("Enter");
    const dialog = page.locator("[data-chat-settings-dialog]");
    await expect(dialog.getByRole("heading", { name: "When to compact" })).toBeVisible({ timeout: 60_000 });
    // The gear opens This chat's first page, with focus on its item.
    await expect(dialog.getByRole("tab", { name: "Settings" })).toBeFocused();
    const inside = () => page.evaluate(() => Boolean(document.activeElement?.closest("[data-chat-settings-dialog]")));
    for (const key of [...Array<string>(30).fill("Tab"), ...Array<string>(30).fill("Shift+Tab")]) {
      await page.keyboard.press(key);
      expect(await inside(), `focus stays in the modal after ${key}`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(gear).toBeFocused();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("is a sheet the whole width and the whole height under the floating row", async ({ page }) => {
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-phone");
    expect(await dialog.getAttribute("data-chat-settings-layout")).toBe("sheet");
    const sheet = await box(dialog);
    near(sheet.x, 0, "left");
    near(sheet.width, 390, "width");
    near(sheet.y, PHONE_ROW, "top");
    near(sheet.y + sheet.height, 844, "bottom");
    const controls = await box(page.getByTestId("chat-header-controls"));
    expect(controls.y + controls.height, "the chat's controls end above the sheet").toBeLessThanOrEqual(sheet.y);

    // It rises on the vertical axis only, and does not scale.
    const enter = await dialog.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        x: style.getPropertyValue("--tw-enter-translate-x").trim(),
        y: style.getPropertyValue("--tw-enter-translate-y").trim(),
        scale: style.getPropertyValue("--tw-enter-scale").trim(),
      };
    });
    expect(["0", "0px"]).toContain(enter.x);
    expect(enter.y).toBe("100%");
    expect(enter.scale).toBe("1");
  });

  test("has its title and close in one row, then a row of tabs per section, the All chats line, and rows that fit", async ({ page }) => {
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-phone-sections");
    const title = await box(dialog.getByRole("heading", { name: "Chat settings" }));
    const close = await box(dialog.getByRole("button", { name: "Close" }));
    near(close.width, 32, "close width");
    expect(close.y).toBeLessThan(title.y + title.height);
    const reach = await box(dialog.locator("[data-chat-settings-close] [data-shell-touch-reach]"));
    near(reach.width, 44, "close's touch reach");

    await expect(dialog.locator("[data-chat-settings-nav]").getByRole("radio"), "no choice of area in the menu").toHaveCount(0);

    // A row per section, its title as the row's label at the left, its tabs beside it on one line; every page in
    // view, none off the sheet's edge. Messages is a third row, one tab with no title, its tab at the others' edge.
    // Then the All chats line, the sheet's content wide, and All chats' four pages in a row of their own under it.
    const rows = dialog.locator("[data-chat-settings-section]");
    await expect(rows).toHaveCount(4);
    expect((await box(rows.first())).y).toBeGreaterThanOrEqual(title.y + title.height);
    const rowTitles = await boxes(dialog.locator("[data-chat-settings-section-title]"));
    sameValue(rowTitles.map((row) => row.x), "row label's left edge");
    expect(rowTitles[1].y).toBeGreaterThan(rowTitles[0].y);
    for (let index = 0; index < 3; index += 1) {
      const tabs = await boxes(rows.nth(index).getByRole("tab"));
      expect(tabs).toHaveLength(index < 2 ? 2 : 1);
      sameValue(tabs.map((tab) => tab.y), "a section's tabs on one line");
      for (const tab of tabs) {
        expect(tab.height, "a tab is a 44px touch target").toBeGreaterThanOrEqual(44);
        expect(tab.x + tab.width, "a tab inside the sheet").toBeLessThanOrEqual(390);
        expect(tab.x).toBeGreaterThan(rowTitles[0].x + rowTitles[0].width);
      }
    }
    const firsts = await Promise.all([0, 1, 2].map((index) => box(rows.nth(index).getByRole("tab").first())));
    sameValue(firsts.map((first) => first.x), "This chat's rows' tabs start at one edge");
    const line = await box(dialog.getByRole("separator", { name: "All chats" }));
    const lastThisChat = await box(rows.nth(2));
    const allRow = await box(rows.nth(3));
    expect(line.y).toBeGreaterThanOrEqual(lastThisChat.y + lastThisChat.height);
    expect(line.y + line.height).toBeLessThanOrEqual(allRow.y);
    near(line.width, 390 - 32, "line's width");
    const allTabs = await boxes(rows.nth(3).getByRole("tab"));
    expect(allTabs).toHaveLength(4);
    sameValue(allTabs.map((tab) => tab.y), "All chats' tabs on one line");
    near(allTabs[0].x, 16, "All chats' first tab at the sheet's content edge");
    for (const tab of allTabs) {
      expect(tab.height, "a tab is a 44px touch target").toBeGreaterThanOrEqual(44);
      expect(tab.x + tab.width, "a tab inside the sheet").toBeLessThanOrEqual(390 - 16 + 1);
    }
    // No horizontal scroll anywhere in the sheet's menu or the sheet itself.
    for (const selector of ["[data-chat-settings-dialog]", "[data-chat-settings-sections]"]) {
      expect(await page.locator(selector).evaluate((element) => element.scrollWidth - element.clientWidth), selector).toBeLessThanOrEqual(0);
    }
    // What the page applies to, at the top of its pane.
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to this chat only.");
    // The sheet's title is a page heading, above the 16px groups of the page under it.
    const sizes = await dialog.evaluate((element) => ({
      title: parseFloat(getComputedStyle(element.querySelector("h2")!).fontSize),
      group: parseFloat(getComputedStyle(element.querySelector("[role=tabpanel] h3")!).fontSize),
    }));
    expect(sizes.title).toBeGreaterThan(sizes.group);

    // Every row's controls stay inside the sheet: nothing runs off its right edge.
    for (const control of await boxes(dialog.locator("[data-setting-control]"))) {
      expect(control.x + control.width).toBeLessThanOrEqual(390);
    }
    const overflow = await dialog.locator("[data-setting-control]").evaluateAll((controls) =>
      controls.map((control) => control.scrollWidth - control.clientWidth),
    );
    for (const extra of overflow) expect(extra).toBeLessThanOrEqual(0);

    // Left and right run through every page, from one row to the next and across the line. With no choice of area,
    // Tab goes from the close straight to the open page.
    await dialog.getByRole("button", { name: "Close" }).focus();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("tab", { name: "Settings" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("tab", { name: "Pinned" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("tab", { name: "Display" })).toBeFocused();
  });

  test("opens on All chats › Display on a phone, its row under the line, every control inside the sheet", async ({ page }) => {
    const dialog = await openModal(page, { settings: "all/display" });
    await shoot(page, "chat-settings-phone-all-chats");
    await expect(dialog.getByRole("tablist", { name: "All chats" }).getByRole("tab")).toHaveText(["Display", "Security", "Messages", "Voice"]);
    await expect(dialog.getByRole("tab", { name: "Display" })).toHaveAttribute("aria-selected", "true");
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to every chat.");
    for (const control of await boxes(dialog.locator("[data-chat-wide-control]"))) {
      expect(control.x + control.width).toBeLessThanOrEqual(390);
    }
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  });
});
