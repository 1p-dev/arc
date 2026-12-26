import { expect, test } from "@playwright/test";
import { chatAnswers } from "./chat-gateway-answers";
import { fakeInboxGateway } from "./inbox-undo-toast-gateway";

/**
 * On a phone the page's assistant is a sheet that goes at once when it closes, with no exit of its own. A message's
 * menu inside it takes about 150 ms to fade. The phone's Back in that time takes the sheet away first, and the page
 * must still take presses. The desktop's Inbox panel is inbox-menu-leaves-page-usable.spec.ts.
 */

const SHEET = "[data-site-assist-sheet]";

for (const gap of [50, 100]) {
  test(`the assistant's sheet: a row of a message's menu, then Back ${gap} ms later`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await fakeInboxGateway(page, chatAnswers).install();
    await page.goto("/agents");
    const ask = page.locator("[data-phone-assist-button]");
    await ask.tap({ timeout: 60_000 });
    const sheet = page.locator(SHEET);
    await expect(sheet.getByText("Line 40.").first()).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(600);
    await sheet.locator('button[title="Message actions"]').last().tap();
    const row = page.getByRole("menuitem", { name: "Copy link" });
    await expect(row).toBeVisible();
    await page.waitForTimeout(400);

    // Back is timed inside the page, from the menu's own closing, so the gap is the one named.
    await page.evaluate(({ sheetSelector, wait }) => {
      const w = window as unknown as { __atBack: string };
      const menu = document.querySelector('[role="menu"]')!;
      new MutationObserver((_, observer) => {
        if (menu.getAttribute("data-state") !== "closed") return;
        observer.disconnect();
        setTimeout(() => {
          w.__atBack = `menu ${menu.isConnected ? "fading" : "gone"}, sheet ${document.querySelector(sheetSelector) ? "open" : "gone"}`;
          history.back();
        }, wait);
      }).observe(menu, { attributes: true, attributeFilter: ["data-state"] });
    }, { sheetSelector: SHEET, wait: gap });
    await row.tap();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.waitForTimeout(600);
    const atBack = await page.evaluate(() => (window as unknown as { __atBack: string }).__atBack);
    console.log(`[seen] ${info.title}: ${atBack}`);
    expect(atBack, "Back came while the menu was fading").toBe("menu fading, sheet open");

    expect.soft(await page.evaluate(() => document.body.style.pointerEvents), "the body's own pointer-events").not.toBe("none");
    // By position, as a finger does: a locator's tap would wait for the button to take presses.
    const box = (await ask.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect.soft(sheet, "a press on the page opens the assistant again").toHaveCount(1, { timeout: 3_000 });
  });
}
