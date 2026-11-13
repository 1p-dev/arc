/**
 * The chat's controls beside the input on a desktop, measured in a real browser (Frank, 2026-11-13: "move this to a
 * vertical strip on the right of the chat input", "outside the chat input on the right of it";
 * private-repo/1p/tasks/chat-controls-strip-beside-the-input.md). With the sidebar pinned and hidden: one column
 * just outside the input's right edge, its foot on the input's foot, information, the Chat settings gear, Share and
 * the actions menu as four 32px buttons; the information panel and the menu open above their buttons and to the left,
 * inside the window; nothing of the chat's stands at the conversation's top left, where the "Live call" badge keeps
 * its place during a call. Under 875px of thread (a 1024px window with the sidebar pinned) the controls fold into one
 * ⋮ above the input's right corner, which holds every control and covers nothing at the thread's end.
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

const GALLERY = "/dev-cards/gallery-shell.html";
/** chat-controls-placement.ts: CHAT_STRIP_MIN_THREAD_PX. */
const STRIP_MIN_THREAD_PX = 875;
const BUTTON_PX = 32;
const STRIP_ORDER = ["Chat information", "Chat settings", "Share", "Chat actions"];

type Box = { x: number; y: number; width: number; height: number };
const right = (b: Box) => b.x + b.width;
const bottom = (b: Box) => b.y + b.height;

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

const controls = (page: Page) => page.getByTestId("chat-header-controls");
const input = (page: Page) => page.locator(".composer-root").first();
/** The page column's left edge: the sidebar's right while it is pinned, the window's while it is hidden. */
const columnLeft = (page: Page) => page.evaluate(() => document.querySelector("[data-shell-page-column]")!.getBoundingClientRect().left);

for (const state of ["pinned", "hidden"] as const) {
  test.describe(`sidebar ${state}, 1440 wide`, () => {
    test("the strip stands just outside the input's right edge, its foot on the input's foot, four 32px buttons", async ({ page }) => {
      await openChat(page, { width: 1440, state });
      await expect(controls(page)).toHaveAttribute("data-chat-controls", "strip");
      const strip = await boxOf(controls(page));
      const field = await boxOf(input(page));
      expect(strip.x - right(field), "8px out from the input's right edge").toBeCloseTo(8, 0);
      expect(bottom(strip), "its foot on the input's foot").toBeCloseTo(bottom(field), 0);
      expect(right(strip), "12px or more clear of the window's edge").toBeLessThanOrEqual(1440 - 12 + 0.5);

      const buttons = controls(page).getByRole("button");
      expect(await buttons.evaluateAll((all) => all.map((b) => b.getAttribute("aria-label")))).toEqual(STRIP_ORDER);
      const boxes = await Promise.all(STRIP_ORDER.map((_, i) => boxOf(buttons.nth(i))));
      for (const [i, b] of boxes.entries()) {
        expect(b.width, `${STRIP_ORDER[i]}: 32px wide`).toBeCloseTo(BUTTON_PX, 0);
        expect(b.height, `${STRIP_ORDER[i]}: 32px tall`).toBeCloseTo(BUTTON_PX, 0);
        expect(b.x, `${STRIP_ORDER[i]}: in one column`).toBeCloseTo(boxes[0].x, 0);
        if (i > 0) expect(b.y, `${STRIP_ORDER[i]}: stacked under ${STRIP_ORDER[i - 1]}`).toBeCloseTo(bottom(boxes[i - 1]), 0);
      }
      test.info().annotations.push({ type: "heights", description: `strip ${strip.height}px, input ${field.height}px` });
    });

    test("the information panel and the menu open above their buttons and to the left, inside the window", async ({ page }) => {
      await openChat(page, { width: 1440, state });
      const info = controls(page).getByRole("button", { name: "Chat information" });
      await info.click();
      const panel = page.getByRole("dialog", { name: "Chat information" });
      await expect(panel).toBeVisible();
      await page.waitForTimeout(250);
      const p = await boxOf(panel);
      const i = await boxOf(info);
      expect(bottom(p), "above the information button").toBeLessThanOrEqual(i.y + 0.5);
      expect(p.x, "running to the left of it").toBeLessThan(i.x);
      expect(right(p), "its right edge past the button's").toBeGreaterThanOrEqual(right(i) - 0.5);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(right(p), "8px inside the window").toBeLessThanOrEqual(1440 - 8 + 0.5);
      await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();

      const dots = controls(page).getByRole("button", { name: "Chat actions" });
      await dots.click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await page.waitForTimeout(250);
      const m = await boxOf(menu);
      const d = await boxOf(dots);
      expect(bottom(m), "above the ⋮").toBeLessThanOrEqual(d.y + 0.5);
      expect(m.x, "running to the left of it").toBeLessThan(d.x);
      expect(m.y).toBeGreaterThanOrEqual(0);
      expect(right(m), "8px inside the window").toBeLessThanOrEqual(1440 - 8 + 0.5);
      await expect(menu.getByRole("menuitem").first()).toHaveText("Files");
      await page.keyboard.press("Escape");
    });

    test("nothing of the chat's stands at the conversation's top left", async ({ page }) => {
      await openChat(page, { width: 1440, state });
      const left = await columnLeft(page);
      const found = await page.evaluate((x) => {
        const corner = document.querySelector("[data-thread-top-left]");
        const atTopLeft = [70, 120, 160].map((dx) => document.elementFromPoint(x + dx, 26)?.closest("button, [data-testid=chat-header-controls]") ?? null);
        return { cornerKids: corner ? corner.childElementCount : 0, atTopLeft: atTopLeft.filter(Boolean).length };
      }, left);
      expect(found.cornerKids, "the top-left slot is empty outside a call").toBe(0);
      expect(found.atTopLeft, "no button where the bar stood").toBe(0);
      const strip = await boxOf(controls(page));
      expect(strip.y, "the controls stand down by the input").toBeGreaterThan(900 / 2);
    });

    test("the Live call badge keeps the top left during a call, and is not in the strip", async ({ page }) => {
      await openChat(page, { width: 1440, state, query: "&call=1" });
      const badge = page.locator("[data-chat-live-call-corner]");
      await expect(badge).toBeVisible();
      const b = await boxOf(badge);
      const left = await columnLeft(page);
      expect(b.y, "10px down, as the bar stood").toBeCloseTo(10, 0);
      expect(b.x - left, "16px in while pinned, 50px right of the sidebar icon while hidden").toBeCloseTo(state === "pinned" ? 16 : 50, 0);
      expect(b.height).toBeCloseTo(BUTTON_PX, 0);
      await expect(controls(page).locator("[data-live-call-badge]")).toHaveCount(0);
    });
  });
}

