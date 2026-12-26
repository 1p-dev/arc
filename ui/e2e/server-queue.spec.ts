/**
 * Real-browser check for the server-held composer queue (T-1214).
 *
 * Drives the real chat composer and `QueuedMessagesPanel` in Chromium against
 * `dev-cards/gallery-server-queue.html` (which speaks `sessions.messages.open`,
 * `chat.queue.*`, and live `"chat.queue"` pushes) in both light and dark themes.
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { collectAppErrors } from "./no-runtime-noise";

const SHOTS = process.env.SERVER_QUEUE_SHOTS ? path.resolve(process.env.SERVER_QUEUE_SHOTS) : null;

const shoot = async (page: Page, name: string) => {
  if (SHOTS) {
    await page.screenshot({ path: path.join(SHOTS, `${name}.jpg`), type: "jpeg", quality: 75 });
  }
};

for (const theme of ["light", "dark"] as const) {
  test(`server-held composer queue renders live states, edits, removes, pauses, and writes no localStorage (${theme})`, async ({ page }) => {
    const errors = collectAppErrors(page);

    await page.goto(`/dev-cards/gallery-server-queue.html?theme=${theme}`);
    const composer = page.getByPlaceholder("Write to Mai...");
    await expect(composer).toBeVisible();

    // Hydrated from sessions.messages.open.composerQueue: all 4 rows visible.
    await expect(page.getByText("Check the staging receipts first.")).toBeVisible();
    await expect(page.getByText("Also include the duplicate counts in the table.")).toBeVisible();
    await expect(page.getByText("Then summarise the fix for Lumi.")).toBeVisible();
    await expect(page.getByText("Read", { exact: true })).toBeVisible();
    await expect(page.getByText("Joins at the next step").first()).toBeVisible();
    await expect(page.getByText("Next turn")).toHaveCount(0);
    await expect(page.locator('button[title="The agent has already read this"]')).toBeDisabled();

    // Cross-device push appears live without reload.
    await page.evaluate(() => {
      (window as unknown as { __serverQueue: { pushCrossDevice(t: string): void } }).__serverQueue.pushCrossDevice(
        "Added from phone while on the train.",
      );
    });
    await expect(page.getByText("Added from phone while on the train.")).toBeVisible();

    // Queue a new message from the real composer.
    await composer.fill("Include the browser screenshot too.");
    await composer.press("Enter");
    await expect(page.locator("p", { hasText: "Include the browser screenshot too." })).toBeVisible();

    await shoot(page, `server-queue-${theme}-active`);

    // Zero player-one:chat-queue:* keys written to localStorage.
    const queueStorageKeys = await page.evaluate(() =>
      Object.keys(window.localStorage).filter((k) => k.startsWith("player-one:chat-queue:")),
    );
    expect(queueStorageKeys).toEqual([]);

    // Edit the newly queued message in-place via chat.queue.edit.
    await page.locator('button[title="Edit"]').last().click();
    await expect(composer).toHaveValue("Include the browser screenshot too.");
    await composer.fill("Include light and dark screenshots too.");
    await composer.press("Enter");
    await expect(page.locator("p", { hasText: "Include light and dark screenshots too." })).toBeVisible();

    // Remove the delivering steer row via chat.queue.remove.
    await page.locator('button[title="Remove before the agent reads it"]').first().click();
    await expect(page.getByText("Also include the duplicate counts in the table.")).toBeHidden();
    await expect(page.getByText("Message removed. The agent never saw it.")).toBeVisible();

    // Stop doesn't pause the queue. The panel's own Pause does, and shows Paused with Run now and Discard.
    await page.getByRole("button", { name: "Stop reply" }).click();
    await expect(page.getByRole("button", { name: "Stop reply" })).toBeHidden();
    await expect(page.locator("span", { hasText: /^Paused$/ })).toHaveCount(0);
    await page.locator('button[title="Pause queue"]').click();
    await expect(page.locator("span", { hasText: /^Paused$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Run now" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Discard" })).toBeVisible();

    await shoot(page, `server-queue-${theme}-paused`);

    // Disconnect shows Reconnecting; reconnect refreshes via chat.queue.list.
    await page.evaluate(() => {
      (window as unknown as { __serverQueue: { disconnect(): void } }).__serverQueue.disconnect();
    });
    await expect(page.getByText("Reconnecting")).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __serverQueue: { reconnect(): void } }).__serverQueue.reconnect();
    });
    await expect(page.locator("span", { hasText: /^Paused$/ })).toBeVisible();

    const methods = await page.evaluate(() =>
      (window as unknown as { __serverQueue: { log: Array<{ method: string }> } }).__serverQueue.log.map(
        (entry) => entry.method,
      ),
    );
    expect(methods).toContain("sessions.messages.open");
    expect(methods).toContain("chat.queue.enqueue");
    expect(methods).toContain("chat.queue.edit");
    expect(methods).toContain("chat.queue.remove");
    expect(methods).toContain("chat.abort");
    expect(methods).toContain("chat.queue.pause");
    expect(methods).toContain("chat.queue.list");
    expect(errors).toEqual([]);
  });
}
