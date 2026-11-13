/**
 * The chat's text size, measured in a real browser at each size on a desktop and a 390px phone (Frank, 2026-11-13:
 * "a font-size setting for the chat, it should be for all chats - it allows the user to make a small, default,
 * large"; lib/chat-text-size.ts and the [data-chat-text] rules in index.css):
 *
 * - An agent's reply reads at 14, 16 and 18px, the operator's own text at 13, 15 and 17px, and the text typed in the
 *   chat input at 14, 16 and 18px. Default is the size chats always had.
 * - Nothing else moves: the names, times and footers keep their 12px, a card's text in a message (anything outside
 *   the reply's or the operator's own text, which SmartText marks) keeps its size, the input's buttons and the chat's
 *   controls keep their boxes, the input's frame grows by no more than a line's extra leading, and nothing runs off
 *   the side.
 * - The size chosen in Chat settings › All chats › Display shows at once, behind the modal, and is kept: a reload
 *   paints it from the first frame.
 *
 * Gateway-agnostic: the page is the chat settings gallery (ui/dev-cards/gallery-chat-settings.tsx), whose stand-in
 * ui.prefs takes `?text=small|large` as the size stored on the instance. With TEAMS_SHOTS_DIR set, each size is shot,
 * named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium chat-text-size.spec.ts
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-chat-settings.html";
const SIZES = ["small", "default", "large"] as const;
type Size = (typeof SIZES)[number];
const REPLY_PX: Record<Size, number> = { small: 14, default: 16, large: 18 };
const OPERATOR_PX: Record<Size, number> = { small: 13, default: 15, large: 17 };

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

async function openChat(page: Page, size: Size, theme: "light" | "dark" = "light"): Promise<void> {
  const query = new URLSearchParams({ theme, ...(size === "default" ? {} : { text: size }) });
  // A browser that never chose a size: what an earlier size left in this one is cleared, so only the instance's counts.
  if (page.url().startsWith("http")) await page.evaluate(() => window.localStorage.clear());
  await page.goto(`${GALLERY}?${query}`);
  await expect(page.getByTestId("chat-header-controls")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-chat-text-part="reply"] .prose p').first()).toBeVisible();
  await page.waitForTimeout(500);
}

type Measures = {
  root: string | null;
  reply: number;
  operator: number;
  input: number;
  footer: number | null;
  /** A card's prose and a card's 15px text in a message, outside the marked text. */
  card: { prose: number; literal: number };
  inputFrame: { width: number; height: number };
  inputButton: { width: number; height: number } | null;
  controls: { width: number; height: number };
  overflowsSideways: boolean;
};

