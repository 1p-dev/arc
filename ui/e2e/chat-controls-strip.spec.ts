/**
 * The chat's controls on a desktop, measured in a real browser (Frank, 2026-11-13: "lets move the info and the 3 dots
 * back to the top left bar, and leave this new control just for share and settings.. when share is on the share
 * button should be red (like alerts)"; private-repo/1p/tasks/chat-controls-strip-beside-the-input.md).
 *
 * - The top-left bar: information and the actions ⋮ as 26px circles on one floating pill, 10px down, 16px in while the
 *   chat list is pinned and 50px in while it is hidden (clearing the sidebar icon); their panel and menu drop down from
 *   them. The "Live call" badge leads the pill during a call.
 * - The strip: Share above the Chat settings gear, two 32px buttons in one column just outside the input's right edge,
 *   vertically centred on the input (Frank, 2026-11-13: "place in middle"), at rest and as the input grows. While the chat shares, Share is the alerts' red.
 * - Under 875px of thread (a 1024px window with the sidebar pinned) there is no strip: "Share…" and "Chat settings…"
 *   lead the ⋮'s menu, and the ⋮ wears a red mark while the chat shares. An open Chat settings modal stays open as the
 *   width crosses the line.
 *
 * Gateway-agnostic: the page is the shell gallery's chat (ui/dev-cards/gallery-shell.tsx, `?page=chat`), the real
 * Sidebar, Thread, composer and ChatHeaderControls over a fake gateway, served by the dev server Playwright points at.
 * From ui/, with a server of its own on a free port (from a lane worktree, from a config with its own `cacheDir`, as
 * dev-skills/testing-live says):
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3475 --strictPort --host 127.0.0.1
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3475 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=chromium chat-controls-strip.spec.ts
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { RAIL_STRIP_PX } from "../src/components/app-rail/app-rail-measures";

const GALLERY = "/dev-cards/gallery-shell.html";
/** chat-controls-placement.ts: CHAT_STRIP_MIN_THREAD_PX. */
const STRIP_MIN_THREAD_PX = 875;
/** The app rail at the window's left edge. */
const RAIL_PX = RAIL_STRIP_PX.desktop;
const BUTTON_PX = 32;
const BAR_BUTTON_PX = 26;
const STRIP_ORDER = ["Share", "Chat settings"];

type Box = { x: number; y: number; width: number; height: number };
const right = (b: Box) => b.x + b.width;
const bottom = (b: Box) => b.y + b.height;
const centreY = (b: Box) => b.y + b.height / 2;
/** STRIP_SHOTS_DIR, when set (a runner's folder), takes the lane's screenshots of the bottom of the window. */
async function shoot(page: Page, name: string) {
  const dir = process.env.STRIP_SHOTS_DIR;
  if (!dir) return;
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(200);
  const size = page.viewportSize()!;
  await page.screenshot({ path: `${dir}/${name}.png`, clip: { x: 0, y: size.height - 360, width: size.width, height: 360 } });
}

async function boxOf(locator: Locator): Promise<Box> {
  const found = await locator.boundingBox();
  if (!found) throw new Error("not on screen");
  return found;
}

async function openChat(page: Page, { width, height = 900, state = "pinned", query = "" }: { width: number; height?: number; state?: "pinned" | "hidden"; query?: string }) {
  await page.setViewportSize({ width, height });
  // The first load compiles the gallery on demand.
  await page.goto(`${GALLERY}?page=chat&controls=0&state=${state}${query}`, { timeout: 120_000 });
  await page.getByTestId("chat-header-controls").waitFor({ timeout: 60_000 });
  // The composer, or a read-only chat's note in its place.
  await page.locator(".composer-root, [role=note]").first().waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // The thread settles hidden and fades in pinned to its end (useThreadReveal).
  await page.waitForTimeout(900);
}

