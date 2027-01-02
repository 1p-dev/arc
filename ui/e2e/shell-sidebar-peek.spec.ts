/**
 * The sidebar's peek, measured in a real browser (private-repo/1p/plans/ui-shell/ rulings 14 to 17 and 19, B14): with the sidebar
 * hidden, passing over the top-left icon opens nothing; resting on it for the dwell opens the sidebar over the page;
 * the pointer anywhere over the sidebar keeps it open, the icon included now that the sidebar sits under it; leaving
 * closes it once the grace has run; resting and pressing the icon pins it. A MutationObserver counts every attribute
 * change on the aside, so each cycle must show exactly one open and one close (or one open and one pin) and nothing in
 * between: the first version flapped when the sidebar arrived under the pointer. The one icon keeps its box in every
 * state, and the chat list is the same element throughout (B29).
 *
 * Gateway-agnostic: the page is the shell gallery (ui/dev-cards/gallery-shell.tsx), the real Sidebar and page column
 * over a fake gateway, served by the dev server Playwright points at. From ui/, with a server of its own on a free port
 * (from a lane worktree, from a config with its own `cacheDir`, as dev-skills/testing-live says):
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3474 --strictPort --host 127.0.0.1
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3474 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test shell-sidebar-peek.spec.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { RAIL_STRIP_PX } from "../src/components/app-rail/app-rail-measures";

const GALLERY = "/dev-cards/gallery-shell.html";
/** useSidebarPeek's PEEK_OPEN_MS and PEEK_CLOSE_MS (ruling 16). */
const OPEN_MS = 250;
const CLOSE_MS = 150;
/** How late a timer may land on a loaded machine and still count as on time. */
const SLACK_MS = 250;

const ASIDE = "aside[data-sidebar-navigation-scope]";
/** The app rail at the window's left edge: the list stands, and floats, beside it. */
const RAIL_PX = RAIL_STRIP_PX.desktop;

type Box = { left: number; top: number; width: number; height: number };
type Log = {
  /** Every attribute change on the aside: when, which attribute, and the value it had before. */
  changes: Array<{ t: number; name: string; old: string | null }>;
  /** Every pointermove the page saw, in the same clock. */
  moves: Array<{ t: number; x: number; y: number }>;
};
type Transition = { t: number; from: string; to: string };

declare global {
  interface Window {
    __peekLog?: Log;
  }
}

/** Starts the in-page log: the aside's attribute changes and the pointer's moves, both on performance.now(). */
async function startLog(page: Page): Promise<void> {
  await page.evaluate((selector) => {
    const aside = document.querySelector(selector);
    if (!aside) throw new Error("no sidebar aside");
    const log: Log = { changes: [], moves: [] };
    window.__peekLog = log;
    new MutationObserver((records) => {
      const t = performance.now();
      for (const record of records) log.changes.push({ t, name: record.attributeName ?? "", old: record.oldValue });
    }).observe(aside, { attributes: true, attributeOldValue: true });
    window.addEventListener(
      "pointermove",
      (event) => log.moves.push({ t: performance.now(), x: event.clientX, y: event.clientY }),
      { capture: true, passive: true },
    );
    // A mark on the chat list's element: it must be the same node at the end (B29: mounted once, never remounted).
    (document.querySelector(`${selector} [data-sidebar-chat-list]`) as (Element & { __peekMark?: boolean }) | null)!.__peekMark = true;
  }, ASIDE);
}

/** What happened since the given time: the aside's state transitions and how many class changes came with them. */
async function readLog(page: Page, since: number): Promise<{ transitions: Transition[]; classChanges: number; moves: Log["moves"] }> {
  const { log, state } = await page.evaluate((selector) => ({
    log: window.__peekLog!,
    state: document.querySelector(selector)!.getAttribute("data-sidebar-state"),
  }), ASIDE);
  // Each record holds the value before it; the value after is the next record's before, or what is there now.
  const stateRecords = log.changes.filter((change) => change.name === "data-sidebar-state");
  const transitions = stateRecords
    .map((record, i) => ({ t: record.t, from: record.old ?? "", to: stateRecords[i + 1]?.old ?? state ?? "" }))
    .filter((transition) => transition.t >= since);
  const classChanges = log.changes.filter((change) => change.name === "class" && change.t >= since).length;
  return { transitions, classChanges, moves: log.moves.filter((move) => move.t >= since) };
}