function measure(page: Page): Promise<Measures> {
  return page.evaluate(() => {
    const px = (element: Element | null) => (element ? parseFloat(getComputedStyle(element).fontSize) : NaN);
    const size = (element: Element | null) => {
      const rect = element?.getBoundingClientRect();
      return rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null;
    };
    // The text SmartText marks: an agent's reply and the operator's own words.
    const reply = document.querySelector('[data-chat-text-part="reply"] .prose p');
    const operator = document.querySelector('[data-chat-text-part="operator"] .prose p');
    // A card in a message, as a teammate's message or a system event is: prose and the thread's 15px literal, in the
    // message but outside the marked text. Put in for the measure and taken out again.
    const probe = document.createElement("div");
    probe.innerHTML = '<div class="prose prose-base"><p>A card</p></div><div class="text-[15px]">A card</div>';
    document.querySelector("[data-message-id]")?.appendChild(probe);
    const card = { prose: px(probe.querySelector("p")), literal: px(probe.querySelector(".text-\\[15px\\]")) };
    probe.remove();
    const input = document.querySelector("[data-thread-composer-area] textarea");
    const frame = document.querySelector("[data-thread-composer-area] .composer-root");
    const button = document.querySelector("[data-thread-composer-area] [data-composer-controls] button");
    return {
      root: document.documentElement.getAttribute("data-chat-text"),
      reply: px(reply),
      operator: px(operator),
      input: px(input),
      footer: document.querySelector(".footer-meta") ? px(document.querySelector(".footer-meta")) : null,
      card,
      inputFrame: size(frame) ?? { width: 0, height: 0 },
      inputButton: size(button),
      controls: size(document.querySelector("[data-testid=chat-header-controls]")) ?? { width: 0, height: 0 },
      overflowsSideways: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
}

async function measureEachSize(page: Page, surface: string, theme: "light" | "dark" = "light"): Promise<Record<Size, Measures>> {
  const seen = {} as Record<Size, Measures>;
  for (const size of SIZES) {
    await openChat(page, size, theme);
    seen[size] = await measure(page);
    await shoot(page, `chat-text-${size}-${surface}-${theme}`);
  }
  return seen;
}

function expectSizes(seen: Record<Size, Measures>): void {
  for (const size of SIZES) {
    const at = seen[size];
    expect(at.root, `${size}: the page's mark`).toBe(size === "default" ? null : size);
    expect(at.reply, `${size}: an agent's reply`).toBe(REPLY_PX[size]);
    expect(at.operator, `${size}: the operator's text`).toBe(OPERATOR_PX[size]);
    expect(at.input, `${size}: the chat input's text`).toBe(REPLY_PX[size]);
    expect(at.overflowsSideways, `${size}: nothing runs off the side`).toBe(false);
  }
}

function expectNothingElseMoves(seen: Record<Size, Measures>): void {
  const base = seen.default;
  for (const size of SIZES) {
    const at = seen[size];
    if (base.footer !== null) expect(at.footer, `${size}: a reply's footer keeps its size`).toBe(base.footer);
    expect(at.card, `${size}: a card's text in a message keeps its size`).toEqual({ prose: 16, literal: 15 });
    expect(at.inputButton, `${size}: the input's buttons keep their boxes`).toEqual(base.inputButton);
    expect(at.controls, `${size}: the chat's controls keep their box`).toEqual(base.controls);
    expect(at.inputFrame.width, `${size}: the input keeps its width`).toBe(base.inputFrame.width);
    // One line of 14 or 18px text at a leading of 1.5 against 24px: the frame moves by at most a few pixels.
    expect(Math.abs(at.inputFrame.height - base.inputFrame.height), `${size}: the input's frame`).toBeLessThanOrEqual(4);
  }
}

test.describe("on a desktop", () => {
  test.use({ viewport: { width: 1280, height: 860 } });

  test("sizes the replies, the operator's text and the input at each size, and nothing else", async ({ page }) => {
    const seen = await measureEachSize(page, "desktop");
    expectSizes(seen);
    expectNothingElseMoves(seen);
  });

  test("reads the same in the dark", async ({ page }) => {
    expectSizes(await measureEachSize(page, "desktop", "dark"));
  });

  test("shows a size chosen in Chat settings at once, behind the modal, and keeps it across a reload", async ({ page }) => {
    await page.goto(`${GALLERY}?settings=all/display`);
    const dialog = page.locator("[data-chat-settings-dialog]");
    await expect(dialog.getByRole("radio", { name: "Large" })).toBeVisible({ timeout: 60_000 });
    const sample = dialog.locator("[data-chat-text-sample] p");
    expect(await sample.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBe(16);

    await dialog.getByRole("radio", { name: "Large" }).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-chat-text"))).toBe("large");
    expect(await sample.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBe(18);
    await page.waitForTimeout(300);
    await shoot(page, "chat-text-chosen-in-modal");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect((await measure(page)).reply).toBe(18);

    // Kept on the instance (the stand-in's ui.prefs) and in this browser, which paints it before the instance answers.
    expect(await page.evaluate(() => window.localStorage.getItem("aa:chatTextSize"))).toBe("large");
  });

  test("follows the size kept on the instance into a browser that never chose one", async ({ page }) => {
    await openChat(page, "large");
    expect(await page.evaluate(() => window.localStorage.getItem("aa:chatTextSize"))).toBe("large");
    expect((await measure(page)).reply).toBe(18);
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("sizes the replies, the operator's text and the input at each size, and nothing else", async ({ page }) => {
    const seen = await measureEachSize(page, "phone");
    expectSizes(seen);
    expectNothingElseMoves(seen);
  });
});
