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
 * - The working line (the progress line's words and spinner) reads at 7/8 of the reply's size, 12.25, 14 and 15.75px, its
 *   spinner at the reply's size, as the line's own classes draw it.
 * - The size chosen in Chat settings › All chats › Display shows at once, behind the modal, and is kept: a reload
 *   paints it from the first frame.
 * - The Help panel beside a page (Frank, 2026-11-15: "the admin chat doesnt respect the font size settings from
 *   regular chat") reads at the same size: its replies, its opening line, the operator's text and its input, and a
 *   size chosen in Chat settings reaches it while it is open. Its title keeps its size.
 *
 * Gateway-agnostic: the page is the chat settings gallery (ui/dev-cards/gallery-chat-settings.tsx), whose stand-in
 * ui.prefs takes `?text=small|large` as the size stored on the instance, and `?help=1|empty` opens the real Help panel
 * beside the chat (ui/dev-cards/gallery-chat-settings-help.ts). With TEAMS_SHOTS_DIR set, each size is shot,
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
  /** The working line as ProgressLine draws it (its real classes): the words' size and the spinner's box. */
  line: { text: number; spinner: number };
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
    // The working line, built from ProgressLine's own classes and put in a message for the measure.
    const lineProbe = document.createElement("div");
    lineProbe.innerHTML =
      '<div class="progress-line flex items-center gap-2 font-mono text-sm"><span class="progress-line__spinner inline-flex">' +
      '<svg class="h-4 w-4" viewBox="0 0 24 24"></svg></span><span>Reading a file</span></div>';
    document.querySelector("[data-message-id]")?.appendChild(lineProbe);
    const line = {
      text: px(lineProbe.querySelector(".progress-line")),
      spinner: lineProbe.querySelector("svg")?.getBoundingClientRect().width ?? NaN,
    };
    lineProbe.remove();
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
      line,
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
    // Frank, 2026-11-16: the working line follows the setting, a step under the reply (7/8), its spinner one reply high.
    expect(at.line.text, `${size}: the working line's words`).toBe(REPLY_PX[size] * 0.875);
    expect(at.line.spinner, `${size}: the working line's spinner`).toBe(REPLY_PX[size]);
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

/** The real Help panel, open beside the chat (`?help=`). */
const HELP = "[data-site-assist-panel]";

async function openHelp(page: Page, size: Size, help: "1" | "empty" = "1", more: Record<string, string> = {}): Promise<void> {
  const query = new URLSearchParams({ help, ...(size === "default" ? {} : { text: size }), ...more });
  // As openChat: only the instance's size counts, and the panel mints a new conversation.
  if (page.url().startsWith("http")) await page.evaluate(() => window.localStorage.clear());
  await page.goto(`${GALLERY}?${query}`);
  // With a conversation, its rows, not the opening line an empty one shows: the operator's words are only in a row.
  const loaded = help === "1" ? `${HELP} [data-chat-text-part="operator"] .prose p` : `${HELP} [data-chat-text-part="reply"] .prose p`;
  await expect(page.locator(loaded).first()).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(500);
}

type HelpMeasures = {
  root: string | null;
  reply: number;
  operator: number;
  input: number;
  title: number;
  /** The working line, drawn from ProgressLine's classes inside the panel's conversation. */
  line: number;
  /** The words of the reply measured, so a check can tell the conversation's reply from the opening line. */
  replyText: string;
  /** The operator's words as the bubble shows them, the panel's hidden site-context marker taken off. */
  operatorText: string;
};

function measureHelp(page: Page): Promise<HelpMeasures> {
  return page.evaluate((selector) => {
    const panel = document.querySelector(selector);
    const px = (element: Element | null | undefined) => (element ? parseFloat(getComputedStyle(element).fontSize) : NaN);
    const reply = panel?.querySelector('[data-chat-text-part="reply"] .prose p');
    const operator = panel?.querySelector('[data-chat-text-part="operator"] .prose p');
    const lineProbe = document.createElement("div");
    lineProbe.className = "progress-line font-mono text-sm";
    lineProbe.textContent = "Reading a file";
    panel?.querySelector("[data-message-id]")?.appendChild(lineProbe);
    const line = px(lineProbe);
    lineProbe.remove();
    return {
      line,
      root: document.documentElement.getAttribute("data-chat-text"),
      reply: px(reply),
      replyText: reply?.textContent ?? "",
      operator: px(operator),
      operatorText: operator?.textContent ?? "",
      input: px(panel?.querySelector("[data-thread-composer-area] textarea")),
      // The panel's title bar: around the chat, so it keeps its 14px.
      title: px(panel?.querySelector(".font-semibold.truncate")),
    };
  }, HELP);
}

test.describe("the Help panel beside a page", () => {
  test.use({ viewport: { width: 1280, height: 860 } });

  test("reads at the chat's text size: its replies, the operator's text and its input, and not its title", async ({ page }) => {
    for (const size of SIZES) {
      await openHelp(page, size);
      const at = await measureHelp(page);
      await shoot(page, `chat-text-${size}-help`);
      expect(at.root, `${size}: the page's mark`).toBe(size === "default" ? null : size);
      expect(at.replyText, `${size}: the conversation's reply, not the opening line`).toMatch(/^When the first model/);
      expect(at.reply, `${size}: the panel's reply`).toBe(REPLY_PX[size]);
      expect(at.operatorText, `${size}: the operator's question, as sent from a page`).toBe("What does the fallback chain on this page do?");
      expect(at.operator, `${size}: the operator's text in the panel`).toBe(OPERATOR_PX[size]);
      expect(at.input, `${size}: the panel's input`).toBe(REPLY_PX[size]);
      expect(at.line, `${size}: the panel's working line`).toBe(REPLY_PX[size] * 0.875);
      expect(at.title, `${size}: the panel's title keeps its size`).toBe(14);
    }
  });

  test("an empty conversation's opening line reads as a reply does", async ({ page }) => {
    for (const size of SIZES) {
      await openHelp(page, size, "empty");
      const at = await measureHelp(page);
      expect(at.replyText, `${size}: the opening line`).toMatch(/^I can see the page/);
      expect(at.reply, `${size}: the opening line`).toBe(REPLY_PX[size]);
    }
  });

  test("takes a size chosen in Chat settings while it is open", async ({ page }) => {
    await openHelp(page, "default", "1", { settings: "all/display" });
    const dialog = page.locator("[data-chat-settings-dialog]");
    await expect(dialog.getByRole("radio", { name: "Large" })).toBeVisible({ timeout: 60_000 });
    expect((await measureHelp(page)).reply).toBe(16);

    await dialog.getByRole("radio", { name: "Large" }).click();
    await expect.poll(async () => (await measureHelp(page)).reply).toBe(18);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    const after = await measureHelp(page);
    expect(after.reply).toBe(18);
    expect(after.input).toBe(18);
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