const bar = (page: Page) => page.getByTestId("chat-header-controls");
const strip = (page: Page) => page.locator("[data-chat-controls-strip]");
const input = (page: Page) => page.locator(".composer-root").first();
const dots = (page: Page) => bar(page).getByRole("button", { name: "Chat actions" });
const labelsOf = (locator: Locator) => locator.getByRole("button").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label")));
/** The page column's left edge: the sidebar's right while it is pinned, the window's while it is hidden. */
const columnLeft = (page: Page) => page.evaluate(() => document.querySelector("[data-shell-page-column]")!.getBoundingClientRect().left);
/** The alerts' red as this page paints it: what an element wearing the bell's `bg-destructive` gets. */
const alertRed = (page: Page) => page.evaluate(() => {
  const probe = document.createElement("span");
  probe.className = "bg-destructive";
  document.body.appendChild(probe);
  const colour = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return colour;
});
const fill = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).backgroundColor);

for (const state of ["pinned", "hidden"] as const) {
  test.describe(`sidebar ${state}, 1440 wide`, () => {
    test("the top-left bar holds information and the ⋮, 10px down, as they stood before the strip", async ({ page }) => {
      await openChat(page, { width: 1440, state });
      await expect(bar(page)).toHaveAttribute("data-chat-controls", "strip");
      expect(await labelsOf(bar(page))).toEqual(["Chat information", "Chat actions"]);
      const b = await boxOf(bar(page));
      const left = await columnLeft(page);
      expect(b.y, "10px down").toBeCloseTo(10, 0);
      expect(b.height, "the floating row's 32px").toBeCloseTo(BUTTON_PX, 0);
      expect(
        b.x - left,
        state === "hidden" ? "50px in, clearing the sidebar icon while the chat list is hidden" : "16px in while the chat list is pinned",
      ).toBeCloseTo(state === "hidden" ? 50 : 16, 0);
      for (const name of ["Chat information", "Chat actions"]) {
        const button = await boxOf(bar(page).getByRole("button", { name }));
        expect(button.width, `${name}: 26px`).toBeCloseTo(BAR_BUTTON_PX, 0);
        expect(button.height, `${name}: 26px`).toBeCloseTo(BAR_BUTTON_PX, 0);
      }
    });

    test("the strip stands just outside the input's right edge, centred on the input: Share above the gear", async ({ page }) => {
      await openChat(page, { width: 1440, state });
      await expect(strip(page)).toBeVisible();
      const s = await boxOf(strip(page));
      const field = await boxOf(input(page));
      expect(s.x - right(field), "8px out from the input's right edge").toBeCloseTo(8, 0);
      expect(Math.abs(centreY(s) - centreY(field)), "centred on the input's height").toBeLessThanOrEqual(1);
      expect(s.y, "inside the input's height").toBeGreaterThanOrEqual(field.y - 0.5);
      expect(bottom(s), "inside the input's height").toBeLessThanOrEqual(bottom(field) + 0.5);
      expect(right(s), "12px or more clear of the window's edge").toBeLessThanOrEqual(1440 - 12 + 0.5);

      expect(await labelsOf(strip(page))).toEqual(STRIP_ORDER);
      const buttons = strip(page).getByRole("button");
      const boxes = await Promise.all(STRIP_ORDER.map((_, i) => boxOf(buttons.nth(i))));
      for (const [i, b] of boxes.entries()) {
        expect(b.width, `${STRIP_ORDER[i]}: 32px wide`).toBeCloseTo(BUTTON_PX, 0);
        expect(b.height, `${STRIP_ORDER[i]}: 32px tall`).toBeCloseTo(BUTTON_PX, 0);
        expect(b.x, `${STRIP_ORDER[i]}: in one column`).toBeCloseTo(boxes[0].x, 0);
        if (i > 0) expect(b.y, `${STRIP_ORDER[i]}: stacked under ${STRIP_ORDER[i - 1]}`).toBeCloseTo(bottom(boxes[i - 1]), 0);
      }
      expect(s.height, "two buttons tall").toBeCloseTo(2 * BUTTON_PX, 0);
      test.info().annotations.push({ type: "heights", description: `strip ${s.height}px, input ${field.height}px` });
      if (state === "pinned") await shoot(page, "desktop-light-at-rest");
    });

    test("the information panel and the menu drop down from their buttons, inside the window", async ({ page }) => {
      await openChat(page, { width: 1440, state });
      const info = bar(page).getByRole("button", { name: "Chat information" });
      await info.click();
      const panel = page.getByRole("dialog", { name: "Chat information" });
      await expect(panel).toBeVisible();
      await page.waitForTimeout(250);
      const p = await boxOf(panel);
      const i = await boxOf(info);
      expect(p.y, "below the information button").toBeGreaterThanOrEqual(bottom(i) - 0.5);
      expect(p.x, "from its left edge").toBeLessThanOrEqual(i.x + 0.5);
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(bottom(p), "inside the window").toBeLessThanOrEqual(900 + 0.5);
      await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();

      await dots(page).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await page.waitForTimeout(250);
      const m = await boxOf(menu);
      const d = await boxOf(dots(page));
      expect(m.y, "below the ⋮").toBeGreaterThanOrEqual(bottom(d) - 0.5);
      expect(bottom(m), "inside the window").toBeLessThanOrEqual(900 + 0.5);
      const items = await menu.getByRole("menuitem").evaluateAll((all) => all.map((item) => (item.textContent ?? "").trim()));
      // Files first, as before; Share is the strip's, and Chat settings… keeps its place after the moves.
      expect(items[0]).toBe("Files");
      expect(items).not.toContain("Share…");
      expect(items.indexOf("Chat settings…")).toBeGreaterThan(items.indexOf("Move to project…"));
      await page.keyboard.press("Escape");
    });
  });
}

