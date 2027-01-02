import { expect, test, type Page } from "@playwright/test";
import { hitsUnderCorner } from "./header-clearance-probe.mjs";

/**
 * A page's first header row stays out from under the floating status corner (Frank, 2026-11-17: Trash's "Delete
 * everything" was hidden behind the search button and the bell). Away from chat the corner is the search button and the
 * bell, 84px from the page column's right edge; the sticky header band widens its end gutter to clear it
 * (`--page-gutter-end`, index.css), and a page with no band starts its title block below the corner's own band.
 *
 * The real pages, one per header pattern, over the header-clearance gallery's stand-in gateway
 * (ui/dev-cards/gallery-header-clearance.tsx), at the tablet and desktop widths that have the desktop corner (a phone's
 * corner stands in the frame's own top row, over no page). Gateway-agnostic; the config's web server serves it.
 */

const GALLERY = "/dev-cards/gallery-header-clearance.html";
const WIDTHS = [768, 1024, 1440];

/** What each route is the reference for. */
const ROUTES = [
  ["/trash?scope=all", "a page's own sticky row, with the selection actions at its end"],
  ["/agents", "the shared tab strip, with a kebab at its end"],
  ["/manage/active-agents/by-project", "a title block with its actions, no sticky band"],
  ["/manage/contacts", "a title block with a filter and an action, no sticky band"],
] as const;

async function open(page: Page, route: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${GALLERY}?route=${encodeURIComponent(route)}`, { timeout: 120_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
  // The page's own lazy chunk and its first reads settle.
  await page.waitForTimeout(1200);
}

for (const [route, what] of ROUTES) {
  for (const width of WIDTHS) {
    test(`${route} at ${width}px draws nothing under the corner (${what})`, async ({ page }) => {
      await open(page, route, width);
      const { corner, hits } = await page.evaluate(hitsUnderCorner);
      // Away from chat, Dashboard and Inbox, the top right is empty while the ribbon is on screen.
      expect(corner).toBe(0);
      expect(hits).toEqual([]);
    });
  }
}

test("Trash's selection actions, at the header's end, stay clear of the corner too", async ({ page }) => {
  await open(page, "/trash?scope=all", 1024);
  await page.getByRole("checkbox", { name: /^Select / }).first().click();
  await expect(page.getByRole("button", { name: "Clear selection" })).toBeVisible();
  const { hits } = await page.evaluate(hitsUnderCorner);
  expect(hits).toEqual([]);
});

test("Trash's Delete everything stands under the title, at the left", async ({ page }) => {
  await open(page, "/trash?scope=all", 1280);
  // The title in the page's own header row: the app rail has a "Trash" too.
  const title = page.locator("[data-page-shell-sticky-header]").getByText("Trash", { exact: true });
  const button = page.getByRole("button", { name: "Delete everything" });
  const [titleBox, buttonBox, iconBox] = [await title.boundingBox(), await button.boundingBox(), await button.locator("svg").boundingBox()];
  expect(titleBox).not.toBeNull();
  expect(buttonBox).not.toBeNull();
  // Below the title line, and its icon on the title's left edge (the button's own padding is pulled back to line them up).
  expect(buttonBox!.y).toBeGreaterThan(titleBox!.y + titleBox!.height);
  expect(Math.abs(iconBox!.x - titleBox!.x)).toBeLessThanOrEqual(1);
});
