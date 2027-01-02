import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { OPEN_CHAT, OTHER_CHAT, chatAnswers } from "./chat-gateway-answers";
import { FIRST, fakeInboxGateway } from "./inbox-undo-toast-gateway";

/**
 * The page can be used again once the Inbox panel is gone, however fast it went after a menu inside it.
 *
 * A modal layer sets the body's pointer-events to none and puts them back when the last one goes. A closing menu stays
 * mounted for its exit animation (about 150 ms) and the panel has none, so the panel can go first. If nobody then puts
 * the body back, the chat can't be scrolled and nothing outside the message box can be pressed until a reload.
 *
 * The app itself on the dev server, over a stand-in gateway with invented chats. Each test closes the panel in one way
 * a person does, then scrolls the chat with the wheel, types in the message box and presses a chat in the list.
 */

const SCROLLER = "[data-chat-transcript-region] > [class*='overflow-y-auto']";
const PANEL = "[data-inbox-panel]";
/** Longer than any exit animation here, so what is still wrong after it stays wrong. */
const SETTLED_MS = 600;

type Seen = { t: number; what: string };

/** What the page itself saw and when: presses, keys, the menu and the panel going, and the body's own pointer-events. */
async function watch(page: Page) {
  await page.evaluate((panel) => {
    const seen: Array<{ t: number; what: string }> = [];
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const note = (what: string) => seen.push({ t: Math.round(performance.now()), what });
    for (const type of ["pointerdown", "click", "keydown"]) {
      window.addEventListener(type, (event) => note(event instanceof KeyboardEvent ? `key ${event.key}` : type), true);
    }
    const now = () => ({
      panel: document.querySelector(panel) ? "open" : "gone",
      menu: document.querySelector('[role="menu"]')?.getAttribute("data-state") ?? "gone",
      body: document.body.style.pointerEvents || "unset",
    });
    let last = now();
    new MutationObserver(() => {
      const next = now();
      for (const key of ["menu", "panel", "body"] as const) if (next[key] !== last[key]) note(`${key} ${next[key]}`);
      last = next;
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "data-state"] });
  }, PANEL);
}

async function report(page: Page, info: TestInfo) {
  const seen = await page.evaluate(() => (window as unknown as { __seen: Seen[] }).__seen);
  const start = seen[0]?.t ?? 0;
  const line = seen.map((s) => `${s.t - start} ${s.what}`).join(" | ");
  info.annotations.push({ type: "seen", description: line });
  console.log(`[seen] ${info.title}: ${line}`);
}

/** The chat is drawn and stands at its last line, so a scroll up can be measured. */
async function chatSettled(page: Page) {
  await expect(page.getByText("Line 40.").first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => page.locator(SCROLLER).first().evaluate((el) => el.scrollTop)).toBeGreaterThan(600);
}