// The input grows as people type; the strip follows its height and stays centred on it.
test("the strip stays centred on the input as it grows to three lines, and back at one", async ({ page }) => {
  await openChat(page, { width: 1440 });
  const field = page.locator(".composer-root textarea").first();
  const rest = await boxOf(input(page));
  await field.fill("First line\nSecond line\nThird line");
  await page.waitForTimeout(400);
  const grown = await boxOf(input(page));
  expect(grown.height, "the input grew").toBeGreaterThan(rest.height + 10);
  const s = await boxOf(strip(page));
  expect(s.x - right(grown), "still 8px out from the input's right edge").toBeCloseTo(8, 0);
  expect(Math.abs(centreY(s) - centreY(grown)), "centred on the grown input").toBeLessThanOrEqual(1);
  expect(s.height, "two buttons tall").toBeCloseTo(2 * BUTTON_PX, 0);
  await shoot(page, "desktop-light-three-lines");
  await field.fill("");
  await page.waitForTimeout(400);
  const back = await boxOf(input(page));
  expect(Math.abs(centreY(await boxOf(strip(page))) - centreY(back)), "centred again at rest").toBeLessThanOrEqual(1);
});

test("Share is the alerts' red while the chat shares, and wears the waiting count", async ({ page }) => {
  await openChat(page, { width: 1440, query: "&shared=1&requests=2" });
  const share = strip(page).getByRole("button", { name: /^Sharing is on/ });
  await expect(share).toBeVisible();
  await expect(share).toHaveAccessibleName("Sharing is on, 1 member, 2 requests waiting");
  const red = await alertRed(page);
  expect(await fill(share), "the bell's red").toBe(red);
  const badge = share.locator("[data-share-pill-badge]");
  await expect(badge).toHaveText("2");
  expect(await fill(badge)).toBe(red);
  // The ⋮ wears no mark: Share is in view.
  await expect(dots(page).locator("[data-share-menu-mark], [data-share-pill-badge]")).toHaveCount(0);
});