// The strip rises about 40px above the input, just outside the 795px column: past the 720px reading column, but where
// the person's outboard avatar stands. At rest at the thread's end, with the person's own message last, nothing of the
// transcript lies under it.
test("nothing in the transcript lies under the strip at rest, with the person's message last", async ({ page }) => {
  await openChat(page, { width: 1440 });
  const field = page.locator(".composer-root textarea").first();
  await field.fill("See you on Wednesday.");
  await field.press("Enter");
  await expect(page.getByText("See you on Wednesday.")).toBeVisible();
  await page.waitForTimeout(900);
  const strip = await boxOf(controls(page));
  const under = await page.evaluate((s) => {
    const region = document.querySelector("[data-chat-transcript-region]");
    const scroller = [...(region?.querySelectorAll<HTMLElement>("*") ?? [])].find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    if (!scroller) throw new Error("no thread viewport");
    const view = scroller.getBoundingClientRect();
    const meets = (r: DOMRect) =>
      r.width > 0.5 && r.height > 0.5 && r.right > s.x + 0.5 && r.left < s.x + s.width - 0.5 && r.bottom > s.y + 0.5 && r.top < s.y + s.height - 0.5
      && r.bottom > view.top && r.top < view.bottom;
    const found: string[] = [];
    for (const el of scroller.querySelectorAll<HTMLElement>("*")) {
      if (el.childElementCount > 0 && !(el instanceof HTMLImageElement)) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
      if (meets(el.getBoundingClientRect())) found.push(`${el.tagName.toLowerCase()} ${(el.textContent ?? "").trim().slice(0, 30)}`);
    }
    return found;
  }, strip);
  expect(under, "transcript under the strip").toEqual([]);
});

test("the gear opens Chat settings, and a ?settings= address opens it too", async ({ page }) => {
  await openChat(page, { width: 1440 });
  await controls(page).getByRole("button", { name: "Chat settings" }).click();
  await expect(page.getByRole("dialog", { name: "Chat settings" })).toBeVisible();
  await page.keyboard.press("Escape");
  await openChat(page, { width: 1440, query: "&settings=compaction" });
  await expect(page.getByRole("dialog", { name: "Chat settings" })).toBeVisible();
});