const now = (page: Page) => page.evaluate(() => performance.now());

async function box(page: Page, selector: string): Promise<Box> {
  return page.evaluate((s) => {
    const r = document.querySelector(s)!.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, selector);
}

/** The time of the first pointermove at or after `since` that lands at (x, y). */
function moveAt(moves: Log["moves"], x: number, y: number): number {
  const move = moves.find((m) => Math.round(m.x) === Math.round(x) && Math.round(m.y) === Math.round(y));
  if (!move) throw new Error(`no pointermove at ${x},${y}`);
  return move.t;
}

test.describe("the sidebar's peek (rulings 15 to 17)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${GALLERY}?controls=0`);
    await expect(page.locator(ASIDE)).toHaveAttribute("data-sidebar-state", "pinned");
    await page.locator(`${ASIDE} [data-sidebar-chat-list]`).waitFor({ state: "attached" });
  });

  test("opens on a rest, never on a pass, stays while the pointer is over it, and closes once per leave", async ({ page }) => {
    const aside = page.locator(ASIDE);
    const icon = page.getByRole("button", { name: "Hide sidebar" });
    const pinnedIcon = await box(page, "[data-sidebar-toggle]");
    const pinnedAside = await box(page, ASIDE);
    expect((await box(page, "[data-app-rail]")).width).toBe(RAIL_PX);
    expect(pinnedIcon.left).toBe(RAIL_PX + 10);
    expect(pinnedAside.left).toBe(RAIL_PX);
    expect(pinnedAside.top).toBe(0);
    // The page column starts where the pinned sidebar ends.
    expect((await box(page, "[data-shell-page-column]")).left).toBe(RAIL_PX + pinnedAside.width);

    // Hide from the one icon. The pointer leaves it before the log starts, so the hide is not part of any cycle.
    await icon.click();
    await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
    await page.mouse.move(700, 400);
    await expect(page.getByRole("button", { name: "Show sidebar" })).toHaveAttribute("aria-expanded", "false");
    // The rail and the icon stay, at the same spot; the page takes the rest of the width.
    expect(await box(page, "[data-sidebar-toggle]")).toEqual(pinnedIcon);
    expect((await box(page, "[data-shell-page-column]")).left).toBe(RAIL_PX);
    await expect(aside).toHaveAttribute("aria-hidden", "true");
    await startLog(page);

    const iconX = pinnedIcon.left + pinnedIcon.width / 2;
    const iconY = pinnedIcon.top + pinnedIcon.height / 2;

    // 1. A pass: 100 ms on the icon, then away. Nothing opens, nothing on the aside changes.
    let since = await now(page);
    await page.mouse.move(iconX, iconY);
    await page.waitForTimeout(100);
    await page.mouse.move(700, 400);
    await page.waitForTimeout(OPEN_MS + 300);
    let read = await readLog(page, since);
    expect(read.transitions).toEqual([]);
    expect(read.classChanges).toBe(0);
    await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");

    // 2. A rest of 300 ms opens it, once the dwell has run.
    since = await now(page);
    await page.mouse.move(iconX, iconY);
    await page.waitForTimeout(300);
    await expect(aside).toHaveAttribute("data-sidebar-state", "peek");
    read = await readLog(page, since);
    expect(read.transitions.map(({ from, to }) => `${from}>${to}`)).toEqual(["hidden>peek"]);
    const rested = moveAt(read.moves, iconX, iconY);
    const opened = read.transitions[0].t - rested;
    expect(opened).toBeGreaterThanOrEqual(OPEN_MS - 5);
    expect(opened).toBeLessThan(OPEN_MS + SLACK_MS);
    // Over the page on the floating tier, at rest beside the rail; the icon has not moved.
    await expect(aside).toHaveClass(/shadow-floating/);
    await expect(aside).not.toHaveAttribute("aria-hidden", "true");
    await expect.poll(async () => (await box(page, ASIDE)).left).toBe(RAIL_PX);
    expect(await box(page, "[data-sidebar-toggle]")).toEqual(pinnedIcon);

    // 3. The rail and the sidebar are one box for the pointer: small moves on the icon, then a wander over both, keep it.
    for (const [x, y] of [[iconX + 1, iconY], [iconX, iconY + 1], [iconX + 2, iconY + 2]]) {
      await page.mouse.move(x, y);
      await page.waitForTimeout(40);
    }
    await page.mouse.move(30, 300, { steps: 6 });
    await page.waitForTimeout(CLOSE_MS + 350);
    await expect(aside).toHaveAttribute("data-sidebar-state", "peek");
    await page.mouse.move(130, 300, { steps: 6 });
    await page.mouse.move(200, 650, { steps: 6 });
    await page.mouse.move(RAIL_PX + pinnedAside.width - 3, 120, { steps: 6 });
    await page.waitForTimeout(CLOSE_MS + 350);
    await expect(aside).toHaveAttribute("data-sidebar-state", "peek");

    // 4. Off the sidebar: still open inside the grace, closed once it has run.
    await page.mouse.move(800, 400);
    await page.waitForTimeout(CLOSE_MS - 100);
    await expect(aside).toHaveAttribute("data-sidebar-state", "peek");
    await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
    read = await readLog(page, since);
    expect(read.transitions.map(({ from, to }) => `${from}>${to}`)).toEqual(["hidden>peek", "peek>hidden"]);
    const left = moveAt(read.moves, 800, 400);
    const closed = read.transitions[1].t - left;
    expect(closed).toBeGreaterThanOrEqual(CLOSE_MS - 5);
    expect(closed).toBeLessThan(CLOSE_MS + SLACK_MS);
    // One class change with each state change: no flap on the way in or out.
    expect(read.classChanges).toBe(2);
    await page.waitForTimeout(400);
    expect((await readLog(page, since)).transitions).toHaveLength(2);

    // The chat list was never remounted (B29).
    expect(await page.evaluate((s) => (document.querySelector(`${s} [data-sidebar-chat-list]`) as Element & { __peekMark?: boolean }).__peekMark, ASIDE)).toBe(true);
  });

  test("a rest and a press on the icon pin the sidebar, once", async ({ page }) => {
    const aside = page.locator(ASIDE);
    await page.getByRole("button", { name: "Hide sidebar" }).click();
    await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
    await page.mouse.move(700, 400);
    const icon = await box(page, "[data-sidebar-toggle]");
    await startLog(page);

    const since = await now(page);
    await page.mouse.move(icon.left + icon.width / 2, icon.top + icon.height / 2);
    await page.waitForTimeout(300);
    await expect(aside).toHaveAttribute("data-sidebar-state", "peek");
    // The press lands on the icon, which pins.
    const toggle = page.getByRole("button", { name: "Show sidebar" });
    await toggle.click();
    await expect(aside).toHaveAttribute("data-sidebar-state", "pinned");
    await expect(page.getByRole("button", { name: "Hide sidebar" })).toHaveAttribute("aria-expanded", "true");
    await page.mouse.move(700, 400);
    await page.waitForTimeout(CLOSE_MS + 300);

    const read = await readLog(page, since);
    expect(read.transitions.map(({ from, to }) => `${from}>${to}`)).toEqual(["hidden>peek", "peek>pinned"]);
    expect(read.classChanges).toBe(2);
    // Pinned is in the flow again: the page column starts at its edge, and the choice is remembered (B8).
    const pinned = await box(page, ASIDE);
    expect(pinned.left).toBe(RAIL_PX);
    expect((await box(page, "[data-shell-page-column]")).left).toBe(RAIL_PX + pinned.width);
    expect(await box(page, "[data-sidebar-toggle]")).toEqual(icon);
    expect(await page.evaluate(() => localStorage.getItem("aa:sidebarHidden"))).toBe("0");
  });

  // Shell audit: Radix opened the account menu (since 2026-11-15 the account panel, a dialog) on pointerdown and set
  // pointer-events: none on body, so the click that pins never reached the aside, and a right-click raises no click at
  // all. Leaving the sidebar's box then closed the peek under the open menu, over a hidden, inert sidebar. The press
  // on anything that opens a popup (aria-haspopup) now pins first.
  test("a menu opened from inside a peek pins the sidebar first, so the menu outlives leaving its box", async ({ page }) => {
    const aside = page.locator(ASIDE);
    const peek = async () => {
      await page.mouse.move(700, 400);
      const icon = await box(page, "[data-sidebar-toggle]");
      await page.mouse.move(icon.left + icon.width / 2, icon.top + icon.height / 2, { steps: 3 });
      await page.waitForTimeout(OPEN_MS + SLACK_MS);
      await expect(aside).toHaveAttribute("data-sidebar-state", "peek");
    };
    const hide = async () => {
      await page.getByRole("button", { name: "Hide sidebar" }).click();
      await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
    };

    // The account panel opens from the rail, which stands still: the list closes when the pointer leaves, and the panel
    // stays.
    await hide();
    await peek();
    const card = await box(page, "[data-app-rail-card] button[aria-haspopup='dialog']");
    await page.mouse.move(card.left + card.width / 2, card.top + card.height / 2, { steps: 6 });
    await page.mouse.down();
    await page.mouse.up();
    const panel = page.getByRole("dialog", { name: "Your account" });
    await expect(panel).toBeVisible();
    await page.mouse.move(900, card.top - 100, { steps: 6 });
    await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    const menu = page.getByRole("menu");

    // A chat row's right-click menu, which opens at the pointer and can reach past the sidebar's edge.
    await peek();
    const row = await box(page, `${ASIDE} [data-sidebar-chat-row]`);
    const x = row.left + row.width - 30;
    const y = row.top + row.height / 2;
    await page.mouse.move(x, y, { steps: 6 });
    await page.mouse.click(x, y, { button: "right" });
    await expect(aside).toHaveAttribute("data-sidebar-state", "pinned");
    await expect(menu).toBeVisible();
    const opened = await menu.boundingBox();
    await page.mouse.move(opened!.x + opened!.width - 10, opened!.y + 20, { steps: 6 });
    await page.waitForTimeout(CLOSE_MS + SLACK_MS);
    await expect(aside).toHaveAttribute("data-sidebar-state", "pinned");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("desktop square rail tiles and their frames have 12px corners", async ({ page }) => {
    const corners = await page.evaluate(() => {
      const frames = [...document.querySelectorAll('[data-app-rail="desktop"] [data-app-rail-picture][data-app-rail-shape="square"]')];
      return frames.map((frame) => {
        const picture = frame.querySelector("[data-entry-picture]");
        return {
          kind: picture?.getAttribute("data-entry-picture") ?? null,
          frameRadius: getComputedStyle(frame).borderRadius,
          pictureRadius: picture ? getComputedStyle(picture).borderRadius : null,
        };
      });
    });
    expect(corners.length).toBeGreaterThan(0);
    for (const tile of corners) {
      expect(tile.frameRadius, `${tile.kind} frame`).toBe("12px");
      expect(tile.pictureRadius, `${tile.kind} picture`).toBe("12px");
    }
  });

  test("a finger resting on the icon never peeks (ruling 18)", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
    const page = await context.newPage();
    try {
      await page.goto(`${GALLERY}?controls=0&state=hidden`);
      const aside = page.locator(ASIDE);
      await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
      await startLog(page);
      const since = await now(page);
      const icon = await box(page, "[data-sidebar-toggle]");
      const x = icon.left + icon.width / 2;
      const y = icon.top + icon.height / 2;
      // A finger down on the icon that moves a little and rests past the dwell: touch pointermoves, then a cancel, so
      // no press lands. The peek listens to mouse and pen only.
      const cdp = await context.newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + 1, y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + 2, y: y + 1 }] });
      await page.waitForTimeout(OPEN_MS + 250);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
      await page.waitForTimeout(100);
      const read = await readLog(page, since);
      expect(read.moves.length).toBeGreaterThan(0);
      expect(read.transitions).toEqual([]);
      expect(read.classChanges).toBe(0);
      await expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
    } finally {
      await context.close();
    }
  });
});