test("Share is plain while the chat does not share, and its dialog closes back onto it", async ({ page }) => {
  await openChat(page, { width: 1440 });
  const share = strip(page).getByRole("button", { name: "Share" });
  await expect(share).toBeVisible();
  expect(await fill(share)).not.toBe(await alertRed(page));
  await share.click();
  await expect(page.getByRole("dialog", { name: "Share" })).toBeVisible();
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Share" })).toBeHidden();
  await expect(share).toBeFocused();
});

// The strip stands outside the 795px column, past the 720px reading column, beside the input only: at rest at the
// thread's end, with the person's own message last, nothing of the transcript lies under it.
test("nothing in the transcript lies under the strip at rest, with the person's message last", async ({ page }) => {
  await openChat(page, { width: 1440 });
  const field = page.locator(".composer-root textarea").first();
  await field.fill("See you on Wednesday.");
  await field.press("Enter");
  await expect(page.getByText("See you on Wednesday.")).toBeVisible();
  await page.waitForTimeout(900);
  const s = await boxOf(strip(page));
  const under = await page.evaluate((box) => {
    const region = document.querySelector("[data-chat-transcript-region]");
    const scroller = [...(region?.querySelectorAll<HTMLElement>("*") ?? [])].find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    if (!scroller) throw new Error("no thread viewport");
    const view = scroller.getBoundingClientRect();
    const meets = (r: DOMRect) =>
      r.width > 0.5 && r.height > 0.5 && r.right > box.x + 0.5 && r.left < box.x + box.width - 0.5 && r.bottom > box.y + 0.5 && r.top < box.y + box.height - 0.5
      && r.bottom > view.top && r.top < view.bottom;
    const found: string[] = [];
    for (const el of scroller.querySelectorAll<HTMLElement>("*")) {
      if (el.childElementCount > 0 && !(el instanceof HTMLImageElement)) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
      if (meets(el.getBoundingClientRect())) found.push(`${el.tagName.toLowerCase()} ${(el.textContent ?? "").trim().slice(0, 30)}`);
    }
    return found;
  }, s);
  expect(under, "transcript under the strip").toEqual([]);
});

