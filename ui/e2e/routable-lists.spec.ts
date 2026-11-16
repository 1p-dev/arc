/**
 * The routing list in a real browser: the gallery of the list alone, on fixtures
 * (ui/dev-cards/gallery-routable-lists.tsx), at a desktop width and at 360 px on a touch device.
 *
 * - The line, the two lists and a row's billing chip; no horizontal overflow, nothing of a row outside the row.
 * - A drag of a grip over the lower list lands the row there, and an empty lower list is a generous drop zone.
 * - A click or tap on a grip opens its small menu, a drag does not, and no row has a "More for" button.
 * - Touch targets are 44 px at the phone width: the grip, the button across the line, Test and Effort.
 * - No arrow button; the effort button opens the chat picker's control, and no dropdown is left.
 *
 * With TEAMS_SHOTS_DIR set, the states are shot there, named by viewport and theme. From ui/:
 *
 *   npx playwright test --project=chromium routable-lists.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-routable-lists.html";
const VIEWPORTS = [
  { name: "desktop", width: 1100, height: 900, touch: false },
  { name: "phone", width: 360, height: 780, touch: true },
] as const;

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found, "on screen").not.toBeNull();
  return found!;
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function open(page: Page, only: string) {
  await page.goto(`${GALLERY}?only=${only}`);
  await expect(page.locator("body[data-gallery-ready]")).toHaveCount(1, { timeout: 15_000 });
}

async function dragGrip(page: Page, grip: Locator, to: { x: number; y: number }, release: boolean) {
  const from = await box(grip);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + 12, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 8 });
  if (release) await page.mouse.up();
}

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.name} (${viewport.width} px)`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });

    test("a kind's page: the line, billing chips, no overflow, and a row's parts stay inside it", async ({ page }) => {
      const errors = collectErrors(page);
      await open(page, "kind");
      const upper = page.getByRole("list", { name: "Used automatically", exact: true });
      const lower = page.getByRole("list", { name: "Only when you pick it", exact: true });
      await expect(upper.getByRole("listitem")).toHaveCount(2);
      await expect(lower.getByRole("listitem")).toHaveCount(1);
      expect((await box(upper)).y, "the upper list is above the line").toBeLessThan((await box(lower)).y);
      await expect(upper.getByText("In your plan")).toBeVisible();
      await expect(upper.getByText("Plan, can cost extra")).toBeVisible();
      await expect(lower.getByText("Pay per use")).toBeVisible();
      await expect(page.getByRole("button", { name: /arrow/i })).toHaveCount(0);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, "no horizontal scroll").toBeLessThanOrEqual(0);
      for (const item of await page.getByRole("listitem").all()) {
        const row = await box(item);
        for (const part of await item.getByRole("button").all()) {
          const b = await box(part);
          expect(b.x + b.width, "a control stays inside its row").toBeLessThanOrEqual(row.x + row.width + 1);
          expect(b.x, "a control stays inside its row").toBeGreaterThanOrEqual(row.x - 1);
        }
      }
      await shoot(page, `kind-${viewport.name}`);
      expect(errors).toEqual([]);
    });

    test("a drag over the lower list: it says where it lands, and the row lands there", async ({ page }) => {
      await open(page, "kind");
      const lower = page.getByRole("list", { name: "Only when you pick it", exact: true });
      const lowerBox = await box(lower);
      await dragGrip(page, page.getByLabel("Reorder Gemini image, or press for options"), { x: lowerBox.x + lowerBox.width / 2, y: lowerBox.y + lowerBox.height - 6 }, false);
      await expect(page.locator("[data-drop-line]")).toHaveCount(1);
      await shoot(page, `drag-${viewport.name}`);
      await page.mouse.up();
      await expect(lower.getByRole("listitem")).toHaveCount(2);
      await expect(page.getByRole("list", { name: "Used automatically", exact: true }).getByRole("listitem")).toHaveCount(1);
      await expect(lower.getByRole("listitem").last()).toContainText("Gemini image");
    });

    test("an empty lower list is a generous place to drop, and a button across the line moves a row there", async ({ page }) => {
      await open(page, "empty-lower");
      const zone = page.locator("[data-empty-list=notRoutable]");
      await expect(zone).toContainText("Nothing here. Drag a row down to stop using it automatically.");
      expect((await box(zone)).height, "a drop zone, not a sliver").toBeGreaterThanOrEqual(100);
      await shoot(page, `empty-lower-${viewport.name}`);
      const z = await box(zone);
      await dragGrip(page, page.getByLabel("Reorder gpt-image-2, or press for options"), { x: z.x + z.width / 2, y: z.y + z.height / 2 }, false);
      await expect(zone).toContainText("Drop here to stop using it automatically");
      await shoot(page, `empty-lower-drag-${viewport.name}`);
      await page.mouse.up();
      await expect(page.getByRole("list", { name: "Only when you pick it", exact: true }).getByRole("listitem")).toHaveCount(1);
      await page.getByRole("button", { name: "Use automatically: gpt-image-2" }).click();
      await expect(page.locator("[data-empty-list=notRoutable]")).toBeVisible();
    });

    test("the keyboard moves a focused row across the line and says so", async ({ page }) => {
      await open(page, "kind");
      await page.getByLabel("Reorder Gemini image, or press for options").focus();
      await page.keyboard.press("Alt+ArrowDown");
      await expect(page.getByRole("status")).toContainText("Gemini image: only when you pick it, position 1 of 2");
      await expect(page.getByRole("list", { name: "Only when you pick it", exact: true }).getByRole("listitem")).toHaveCount(2);
    });

    test("a click or tap on the grip opens the menu, there is no more-options button, and the menu moves a row across the line", async ({ page }) => {
      await open(page, "kind");
      await expect(page.getByRole("button", { name: /^More for/ })).toHaveCount(0);
      const grip = page.getByLabel("Reorder Gemini image, or press for options");
      await grip.click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "Move earlier in the order" })).toBeVisible();
      await shoot(page, `grip-menu-${viewport.name}`);
      await menu.getByRole("menuitem", { name: "Only when I pick it" }).click();
      await expect(page.getByRole("list", { name: "Only when you pick it", exact: true }).getByRole("listitem")).toHaveCount(2);
    });

    test("a greyed row keeps its fix and the Test control reads in every state", async ({ page }) => {
      await open(page, "fix");
      await expect(page.getByText("Signed out.")).toBeVisible();
      await expect(page.getByRole("link", { name: "Sign in again" })).toBeVisible();
      await expect(page.getByLabel("Reorder ChatGPT, or press for options")).toBeVisible();
      for (const state of ["idle", "testing", "ok", "fail"]) await expect(page.locator(`[data-test-states] [data-model-test=${state}]`)).toBeVisible();
      await shoot(page, `fix-${viewport.name}`);
    });

    test("Agent Models' default order: no line, and the effort button opens the picker's control", async ({ page }) => {
      await open(page, "chain");
      await expect(page.getByText("Only when you pick it")).toHaveCount(0);
      await expect(page.locator("select")).toHaveCount(0);
      const button = page.getByRole("button", { name: "Effort for Claude Sonnet 5.5: Medium" });
      await shoot(page, `chain-${viewport.name}`);
      await button.click();
      const group = page.getByRole("radiogroup", { name: "Effort for Claude Sonnet 5.5" });
      await expect(group).toBeVisible();
      await shoot(page, `chain-effort-${viewport.name}`);
      await group.getByRole("radio", { name: /^High/ }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Effort for Claude Sonnet 5.5: High" })).toBeVisible();
      await page.getByRole("button", { name: "Effort for Claude Sonnet 5.5: High" }).click();
      await page.getByRole("button", { name: "Use the default" }).click();
      await expect(page.getByRole("button", { name: "Effort for Claude Sonnet 5.5: Default" })).toBeVisible();
    });

    test("the dialog for anything that can bill names who bills and what for", async ({ page }) => {
      await open(page, "dialog");
      await page.locator("[data-open-dialog]").click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("OpenAI bills for this");
      await expect(dialog).toContainText("Spoken replies, Memory search, 31 models");
      await shoot(page, `dialog-${viewport.name}`);
    });

    if (viewport.touch) {
      test("every target is 44 px on a phone", async ({ page }) => {
        await open(page, "kind");
        const targets = [
          page.getByLabel("Reorder gpt-image-2, or press for options"),
          page.getByRole("button", { name: "Only when I pick it: gpt-image-2" }),
          page.getByRole("button", { name: "Use automatically: gpt-image-1" }),
        ];
        for (const target of targets) {
          const b = await box(target);
          expect(Math.round(b.width), await target.getAttribute("aria-label")).toBeGreaterThanOrEqual(44);
          expect(Math.round(b.height), await target.getAttribute("aria-label")).toBeGreaterThanOrEqual(44);
        }
        await open(page, "chain");
        for (const target of [page.getByRole("button", { name: /^Effort for Claude Sonnet 5.5/ }), page.getByRole("button", { name: "Remove model: GPT 5.5", exact: true })]) {
          const b = await box(target);
          expect(Math.round(b.height), await target.getAttribute("aria-label")).toBeGreaterThanOrEqual(44);
        }
        await open(page, "fix");
        const test = await box(page.getByRole("button", { name: "Test Claude" }));
        expect(Math.round(test.height)).toBeGreaterThanOrEqual(44);
      });
    }
  });
}
