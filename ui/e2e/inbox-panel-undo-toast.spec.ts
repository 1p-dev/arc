import { expect, test, type Page } from "@playwright/test";
import { FIRST, NEXT, fakeInboxGateway, pressLandsOn, settled } from "./inbox-undo-toast-gateway";

/**
 * A toast over a modal layer can be pressed. While a dialog is open its library sets the body's pointer-events to
 * none, and the toasts took that on, so a press at a toast went through it to the layer's dim. In the Inbox panel the
 * Undo after Dismiss could not be pressed, its window ran out and the dismissal went (17 Dec 2026).
 *
 * - The panel over a chat: Dismiss, the next entry opens, the toast's Undo is pressed, the entry is back, and the
 *   panel stays open; the dim still covers the page, and the dim, Escape and the X still close the panel.
 * - Another modal dialog, the sidebar's Empty Trash confirm: a toast under it can be pressed too, and the confirm
 *   stays as it was (a press outside it never closes it; Cancel does).
 *
 * The phone's sheet is mobile-inbox-sheet-undo-toast.spec.ts. Set SHOTS_DIR to keep a picture of each step.
 */

const SHOTS = process.env.SHOTS_DIR ?? "";
const UNDO = "[data-sonner-toast] button[data-action]";

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function openInboxPanel(page: Page) {
  await page.evaluate(async () => {
    const path = "/src/lib/inbox/inbox-open.ts";
    const { openInbox } = (await import(/* @vite-ignore */ path)) as { openInbox: () => void };
    openInbox();
  });
}

test.describe("a toast over a modal layer can be pressed", () => {
  test.setTimeout(120_000);

  test("the Inbox panel: Undo after Dismiss brings the entry back, and the panel stays open", async ({ page }) => {
    const gateway = fakeInboxGateway(page);
    await gateway.install();
    await page.goto("/");
    await page.waitForSelector("[data-shell-corner-root]", { timeout: 60_000 });
    await openInboxPanel(page);
    const panel = page.locator("[data-inbox-panel]");
    await expect(panel).toBeVisible();
    await panel.getByText(FIRST.question).first().click();
    await expect(panel.getByTestId("inbox-entry-view")).toBeVisible();

    await panel.getByRole("button", { name: "Dismiss", exact: true }).click();
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Dismissed · Mai will be told in 10s" });
    await expect(toast).toBeVisible();
    // Settling moves on to the next entry that waits.
    await expect(panel.getByText(NEXT.question).first()).toBeVisible();

    // A press at the Undo lands on it, not on the dim.
    await settled(page, UNDO);
    await shot(page, "panel-1-dismissed-toast");
    const landed = await pressLandsOn(page, UNDO);
    expect(landed.inside, `a press at the Undo lands on ${landed.hit}`).toBe(true);
    await page.locator(UNDO).click({ timeout: 5_000 });
    await expect.poll(() => gateway.calls.filter((c) => c.method === "operator.undoDismiss").map((c) => c.params.requestId)).toEqual([FIRST.id]);
    await expect(toast).toHaveCount(0);
    // The panel is still open, on the entry it moved on to.
    await expect(panel).toBeVisible();
    await expect(panel.getByText(NEXT.question).first()).toBeVisible();

    // Back in the list, the entry is back.
    await panel.getByRole("button", { name: "Back to the Inbox" }).click();
    await expect(panel.locator(`[data-inbox-row="entry:${FIRST.id}"]`)).toBeVisible();
    await expect(panel.locator(`[data-inbox-row="entry:${NEXT.id}"]`)).toBeVisible();
    await shot(page, "panel-2-undone-entry-back");

    // The rest of the panel as it was: the dim covers the page round the panel, and the dim, Escape and the X close it.
    const corner = await page.evaluate(() => document.elementFromPoint(8, 8)?.hasAttribute("data-inbox-panel-dim") ?? false);
    expect(corner).toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await openInboxPanel(page);
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: "Close", exact: true }).click();
    await expect(panel).toHaveCount(0);
    await openInboxPanel(page);
    await expect(panel).toBeVisible();
    await page.mouse.click(8, 8);
    await expect(panel).toHaveCount(0);
  });

  test("another modal dialog: a toast under the Empty Trash confirm can be pressed, and the confirm stays", async ({ page }) => {
    await fakeInboxGateway(page).install();
    await page.goto("/");
    await page.getByRole("link", { name: "Trash, 2 chats" }).click({ button: "right", timeout: 60_000 });
    await page.getByRole("menuitem", { name: "Empty Trash now" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Empty Trash now?" });
    await expect(confirm).toBeVisible();

    // A toast with an action while the confirm is open, raised through the app's own Toaster module.
    await page.evaluate(async () => {
      const path = "/src/components/ui/sonner.tsx";
      const { toast } = (await import(/* @vite-ignore */ path)) as {
        toast: (title: string, options: { action: { label: string; onClick: () => void } }) => void;
      };
      const w = window as unknown as { __pressed: number };
      w.__pressed = 0;
      toast("Saved · the agent will be told", { action: { label: "Undo", onClick: () => (w.__pressed += 1) } });
    });
    await expect(page.locator(UNDO)).toBeVisible();

    await settled(page, UNDO);
    await shot(page, "confirm-1-toast-under-confirm");
    const landed = await pressLandsOn(page, UNDO);
    expect(landed.inside, `a press at the Undo lands on ${landed.hit}`).toBe(true);
    await page.locator(UNDO).click({ timeout: 5_000 });
    expect(await page.evaluate(() => (window as unknown as { __pressed: number }).__pressed)).toBe(1);
    // As before: a press outside the confirm never closes it, and Cancel does.
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
  });
});