test("a read-only chat's strip holds information and the gear, beside its note", async ({ page }) => {
  await openChat(page, { width: 1440, query: "&readonly=1" });
  await expect(controls(page)).toHaveAttribute("data-chat-controls", "strip");
  expect(await controls(page).getByRole("button").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label")))).toEqual([
    "Chat information",
    "Chat settings",
  ]);
  const note = await boxOf(page.getByRole("note"));
  const strip = await boxOf(controls(page));
  // The note's line is centred in the composer's column, 12px up from its foot (pb-3).
  expect(bottom(strip), "its foot on the note's line").toBeCloseTo(bottom(note) - 12, 0);
});

test.describe("folded on a 1024px window with the sidebar pinned (752px of thread)", () => {
  test("one ⋮ above the input's right corner, over the send button, holding every control", async ({ page }) => {
    await openChat(page, { width: 1024, height: 768 });
    await expect(controls(page)).toHaveAttribute("data-chat-controls", "fold");
    const visible = controls(page).getByRole("button", { name: "Chat actions" });
    const d = await boxOf(visible);
    const field = await boxOf(input(page));
    const area = await boxOf(page.locator("[data-thread-composer-area]"));
    expect(d.width).toBeCloseTo(BUTTON_PX, 0);
    expect(d.height).toBeCloseTo(BUTTON_PX, 0);
    expect(right(d), "12px in from the input's right edge").toBeCloseTo(right(field) - 12, 0);
    expect(bottom(d), "8px above the composer area, where the pills stand").toBeCloseTo(area.y - 8, 0);

    await visible.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await page.waitForTimeout(250);
    const items = await menu.getByRole("menuitem").evaluateAll((all) => all.map((item) => (item.textContent ?? "").trim()));
    expect(items.slice(0, 5)).toEqual(["Chat information", "Chat settings…", "Share…", "Files", "Rename"]);
    const m = await boxOf(menu);
    expect(bottom(m), "above the ⋮").toBeLessThanOrEqual(d.y + 0.5);
    expect(right(m), "8px inside the window").toBeLessThanOrEqual(1024 - 8 + 0.5);
    expect(m.y).toBeGreaterThanOrEqual(0);

    await menu.getByRole("menuitem", { name: "Chat information" }).click();
    const panel = page.getByRole("dialog", { name: "Chat information" });
    await expect(panel).toBeVisible();
    await page.waitForTimeout(250);
    const p = await boxOf(panel);
    expect(bottom(p), "the panel opens above the ⋮").toBeLessThanOrEqual(d.y + 0.5);
    expect(right(p)).toBeLessThanOrEqual(1024 - 8 + 0.5);
    await page.keyboard.press("Escape");
    await expect(visible).toBeFocused();
  });

  test("covers nothing at the thread's end", async ({ page }) => {
    await openChat(page, { width: 1024, height: 768 });
    const d = await boxOf(controls(page).getByRole("button", { name: "Chat actions" }));
    const lastBottom = await page.evaluate(() => {
      const rows = document.querySelectorAll<HTMLElement>("[data-message-id]");
      return rows[rows.length - 1].getBoundingClientRect().bottom;
    });
    expect(lastBottom, "the last message ends above the ⋮").toBeLessThanOrEqual(d.y + 0.5);
  });
});

test("the line is at 875px of thread: the strip from it, folded under it", async ({ page }) => {
  for (const width of [STRIP_MIN_THREAD_PX, STRIP_MIN_THREAD_PX - 1]) {
    await openChat(page, { width, height: 800, state: "hidden" });
    const area = await boxOf(page.locator("[data-thread-composer-area]"));
    // With the sidebar hidden the thread spans the window, so the window's width is the thread's.
    expect(area.width, "the thread spans the window").toBeCloseTo(width, 0);
    const expected = area.width >= STRIP_MIN_THREAD_PX ? "strip" : "fold";
    await expect(controls(page), `${area.width}px of thread`).toHaveAttribute("data-chat-controls", expected);
    if (expected === "strip") {
      const strip = await boxOf(controls(page));
      expect(right(strip), "12px clear of the thread's edge at the line").toBeLessThanOrEqual(right(area) - 12 + 0.5);
    }
  }
});
