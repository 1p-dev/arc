/**
 * The model button under the message box on a phone, measured in a real browser. When the model bills each use, the
 * button shows "Pay per use" on a second line under the name, in every room up to a phone's widest (242px at 440px
 * wide). The words are shown whole wherever they fit, and not drawn where they do not (the room less the account
 * pool's chip and the button's own padding and arrow): never cut. The name is what is cut. The button stays 28px high,
 * the composer no taller, and a chat whose model does not bill keeps its one line. The wide button keeps the words
 * beside the name.
 *
 * The room is what the composer leaves the button: 200px less than the width without a call button (190 at 390), 246px
 * less with one (144 at 390). Both kinds of chat are run, with and without the pool's chip, with a short and a long
 * name. Every failure names the width, the buttons, the room and the words' width.
 *
 * The real chat composer over the model picker gallery (ui/dev-cards/gallery-model-picker.tsx; `agent=1` reserves the
 * agent picture's room and `call=1` gives it its call button), served by the dev server Playwright points at:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3471 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=mobile mobile-model-button-pay-per-use.spec.ts
 */
import { expect, test, type Browser, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-model-picker.html";
/** A chat on a model that bills each use, with a short name and with a long one; and one that is in the plan. */
const SHORT = "peruse=1";
const LONG = "peruse=1&pin=player-one-provider/gemini-3-1-pro-customtools";
const PLAN = "peruse=1&pin=anthropic/claude-sonnet-5-5";
/** An account pool's chip beside the button, and the composer's call button. */
const POOLS = "&pools=2";
const CALL = "&call=1";

/** The button's own padding, gap and arrow around its text: 9 + 6 + 16 + 8. */
const AROUND_TEXT = 39;
/** The pool's chip and the gap before it. */
const CHIP = 28 + 9;

type Box = { x: number; y: number; width: number; height: number; right: number; bottom: number };
type Look = {
  room: number;
  natural: number;
  trigger: Box;
  run: Box;
  label: Box;
  chevron: Box;
  words: Box | null;
  visibleWords: number;
  area: Box;
  clipped: boolean;
  callButtons: number;
  poolChips: number;
};
type Kind = { width: number; call: boolean; chip: boolean; name: "short" | "long" };

const describe = (k: Kind, l: Look) =>
  `${k.width}px wide, ${k.call ? "with" : "without"} a call button, ${k.chip ? "with" : "without"} the pool's chip, ${k.name} name: ` +
  `room ${l.room}px, words ${l.natural}px, text room ${l.room - (k.chip ? CHIP : 0) - AROUND_TEXT}px`;

async function open(browser: Browser, baseURL: string | undefined, query: string, width: number, height = 844) {
  const context = await browser.newContext({ baseURL, viewport: { width, height }, deviceScaleFactor: 1, isMobile: width < 600, hasTouch: width < 600 });
  const page = await context.newPage();
  await page.goto(`${GALLERY}?${query}&agent=1`, { timeout: 120_000 });
  await page.locator("[data-composer-model-trigger]:visible").first().waitFor({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(1500);
  return { page, close: () => context.close() };
}

const look = (page: Page): Promise<Look> =>
  page.evaluate(() => {
    const box = (e: Element | null) => {
      const r = e!.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    };
    const trigger = [...document.querySelectorAll<HTMLElement>("[data-composer-model-trigger]")].find((e) => e.offsetParent)!;
    let room: HTMLElement | null = trigger.parentElement;
    while (room && !/model-picker-room/.test(getComputedStyle(room).containerName)) room = room.parentElement;
    const billingPart = trigger.querySelector<HTMLElement>('[data-composer-model-part="billing"]');
    const words = trigger.querySelector<HTMLElement>("[data-composer-model-billing]");
    const run = box(trigger.querySelector("[data-composer-model-text]"));
    const wordsBox = words ? box(words) : null;
    const clipped = billingPart?.dataset.partClipped === "true";
    const visibleWords =
      wordsBox === null
        ? 0
        : clipped
          ? (billingPart?.getBoundingClientRect().width ?? 0)
          : Math.max(0, Math.min(wordsBox.right, run.right) - Math.max(wordsBox.x, run.x));
    // The words' own width, whether or not they are drawn: the same text at 11px, regular, in a span of its own.
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;font:400 11px/13px " + getComputedStyle(trigger).fontFamily;
    probe.textContent = "Pay per use";
    document.body.appendChild(probe);
    const natural = probe.getBoundingClientRect().width;
    probe.remove();
    return {
      room: room!.getBoundingClientRect().width,
      natural,
      trigger: box(trigger),
      run,
      label: box(trigger.querySelector("[data-composer-model-label]")),
      chevron: box(trigger.querySelector("svg.lucide-chevron-down")),
      words: wordsBox,
      visibleWords,
      area: box(document.querySelector("[data-thread-composer-area]")),
      clipped,
      callButtons: document.querySelectorAll('[aria-label="Voice call"]').length,
      poolChips: document.querySelectorAll("[data-composer-pool-trigger]").length,
    };
  });

/** Drawn whole under the name, inside the room and before the arrow. */
function expectWhole(l: Look, what: string) {
  expect(l.words, `${what}: the words are in the button`).not.toBeNull();
  expect(l.clipped, `${what}: the words are drawn`).toBe(false);
  expect(l.words!.width, `${what}: the words are not cut`).toBeGreaterThan(55);
  expect(l.words!.y, `${what}: on a second line`).toBeGreaterThan(l.label.y + 8);
  expect(l.words!.x, `${what}: left-aligned with the name`).toBeCloseTo(l.label.x, 0);
  expect(l.words!.right, `${what}: inside the text`).toBeLessThanOrEqual(l.run.right + 0.5);
  expect(l.run.right, `${what}: before the arrow`).toBeLessThanOrEqual(l.chevron.x + 0.5);
  expect(l.words!.bottom, `${what}: inside the button`).toBeLessThanOrEqual(l.trigger.bottom + 0.5);
  expect(l.trigger.height, `${what}: the button's height`).toBeCloseTo(28, 0);
}

/** Not drawn: out of sight, but in the button for a screen reader. */
async function expectOutOfSight(page: Page, l: Look, what: string) {
  expect(l.clipped || l.run.width < 1, `${what}: the words are clipped or the text run has no room`).toBe(true);
  expect(l.visibleWords, `${what}: nothing of the words is drawn`).toBeLessThanOrEqual(1);
  await expect(page.locator("[data-composer-model-trigger]:visible").first(), `${what}: still in the accessible name`).toHaveAccessibleName(/Pay per use$/);
  expect(l.trigger.height, `${what}: the button's height`).toBeCloseTo(28, 0);
}

const query = (k: Kind) => (k.name === "long" ? LONG : SHORT) + (k.chip ? POOLS : "") + (k.call ? CALL : "");

const KINDS: Kind[] = [];
for (const width of [320, 360, 390, 398, 430]) {
  for (const call of [false, true]) {
    for (const chip of [false, true]) {
      KINDS.push({ width, call, chip, name: "short" });
      if (width >= 360 && width !== 398) KINDS.push({ width, call, chip, name: "long" });
    }
  }
}

for (const k of KINDS) {
  test(`${k.width}px, ${k.call ? "call button" : "no call button"}, ${k.chip ? "pool chip" : "no chip"}, ${k.name} name: the words stand whole under the name where they fit, and are not drawn where they do not`, async ({ browser, baseURL }) => {
    const { page, close } = await open(browser, baseURL, query(k), k.width, k.width < 360 ? 700 : 844);
    try {
      const l = await look(page);
      const what = describe(k, l);
      expect(l.callButtons, `${what}: the call button`).toBe(k.call ? 1 : 0);
      expect(l.poolChips, `${what}: the pool's chip`).toBeGreaterThanOrEqual(k.chip ? 1 : 0);
      const expectedRoom = k.width - 200 - (k.call ? 46 : 0);
      expect(Math.abs(l.room - expectedRoom), `${what}: the room matches a real chat (${expectedRoom}px)`).toBeLessThanOrEqual(2);
      const textRoom = l.room - (k.chip ? CHIP : 0) - AROUND_TEXT;
      const slack = textRoom - l.natural;
      test.skip(Math.abs(slack) < 2, `${what}: within 2px of the edge, either answer is right`);
      if (slack > 0) {
        expectWhole(l, what);
        if (k.name === "long") {
          if (k.width === 360 || k.width === 390) {
            expect(l.label.width, `${what}: the long name is wider than the text room`).toBeGreaterThan(textRoom);
          }
          if (l.label.width > textRoom) {
            expect(l.run.width, `${what}: the long name gives way, not the words`).toBeLessThan(l.label.width);
          }
        }
      } else {
        await expectOutOfSight(page, l, what);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${what}: no sideways scroll`).toBeLessThanOrEqual(0);
    } finally {
      await close();
    }
  });
}

test("320px beside the pool's chip: the words are not drawn, but a tap shows them in the picker", async ({ browser, baseURL }) => {
  const { page, close } = await open(browser, baseURL, SHORT + POOLS, 320, 700);
  try {
    const l = await look(page);
    await expectOutOfSight(page, l, `320px with the pool's chip, room ${l.room}px`);
    await page.locator("[data-composer-model-trigger]:visible").first().click();
    await expect(page.getByRole("dialog").getByText("Pay per use").first()).toBeVisible({ timeout: 15_000 });
  } finally {
    await close();
  }
});

for (const call of [false, true]) {
  test(`${call ? "with" : "without"} a call button, a chat whose model does not bill keeps one line, and the composer is no taller than with the words`, async ({ browser, baseURL }) => {
    const paid = await open(browser, baseURL, SHORT + (call ? CALL : ""), 390);
    const plan = await open(browser, baseURL, PLAN + (call ? CALL : ""), 390);
    try {
      const [withWords, without] = [await look(paid.page), await look(plan.page)];
      expect(without.words, "no words in a chat that does not bill").toBeNull();
      expect(without.trigger.height).toBeCloseTo(28, 0);
      expect(withWords.trigger.height).toBe(without.trigger.height);
      expect(withWords.area.height, `the composer's height, room ${withWords.room}px`).toBe(without.area.height);
    } finally {
      await paid.close();
      await plan.close();
    }
  });
}

test("the wide button keeps the words beside the name", async ({ browser, baseURL }) => {
  const { page, close } = await open(browser, baseURL, SHORT, 1280, 800);
  try {
    const l = await look(page);
    expect(l.words).not.toBeNull();
    expect(l.trigger.height).toBeCloseTo(28, 0);
    expect(Math.abs(l.words!.y + l.words!.height / 2 - (l.label.y + l.label.height / 2)), `on the name's line, room ${l.room}px`).toBeLessThan(6);
    expect(l.words!.x).toBeGreaterThan(l.label.right);
  } finally {
    await close();
  }
});
