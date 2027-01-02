/**
 * The Chat settings modal's layout, measured in a real browser (operator, 2026-11-13: "the modal can be bigger"; frame-layout.ts):
 *
 * - Desktop: a large dialog, 64.4rem by 50.6rem at most, kept 2rem off the window's sides and 3rem off its top and bottom,
 *   so it clears the chat's own controls, which float above every dialog; a 14rem rail down its left holding one flat
 *   list of 32px rows (Frank, 2026-11-16: no This chat / All chats switch, "a single list with a divider showing the
 *   change", then "bit too spacious vertically" and the pages as tabs on the right): This chat's items, the "All
 *   chats" line, All chats' items; over the pane the open item's title, level with the close, what the page applies
 *   to, and an item's pages as tabs ("Settings | History"), which stay put as the body scrolls.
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
  test.use({ viewport: { width: 1280, height: 960 } });

  test("is a large dialog, 64.4rem by 50.6rem, centred, clear of the chat's own controls", async ({ page }) => {
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-desktop");
    const frame = await box(dialog);
    near(frame.width, 1030.4, "width");
    near(frame.height, 809.6, "height");
    near(frame.x, (1280 - 1030.4) / 2, "left");
    near(frame.y, (960 - 809.6) / 2, "top");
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

  test("has a rail: one flat list of 32px rows, the All chats line between the areas, and the page's tabs in the pane's header", async ({ page }) => {
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-desktop-sections");
    const rail = dialog.locator("[data-chat-settings-nav]");
    const railBox = await box(rail);
    near(railBox.width, 224, "rail width");
    near(railBox.height, 809.6, "rail height");
    const tones = await page.evaluate(() => {
      const paint = (selector: string) => getComputedStyle(document.querySelector(selector)!).backgroundColor;
      return { rail: paint("[data-chat-settings-nav]"), pane: paint("[data-chat-settings-dialog]") };
    });
    expect(tones.rail, "the rail wears the sidebar's tone, apart from the pane's").not.toBe(tones.pane);

    // No choice of area, no group headers, no sub-lists: This chat's five items, then All chats' four under its line,
    // all 32px rows (the sidebar's) on one left edge and one width, 2px apart.
    await expect(rail.getByRole("radio"), "no choice of area in the menu").toHaveCount(0);
    await expect(rail.getByRole("heading")).toHaveText(["Chat settings"]);
    const tabs = await boxes(rail.getByRole("tab"));
    // This chat's Organisation came in on 25 Nov 2026 (6be9f75723, Frank: Open full map's place is a setting).
    expect(await rail.getByRole("tab").allTextContents()).toEqual([
      "Compaction",
      "Account pool",
      "Pinned items",
      "Messages",
      "Organisation",
      "Display",
      "Security",
      "Messages",
      "Voice",
    ]);
    for (const tab of tabs) near(tab.height, 32, "row height");
    sameValue(tabs.map((tab) => tab.x), "rows' left edge");
    sameValue(tabs.map((tab) => tab.width), "rows' width");
    near(tabs[1].y - (tabs[0].y + tabs[0].height), 2, "gap between rows");
    near(tabs[2].y - (tabs[1].y + tabs[1].height), 2, "gap between rows");

    // The All chats line: 8px of air above and below its 16px, the rows' width, its words in the titles' type.
    const lineLocator = rail.getByRole("separator", { name: "All chats" });
    const line = await box(lineLocator);
    near(line.y, tabs[4].y + tabs[4].height, "line's top, under This chat's last row");
    near(line.y + line.height, tabs[5].y, "line's foot, over All chats' first row");
    near(line.height, 32, "line with its air");
    near(line.x, tabs[0].x, "line's left edge, the rows'");
    near(line.x + line.width, tabs[0].x + tabs[0].width, "line's right edge, the rows'");
    expect(await lineLocator.locator("span").nth(1).evaluate((element) => getComputedStyle(element).fontSize)).toBe("12px");
    // The whole list fits the rail: nothing to scroll to.
    expect(await rail.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(0);

    // Over the pane: the item's title, level with the close, what it applies to, then its pages as tabs, all in the
    // header the body scrolls under.
    const titleLocator = dialog.locator("[data-chat-settings-pane-title]");
    await expect(titleLocator).toHaveText("Compaction");
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to this chat only.");
    const title = await box(titleLocator);
    const close = await box(dialog.getByRole("button", { name: "Close" }));
    near(close.width, 32, "close width");
    near(close.height, 32, "close height");
    near(title.y + title.height / 2, close.y + close.height / 2, "title and close centres");
    const strip = dialog.getByRole("navigation", { name: "Compaction pages" });
    await expect(strip.getByRole("button")).toHaveText(["Settings", "History"]);
    await expect(strip.getByRole("button", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    const stripBox = await box(strip);
    const body = await box(dialog.getByRole("tabpanel"));
    expect(stripBox.y).toBeGreaterThan(title.y + title.height);
    expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(body.y + 1);
    // The first tab's words (16px into the tab) on the title's edge.
    near((await box(strip.getByRole("button", { name: "Settings" }))).x + 16, title.x, "first tab's words on the title's edge");
    // The tabs stay as the body scrolls: they are not in it.
    await dialog.getByRole("tabpanel").evaluate((element) => element.scrollTo(0, 400));
    expect((await box(strip)).y).toBe(stripBox.y);

    // A tab opens its page; the item stays open.
    await strip.getByRole("button", { name: "History" }).click();
    await expect(dialog.locator("[data-past-compaction]").first()).toBeVisible();
    await expect(strip.getByRole("button", { name: "History" })).toHaveAttribute("aria-current", "page");
    await expect(titleLocator).toHaveText("Compaction");
    await expect(rail.getByRole("tab", { name: "Compaction" })).toHaveAttribute("aria-selected", "true");

    // The keyboard's ring on an item is the site's own, drawn inside the row as the sidebar's rows draw it.
    await dialog.getByRole("button", { name: "Close" }).focus();
    await page.keyboard.press("Shift+Tab");
    const open = rail.getByRole("tab", { name: "Compaction" });
    await expect(open).toBeFocused();
    const ring = await open.evaluate((element) => {
      const style = getComputedStyle(element);
      return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset };
    });
    expect(ring).toEqual({ style: "solid", width: "2px", offset: "-2px" });

    // The arrow keys move through the items, and the pane follows, opening an item on its first page.
    await page.keyboard.press("ArrowDown");
    await expect(rail.getByRole("tab", { name: "Account pool" })).toBeFocused();
    await expect(titleLocator).toHaveText("Account pool");
    await page.keyboard.press("ArrowDown");
    await expect(rail.getByRole("tab", { name: "Pinned items" })).toBeFocused();
    await expect(titleLocator).toHaveText("Pinned items");
    await expect(dialog.getByRole("navigation", { name: "Pinned items pages" }).getByRole("button")).toHaveText(["Pinned", "Add"]);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(titleLocator).toHaveText("Compaction");
    // Tab goes on to the close.
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  });

  test("opens on All chats › Display from its address, in the one list, and says on the page which it edits", async ({ page }) => {
    const dialog = await openModal(page, { settings: "all/display" });
    await shoot(page, "chat-settings-desktop-all-chats");
    const rail = dialog.locator("[data-chat-settings-nav]");
    await expect(rail.getByRole("tab")).toHaveCount(9);
    await expect(rail.getByRole("tablist", { name: "All chats" }).getByRole("tab")).toHaveText(["Display", "Security", "Messages", "Voice"]);
    await expect(rail.getByRole("tab", { name: "Display" })).toHaveAttribute("aria-selected", "true");
    // The title keeps the area's name, so All chats › Messages reads apart from This chat's Messages; no page tabs.
    await expect(dialog.locator("[data-chat-settings-pane-title]")).toHaveText("All chatsDisplay");
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to every chat.");
    await expect(dialog.locator("[data-chat-settings-page-tabs]")).toHaveCount(0);
    const frame = await box(dialog);
    near(frame.width, 1030.4, "width");
    near(frame.height, 809.6, "height");
    // Its rows line up as This chat's do.
    const rows = await boxes(dialog.locator("[data-chat-wide-setting]"));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    sameValue(rows.map((row) => row.x), "row left edge");
    sameValue(rows.map((row) => row.width), "row width");
    // A control beside its name ends on the rows' one right edge; one too wide to sit beside it (Organisation's Open
    // full map in, 25 Nov 2026) goes under the name, on the name's left edge, as ChatWideSettingRow lays it out.
    const settings = dialog.locator("[data-chat-wide-setting]");
    const beside: number[] = [];
    for (let index = 0; index < (await settings.count()); index += 1) {
      // The name and its help, the block a control sits beside (centred on it) or under.
      const name = await box(settings.nth(index).locator("h4").first().locator("xpath=.."));
      const control = await box(settings.nth(index).locator("[data-chat-wide-control]"));
      if (control.y >= name.y + name.height) near(control.x, name.x, "a control under its name, on the name's left edge");
      else beside.push(control.x + control.width);
    }
    expect(beside.length).toBeGreaterThanOrEqual(3);
    sameValue(beside, "control's right edge");

    // This chat's Messages, over the line, is the chat's own page.
    await rail.getByRole("tablist", { name: "This chat" }).getByRole("tab", { name: "Messages" }).click();
    await expect(dialog.locator("[data-chat-settings-pane-title]")).toHaveText("Messages");
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to this chat only.");
    // Choosing Compaction opens its first page, Settings.
    await rail.getByRole("tab", { name: "Compaction" }).click();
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
    // The address opens Compaction on its History tab.
    await expect(dialog.getByRole("navigation", { name: "Compaction pages" }).getByRole("button", { name: "History" })).toHaveAttribute("aria-current", "page");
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
    await expect(dialog.getByRole("tab", { name: "Compaction" })).toBeFocused();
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

  test("has its title and close in one row, then a row of items per area, the All chats line, the page's tabs, and rows that fit", async ({ page }) => {
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-phone-sections");
    const title = await box(dialog.getByRole("heading", { name: "Chat settings" }));
    const close = await box(dialog.getByRole("button", { name: "Close" }));
    near(close.width, 32, "close width");
    expect(close.y).toBeLessThan(title.y + title.height);
    const reach = await box(dialog.locator("[data-chat-settings-close] [data-shell-touch-reach]"));
    near(reach.width, 44, "close's touch reach");

    await expect(dialog.locator("[data-chat-settings-nav]").getByRole("radio"), "no choice of area in the menu").toHaveCount(0);

    // A row per area, This chat's five items and All chats' four, each whole inside the sheet, with the All chats line
    // between them; no row label column and no sub-lists. A row wraps when its items are wider than the sheet: This
    // chat's five are, and what doesn't fit goes on under the first line rather than off the edge.
    const rows = dialog.locator("[data-chat-settings-area-items]");
    await expect(rows).toHaveCount(2);
    expect((await box(rows.first())).y).toBeGreaterThanOrEqual(title.y + title.height);
    for (const [index, count] of [[0, 5], [1, 4]] as const) {
      const tabs = await boxes(rows.nth(index).getByRole("tab"));
      expect(tabs).toHaveLength(count);
      // Each line of a row starts at the sheet's content edge.
      for (const tab of tabs) {
        if (!tabs.some((other) => Math.abs(other.y - tab.y) < 1 && other.x < tab.x)) {
          near(tab.x, 16, "a line's first tab at the sheet's content edge");
        }
      }
      // A wrapped line sits straight under the one above, no gap of its own.
      const tops = [...new Set(tabs.map((tab) => Math.round(tab.y)))].sort((a, b) => a - b);
      for (let line = 1; line < tops.length; line += 1) near(tops[line], tops[line - 1] + tabs[0].height, "a wrapped line under the one above");
      for (const tab of tabs) {
        expect(tab.height, "a tab is a 44px touch target").toBeGreaterThanOrEqual(44);
        expect(tab.x + tab.width, "a tab inside the sheet").toBeLessThanOrEqual(390 - 16 + 1);
      }
    }
    expect(await rows.first().getByRole("tab").allTextContents()).toEqual(["Compaction", "Account pool", "Pinned items", "Messages", "Organisation"]);
    const line = await box(dialog.getByRole("separator", { name: "All chats" }));
    const first = await box(rows.first());
    expect(line.y).toBeGreaterThanOrEqual(first.y + first.height - 1);
    expect(line.y + line.height).toBeLessThanOrEqual((await box(rows.nth(1))).y + 1);
    near(line.width, 390 - 32, "line's width");
    // The page's tabs at the top of the pane, under what the page applies to, inside the sheet.
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to this chat only.");
    const strip = dialog.getByRole("navigation", { name: "Compaction pages" });
    await expect(strip.getByRole("button")).toHaveText(["Settings", "History"]);
    for (const tab of await boxes(strip.getByRole("button"))) expect(tab.x + tab.width).toBeLessThanOrEqual(390);
    // No horizontal scroll anywhere in the sheet's menu or the sheet itself.
    for (const selector of ["[data-chat-settings-dialog]", "[data-chat-settings-sections]"]) {
      expect(await page.locator(selector).evaluate((element) => element.scrollWidth - element.clientWidth), selector).toBeLessThanOrEqual(0);
    }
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

    // Left and right run through every item, from one row to the next and across the line. With no choice of area,
    // Tab goes from the close straight to the open item.
    await dialog.getByRole("button", { name: "Close" }).focus();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("tab", { name: "Compaction" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("tab", { name: "Account pool" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("tab", { name: "Pinned items" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("tab", { name: "Organisation" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("tab", { name: "Display" })).toBeFocused();
  });

  test("on a 360px phone, every item whole inside the sheet, nothing to scroll sideways", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const dialog = await openModal(page);
    await shoot(page, "chat-settings-phone-360-sections");
    const tabs = await boxes(dialog.locator("[data-chat-settings-area-items]").getByRole("tab"));
    expect(tabs).toHaveLength(9);
    for (const tab of tabs) {
      expect(tab.x, "a tab inside the sheet").toBeGreaterThanOrEqual(16 - 1);
      expect(tab.x + tab.width, "a tab inside the sheet").toBeLessThanOrEqual(360 - 16 + 1);
    }
    // A label is never cut: each tab's text fits its tab.
    const cut = await dialog.locator("[data-chat-settings-area-items] [role=tab] span").evaluateAll((spans) =>
      spans.map((span) => span.scrollWidth - span.clientWidth),
    );
    for (const extra of cut) expect(extra).toBeLessThanOrEqual(0);
    for (const selector of ["[data-chat-settings-dialog]", "[data-chat-settings-sections]"]) {
      expect(await page.locator(selector).evaluate((element) => element.scrollWidth - element.clientWidth), selector).toBeLessThanOrEqual(0);
    }
  });

  test("opens on All chats › Display on a phone, its row under the line, every control inside the sheet", async ({ page }) => {
    const dialog = await openModal(page, { settings: "all/display" });
    await shoot(page, "chat-settings-phone-all-chats");
    await expect(dialog.getByRole("tablist", { name: "All chats" }).getByRole("tab")).toHaveText(["Display", "Security", "Messages", "Voice"]);
    await expect(dialog.getByRole("tab", { name: "Display" })).toHaveAttribute("aria-selected", "true");
    await expect(dialog.locator("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveText("These apply to every chat.");
    await expect(dialog.locator("[data-chat-settings-page-tabs]")).toHaveCount(0);
    for (const control of await boxes(dialog.locator("[data-chat-wide-control]"))) {
      expect(control.x + control.width).toBeLessThanOrEqual(390);
    }
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  });
});