async function openChat(page: Page) {
  await fakeInboxGateway(page, chatAnswers).install();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/chat/agent/main/aa/${OPEN_CHAT.id}`);
  await chatSettled(page);
}

async function openPanel(page: Page) {
  await page.evaluate(async () => {
    const path = "/src/lib/inbox/inbox-open.ts";
    const { openInbox } = (await import(/* @vite-ignore */ path)) as { openInbox: () => void };
    openInbox();
  });
  await expect(page.locator(PANEL)).toBeVisible();
}

async function openMenu(page: Page, name = "More modes") {
  await page.locator(PANEL).getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  // Its entrance is over, as when a person has read it.
  await page.waitForTimeout(400);
  await watch(page);
}

const middleOf = async (page: Page, selector: string) => {
  const box = (await page.locator(selector).first().boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

/** The page as a person finds it with the panel gone. Soft, so one run names everything that is dead. */
async function expectPageUsable(page: Page, info: TestInfo) {
  await expect(page.locator(PANEL)).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.waitForTimeout(SETTLED_MS);
  await report(page, info);
  expect.soft(await page.evaluate(() => document.body.style.pointerEvents), "the body's own pointer-events").not.toBe("none");

  const scroller = page.locator(SCROLLER).first();
  const before = await scroller.evaluate((el) => el.scrollTop);
  const thread = await middleOf(page, SCROLLER);
  await page.mouse.move(thread.x, thread.y);
  await page.mouse.wheel(0, -500);
  await page.waitForTimeout(500);
  expect.soft(await scroller.evaluate((el) => el.scrollTop), "the wheel scrolls the chat").toBeLessThan(before - 100);

  const box = await middleOf(page, "[data-thread-composer-area] textarea");
  await page.mouse.click(box.x, box.y);
  await page.keyboard.type("still here");
  await expect.soft(page.locator("[data-thread-composer-area] textarea").first(), "the message box takes text").toHaveValue("still here", { timeout: 2_000 });

  // By position, as a person presses: Playwright's own click would wait for the row to take presses.
  const row = (await page.locator("[data-sidebar-chat-row]").filter({ hasText: OTHER_CHAT.title }).first().boundingBox())!;
  await page.mouse.click(row.x + 40, row.y + row.height / 2);
  await expect.soft(page, "a press opens a chat in the list").toHaveURL(new RegExp(OTHER_CHAT.id), { timeout: 3_000 });
}

const GAPS = [50, 100, 200];

test.describe("the page can be used after the Inbox panel and a menu in it close together", () => {
  test.setTimeout(120_000);
  test.beforeEach(async ({ page }) => {
    await openChat(page);
    await openPanel(page);
  });

  for (const gap of GAPS) {
    test(`Escape twice, ${gap} ms apart`, async ({ page }, info) => {
      await openMenu(page);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(gap);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(SETTLED_MS);
      // The second Escape may have gone to the closing menu: a person then presses once more.
      if (await page.locator(PANEL).count()) await page.keyboard.press("Escape");
      await expectPageUsable(page, info);
    });

    test(`one press beside the panel with the menu open, held ${gap} ms`, async ({ page }, info) => {
      await openMenu(page);
      await page.mouse.move(60, 700);
      await page.mouse.down();
      await page.waitForTimeout(gap);
      await page.mouse.up();
      await expectPageUsable(page, info);
    });

    test(`Escape, then the panel's X ${gap} ms later`, async ({ page }, info) => {
      await openMenu(page);
      const x = await middleOf(page, `${PANEL} button[aria-label="Close"]`);
      await page.mouse.move(x.x, x.y);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(gap);
      await page.mouse.click(x.x, x.y);
      await page.waitForTimeout(SETTLED_MS);
      if (await page.locator(PANEL).count()) await page.mouse.click(x.x, x.y);
      await expectPageUsable(page, info);
    });

    test(`a mode picked, then a press beside the panel ${gap} ms later`, async ({ page }, info) => {
      await openMenu(page);
      await page.getByRole("menuitem", { name: "Travelling" }).click();
      await page.waitForTimeout(gap);
      await page.mouse.click(60, 700);
      await expectPageUsable(page, info);
    });
  }

  test("Alert settings, which closes the menu and the panel and changes the page", async ({ page }, info) => {
    await openMenu(page);
    await page.getByRole("menuitem", { name: "Alert settings" }).click();
    await expect(page).toHaveURL(/\/admin\/alerts/);
    await page.waitForTimeout(SETTLED_MS);
    expect.soft(await page.evaluate(() => document.body.style.pointerEvents), "on the settings page").not.toBe("none");
    await page.goBack();
    await chatSettled(page);
    await expectPageUsable(page, info);
  });

  test("an open entry's own menu, then one press beside the panel", async ({ page }, info) => {
    await page.locator(PANEL).getByText(FIRST.question).first().click();
    await openMenu(page, "More for this entry");
    await page.mouse.move(20, 700);
    await page.mouse.down();
    await page.waitForTimeout(100);
    await page.mouse.up();
    await expectPageUsable(page, info);
  });

  test("closing the menu alone leaves the page behind the panel switched off", async ({ page }) => {
    await openMenu(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.waitForTimeout(SETTLED_MS);
    await expect(page.locator(PANEL)).toBeVisible();
    expect(await page.evaluate(() => document.body.style.pointerEvents)).toBe("none");
    expect(await page.evaluate(() => document.elementFromPoint(60, 700)?.hasAttribute("data-inbox-panel-dim") ?? false)).toBe(true);
  });
});
