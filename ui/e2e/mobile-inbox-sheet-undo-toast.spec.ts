import { expect, test, type Page } from "@playwright/test";
import { FIRST, NEXT, fakeInboxGateway, pressLandsOn, settled } from "./inbox-undo-toast-gateway";

/**
 * On a phone the Inbox is the corner's sheet, and its Dismiss shows the same toast with Undo, at the top of the
 * screen over the sheet's dim. The toast's Undo can be pressed, the entry is back, and the sheet stays open; a press
 * on the dim still closes the sheet. The desktop's panel is inbox-panel-undo-toast.spec.ts. Set SHOTS_DIR to keep a
 * picture of each step.
 */

const SHOTS = process.env.SHOTS_DIR ?? "";
const UNDO = "[data-sonner-toast] button[data-action]";

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test("the phone's Inbox sheet: Undo after Dismiss brings the entry back, and the sheet stays open", async ({ page }) => {
  test.setTimeout(120_000);
  const gateway = fakeInboxGateway(page);
  await gateway.install();
  await page.goto("/");
  await page.locator("[data-inbox-tray]").first().click({ timeout: 60_000 });
  const sheet = page.locator("[data-bell-sheet]");
  await expect(sheet).toBeVisible();
  await sheet.getByText(FIRST.question).first().click();
  await expect(sheet.getByTestId("inbox-entry-view")).toBeVisible();

  await sheet.getByRole("button", { name: "Dismiss", exact: true }).click();
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Dismissed · Mai will be told in 10s" });
  await expect(toast).toBeVisible();
  await expect(sheet.getByText(NEXT.question).first()).toBeVisible();

  await settled(page, UNDO);
  await shot(page, "phone-1-dismissed-toast");
  const landed = await pressLandsOn(page, UNDO);
  expect(landed.inside, `a press at the Undo lands on ${landed.hit}`).toBe(true);
  await page.locator(UNDO).click({ timeout: 5_000 });
  await expect.poll(() => gateway.calls.filter((c) => c.method === "operator.undoDismiss").map((c) => c.params.requestId)).toEqual([FIRST.id]);
  await expect(toast).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(NEXT.question).first()).toBeVisible();

  await sheet.getByRole("button", { name: "Back to the Inbox" }).click();
  await expect(sheet.locator(`[data-inbox-row="entry:${FIRST.id}"]`)).toBeVisible();
  await expect(sheet.locator(`[data-inbox-row="entry:${NEXT.id}"]`)).toBeVisible();
  await shot(page, "phone-2-undone-entry-back");

  // As before: a press on the dim above the sheet closes it.
  const box = await sheet.boundingBox();
  expect(box && box.y > 40).toBe(true);
  await page.mouse.click(215, Math.round(box!.y / 2));
  await expect(sheet).toHaveCount(0);
});