test("the gear opens Chat settings, and a ?settings= address opens it too", async ({ page }) => {
  await openChat(page, { width: 1440 });
  await strip(page).getByRole("button", { name: "Chat settings" }).click();
  await expect(page.getByRole("dialog", { name: "Chat settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  await openChat(page, { width: 1440, query: "&settings=compaction" });
  await expect(page.getByRole("dialog", { name: "Chat settings" })).toBeVisible();
});

test("a read-only chat has information at the top left and the gear alone, centred on its note's line, beside its note", async ({ page }) => {
  await openChat(page, { width: 1440, query: "&readonly=1" });
  expect(await labelsOf(bar(page))).toEqual(["Chat information"]);
  expect(await labelsOf(strip(page))).toEqual(["Chat settings"]);
  const note = await boxOf(page.getByRole("note"));
  const s = await boxOf(strip(page));
  // The note's line is centred in the composer's column, over its 12px foot (pb-3): the gear is centred on the line.
  expect(Math.abs(centreY(s) - (note.y + (note.height - 12) / 2)), "centred on the note's line").toBeLessThanOrEqual(1);
});

test("the Live call badge leads the top-left pill during a call, and is not in the strip", async ({ page }) => {
  await openChat(page, { width: 1440, query: "&call=1" });
  const badge = bar(page).locator("[data-live-call-badge]");
  await expect(badge).toBeVisible();
  expect(await bar(page).evaluate((el) => el.firstElementChild?.hasAttribute("data-live-call-badge"))).toBe(true);
  expect((await boxOf(bar(page))).y, "10px down").toBeCloseTo(10, 0);
  await expect(strip(page).locator("[data-live-call-badge]")).toHaveCount(0);
});

test.describe("a 1024px window with the sidebar pinned (688px of thread)", () => {
  test("no strip: Share… and Chat settings… lead the ⋮'s menu, and each closes back onto the ⋮", async ({ page }) => {
    await openChat(page, { width: 1024, height: 768 });
    await expect(bar(page)).toHaveAttribute("data-chat-controls", "menu");
    await expect(strip(page)).toBeHidden();
    expect(await labelsOf(bar(page))).toEqual(["Chat information", "Chat actions"]);

    await dots(page).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await page.waitForTimeout(250);
    const items = await menu.getByRole("menuitem").evaluateAll((all) => all.map((item) => (item.textContent ?? "").trim()));
    expect(items.slice(0, 4)).toEqual(["Share…", "Chat settings…", "Files", "Rename"]);
    expect(items.filter((item) => item === "Chat settings…")).toHaveLength(1);
    const m = await boxOf(menu);
    const d = await boxOf(dots(page));
    expect(m.y, "below the ⋮").toBeGreaterThanOrEqual(bottom(d) - 0.5);
    expect(right(m), "inside the window").toBeLessThanOrEqual(1024 + 0.5);

    for (const [item, dialog] of [["Share…", "Share"], ["Chat settings…", "Chat settings"]] as const) {
      if (!(await page.getByRole("menu").isVisible())) await dots(page).click();
      await page.getByRole("menuitem", { name: item }).click();
      await expect(page.getByRole("dialog", { name: dialog })).toBeVisible();
      await page.waitForTimeout(400);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: dialog })).toBeHidden();
      await expect(dots(page), `focus back on the ⋮ after ${dialog}`).toBeFocused();
      await page.waitForTimeout(400);
    }
  });

  test("the ⋮ wears a red dot while the chat shares, and the waiting count when requests wait", async ({ page }) => {
    await openChat(page, { width: 1024, height: 768, query: "&shared=1" });
    const red = await alertRed(page);
    const mark = dots(page).locator("[data-share-menu-mark]");
    await expect(mark).toBeVisible();
    expect(await fill(mark)).toBe(red);
    await expect(dots(page)).toHaveAccessibleDescription("Sharing is on");

    await openChat(page, { width: 1024, height: 768, query: "&shared=1&requests=3" });
    const badge = dots(page).locator("[data-share-pill-badge]");
    await expect(badge).toHaveText("3");
    expect(await fill(badge)).toBe(red);
    await dots(page).click();
    await expect(page.getByRole("menuitem", { name: "Share…, sharing is on, 1 member, 3 requests waiting" })).toBeVisible();
  });
});

test("the line is at 875px of thread: the strip from it, Share and the gear in the ⋮ under it", async ({ page }) => {
  for (const width of [STRIP_MIN_THREAD_PX, STRIP_MIN_THREAD_PX - 1]) {
    await openChat(page, { width: width + RAIL_PX, height: 800, state: "hidden" });
    const area = await boxOf(page.locator("[data-thread-composer-area]"));
    // With the list hidden the thread takes all of the window but the app rail's strip.
    expect(area.width, "the thread spans the window beside the rail").toBeCloseTo(width, 0);
    const expected = area.width >= STRIP_MIN_THREAD_PX ? "strip" : "menu";
    await expect(bar(page), `${area.width}px of thread`).toHaveAttribute("data-chat-controls", expected);
    if (expected === "strip") {
      await expect(strip(page)).toBeVisible();
      const s = await boxOf(strip(page));
      expect(right(s), "12px clear of the thread's edge at the line").toBeLessThanOrEqual(right(area) - 12 + 0.5);
    } else {
      await expect(strip(page)).toBeHidden();
    }
  }
});

// The gear owns the modal; the strip keeps one place in the tree at every width, so the modal survives the line.
test("an open Chat settings modal stays open as the window crosses the line and back", async ({ page }) => {
  await openChat(page, { width: 1440, state: "hidden" });
  await strip(page).getByRole("button", { name: "Chat settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Chat settings" });
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 800, height: 900 });
  await page.waitForTimeout(400);
  await expect(bar(page)).toHaveAttribute("data-chat-controls", "menu");
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);
  await expect(bar(page)).toHaveAttribute("data-chat-controls", "strip");
  await expect(dialog).toBeVisible();
});
