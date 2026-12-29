/**
 * The real chat list, measured in a browser: no row moves while the pointer rests on the list, though the rows'
 * text goes on; what waited takes its place once the pointer has left; and after a load the open chat's row is in view.
 *
 * Gateway-agnostic: the shell gallery (ui/dev-cards/gallery-shell.tsx) with more chats than fit, whose messages arrive
 * over the event stream as `window.__gallerySay(chat, reply, title?)` sends them.
 */
import { expect, test, type Page } from "@playwright/test";

const LIST = "[data-sidebar-chat-list]";
/** The event stream asks every 2.5 s, and a chat the list doesn't hold may wait 3 s more. */
const ARRIVES_MS = 10_000;
const OPEN_CHAT = "Pottery studio timetable";

const row = (page: Page, title: string) => page.locator("[data-sidebar-chat-row]").filter({ has: page.getByText(title, { exact: true }) });
const topOf = async (page: Page, title: string) => (await row(page, title).boundingBox())!.y;
const say = (page: Page, chat: number, reply: string, title?: string) => page.evaluate(
  ([n, text, name]) => (window as unknown as { __gallerySay: (n: number, text: string, name?: string) => void }).__gallerySay(n as number, text as string, name as string | undefined),
  [chat, reply, title] as const,
);

async function open(page: Page, query: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/dev-cards/gallery-shell.html?controls=0&newer=14${query}`, { timeout: 120_000 });
  await row(page, "Newer chat 1").waitFor({ timeout: 60_000 });
}

test("no row moves under a resting pointer, and what waited comes when it has left", async ({ page }) => {
  await open(page, "");
  const under = "Newer chat 4";
  await row(page, under).hover();
  const before = await topOf(page, under);

  await say(page, 300, "Hello.", "A brand new chat");
  await say(page, 106, "Moved up while you looked.");
  // Its text is new, in the place it had.
  await expect(row(page, "Newer chat 6")).toContainText("Moved up while you looked.", { timeout: ARRIVES_MS });
  await page.waitForTimeout(4_000);
  expect(await topOf(page, under)).toBe(before);
  expect(await topOf(page, "Newer chat 6")).toBeGreaterThan(before);
  await expect(row(page, "A brand new chat")).toHaveCount(0);

  await page.mouse.move(900, 400);
  await expect(row(page, "A brand new chat")).toBeVisible({ timeout: ARRIVES_MS });
  await expect.poll(async () => (await topOf(page, "Newer chat 6")) < (await topOf(page, under))).toBe(true);
});

test("no row moves while a chat is dragged", async ({ page }) => {
  await open(page, "");
  const target = "Newer chat 5";
  await row(page, "Newer chat 2").hover();
  await page.mouse.down();
  const box = (await row(page, target).boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 8 });

  await say(page, 300, "Hello.", "A brand new chat");
  await say(page, 106, "Answered during the drag.");
  await expect(row(page, "Newer chat 6")).toContainText("Answered during the drag.", { timeout: ARRIVES_MS });
  await page.waitForTimeout(4_000);
  expect(await topOf(page, target)).toBe(box.y);
  await expect(row(page, "A brand new chat")).toHaveCount(0);

  await page.mouse.up();
  await page.mouse.move(900, 400);
  await expect(row(page, "A brand new chat")).toBeVisible({ timeout: ARRIVES_MS });
});

test("after a load the open chat's row is in view, and the list stays where the person scrolls it", async ({ page }) => {
  await open(page, "&page=chat");
  const list = (await page.locator(LIST).first().boundingBox())!;
  const inView = async () => {
    const box = (await row(page, OPEN_CHAT).boundingBox())!;
    return box.y >= list.y && box.y + box.height <= list.y + list.height;
  };
  await expect.poll(inView).toBe(true);
  await page.mouse.move(list.x + 100, list.y + 300);
  await page.mouse.wheel(0, -5_000);
  await expect.poll(inView).toBe(false);
  await page.waitForTimeout(3_000);
  expect(await inView()).toBe(false);
});
