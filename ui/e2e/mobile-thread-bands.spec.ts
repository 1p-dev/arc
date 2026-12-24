/**
 * The chat thread keeps clear bands on a phone (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 97, lane shell-phone): nothing in the
 * thread sits under the floating chat controls at any scroll position, nothing sits under the "Start of reply" or
 * jump pills when the thread rests at its end, the reply a "Start of reply" jump lands on starts in the open, and every
 * reply footer is whole (each piece shown entire or not at all, its actions menu on screen, no dangling separator), its
 * actions trigger never narrower than its own width, with a 44 px press on a touch screen (live phone check SHELL-11).
 * On a phone the chat's controls (information and the actions ⋮, which holds Share and Chat settings there; Frank,
 * 2026-11-13) stand in the shell's floating lane (private-repo/1p/plans/ui-shell/ B48), between the sidebar icon
 * and the status corner on the same 10px row, and the thread starts right under the lane with no band of its own;
 * they stay there while the composer's field has focus, and nothing of them stands above the input. The corner is the
 * bell alone (private-repo/1p/plans/mobile-shell/, section 04), so it stands clear of the controls' whole pill at
 * 320 with nothing measured, the "Live call" badge leading the pill during a call. At 320, 375, 390 and 430 wide, light and dark, with the
 * composer idle and with a four-line draft and the keyboard up (the window shrunk by the keyboard's height), in a long
 * thread and a short one. At 1280 the desktop thread is pinned as it was: the controls float over the thread with no
 * band, Share and the gear stand in the strip beside the input, and the footer shows every piece.
 *
 * Gateway-agnostic: the page is the shell-phone gallery (ui/dev-cards/gallery-shell-phone.tsx), the real Thread in a
 * stand-in shell, served by the dev server Playwright points at. In the main checkout `npm run e2e:mobile` serves it
 * itself. From a lane worktree, run the worktree's own server from a config that merges `vite.config.ts` with its own
 * `cacheDir` (the default cache is the main checkout's `node_modules/.vite` through the symlink; dev-skills/testing-live),
 * then point the run at it:
 *
 *   VITE_NO_HTTPS=1 npx vite --config <lane config> --port 3471 --strictPort --host 127.0.0.1   # from ui/
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3471 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=mobile mobile-thread-bands.spec.ts
 */
import { expect, test, type Browser, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-shell-phone.html";

/** Phone sizes from the smallest supported width up: iPhone SE (1st and 3rd), iPhone 14 and 14 Pro Max. */
const PHONES = [
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 390, height: 844 },
  { width: 430, height: 932 },
] as const;
const THEMES = ["light", "dark"] as const;
/** The software keyboard takes about two fifths of a phone's height. */
const KEYBOARD_SHARE = 0.4;

type Box = { left: number; top: number; right: number; bottom: number };
type Offender = { text: string; box: Box; under: string };
type Report = {
  viewport: Box;
  controls: Box | null;
  pills: string[];
  /** Text lines and controls in the thread that lie partly or wholly under the chat controls. */
  underControls: Offender[];
  /** Text lines and controls in the thread that lie under a visible pill or the composer. */
  underPills: Offender[];
  /** Footer pieces cut by an edge, footers whose last shown piece is a separator, menus off screen, tab stops that show
   *  nothing. A footer the reader has scrolled half away is not off screen: see `scrolledAway`. */
  footerFaults: string[];
  footers: number;
  /** Per footer in view, the texts it shows whole, and a label cut with an ellipsis as its text and "…". */
  footerShown: string[][];
};

/** Runs in the page: what the thread draws, where, and what covers it. */
function measure(): Report {
  const box = (r: DOMRect | Box): Box => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  const meets = (a: Box, b: Box) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  const inside = (a: Box, b: Box) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
  const clip = (a: Box, b: Box): Box | null => {
    const c = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
    return c.right - c.left > 0.5 && c.bottom - c.top > 0.5 ? c : null;
  };
  const region = document.querySelector("[data-chat-transcript-region]");
  if (!region) throw new Error("no transcript region");
  const scroller = [...region.querySelectorAll<HTMLElement>("*")].find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
  if (!scroller) throw new Error("no thread viewport");
  const viewport = box(scroller.getBoundingClientRect());
  const controlsEl = document.querySelector("[data-testid=chat-header-controls]");
  const controls = controlsEl ? box(controlsEl.getBoundingClientRect()) : null;
  const pillEls = [...document.querySelectorAll<HTMLButtonElement>("button")].filter(
    (b) => /^(Start of reply|Scroll to end|New messages)/.test((b.textContent ?? "").trim()) && b.getAttribute("aria-hidden") !== "true",
  );
  const composer = document.querySelector(".composer-root");
  const obstacles: Array<{ name: string; box: Box }> = pillEls.map((b) => ({ name: (b.textContent ?? "").trim(), box: box(b.getBoundingClientRect()) }));
  if (composer) obstacles.push({ name: "composer", box: box(composer.getBoundingClientRect()) });

  // The part of a box that is drawn: inside every clipping ancestor up to the viewport, and none if an ancestor is
  // invisible (a collapsed log, a footer's wrapped-away line, the settled row while the progress line runs).
  const shown = (r: Box, from: Element | null): Box | null => {
    let seen: Box | null = r;
    for (let el = from; el && seen; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return null;
      if (el === scroller) break;
      if (style.overflowX !== "visible" || style.overflowY !== "visible") seen = clip(seen, box(el.getBoundingClientRect()));
    }
    return seen && clip(seen, viewport);
  };

  // Every line of text and every control drawn in the thread, as the part of it the viewport shows.
  const pieces: Array<{ text: string; box: Box }> = [];
  const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (!text) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      const seen = shown(box(r), node.parentElement);
      if (seen) pieces.push({ text: text.slice(0, 40), box: seen });
    }
  }
  for (const el of scroller.querySelectorAll<HTMLElement>("button, [role=button], svg")) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const seen = shown(box(r), el);
    if (seen) pieces.push({ text: `<${el.tagName.toLowerCase()} ${el.getAttribute("aria-label") ?? (el.textContent ?? "").trim().slice(0, 30)}>`, box: seen });
  }
  const underControls = controls ? pieces.filter((p) => meets(p.box, controls)).map((p) => ({ ...p, under: "controls" })) : [];
  const underPills = pieces.flatMap((p) => obstacles.filter((o) => meets(p.box, o.box)).map((o) => ({ ...p, under: o.name })));

  // Footers: every piece either whole inside the row (and inside whatever clips it within the row) or not shown; a
  // label that cuts itself with an ellipsis may be cut, but shows at least a letter and its ellipsis; and every tab
  // stop shows something, so a keyboard or screen reader never lands on a control the eye cannot see.
  const footerFaults: string[] = [];
  const footerShown: string[][] = [];
  const slots = [...scroller.querySelectorAll<HTMLElement>("[data-progress-slot]")];
  const lastSlot = slots[slots.length - 1];
  let footers = 0;
  for (const slot of slots) {
    const row = slot.querySelector<HTMLElement>(":scope > span > span");
    if (!row) continue;
    const rowBox = box(row.getBoundingClientRect());
    if (!clip(rowBox, viewport)) {
      if (slot === lastSlot) footerFaults.push("the last reply's footer is out of view");
      continue;
    }
    // An earlier reply's footer may lie across the thread's top edge, as any line of a scrolled thread may, and which
    // one does depends only on how tall the replies under it are. The last reply's footer has nothing under it to
    // scroll for, so it is always judged, and so is a footer cut by any other edge.
    const scrolledAway = slot !== lastSlot && rowBox.top < viewport.top - 0.5;
    if (scrolledAway) continue;
    footers += 1;
    const shown: Array<{ text: string; right: number }> = [];
    /** The width each text node shows, for the tab stops below. */
    const shownWidth = new Map<Node, number>();
    const rowWalker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = rowWalker.nextNode(); node; node = rowWalker.nextNode()) {
      const text = (node.textContent ?? "").trim();
      if (!text) continue;
      // The clip this text answers to: the row, narrowed by every clipping element between them.
      let limit: Box | null = rowBox;
      for (let el = node.parentElement; el && el !== row && limit; el = el.parentElement) {
        if (getComputedStyle(el).overflow !== "visible") limit = clip(limit, box(el.getBoundingClientRect()));
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = box(range.getBoundingClientRect());
      if (!limit || !meets(r, limit)) continue; // not shown
      const seen = clip(r, limit);
      shownWidth.set(node, seen ? seen.right - seen.left : 0);
      const parent = node.parentElement ? getComputedStyle(node.parentElement) : null;
      const ellipsis = parent?.textOverflow === "ellipsis" && parent.overflow !== "visible" && parent.whiteSpace === "nowrap";
      // What the eye gets: the whole text, or for a label cut with an ellipsis, the part its clip lets through.
      let drawn: Box = r;
      if (inside(r, limit)) shown.push({ text, right: r.right });
      else if (ellipsis && seen && seen.top <= r.top + 0.5 && seen.bottom >= r.bottom - 0.5 && seen.right - seen.left >= 16) {
        shown.push({ text: `${text}…`, right: seen.right });
        drawn = seen;
      } else footerFaults.push(`cut: "${text}" at ${Math.round(r.left)}..${Math.round(r.right)} in ${Math.round(limit.left)}..${Math.round(limit.right)}`);
      if (!inside(drawn, viewport) && meets(drawn, viewport)) footerFaults.push(`off screen: "${text}"`);
    }
    shown.sort((a, b) => a.right - b.right);
    footerShown.push(shown.map((s) => s.text));
    const last = shown[shown.length - 1];
    if (last && last.text === "·") footerFaults.push(`ends on a separator: ${shown.map((s) => s.text).join(" ")}`);
    for (const button of row.querySelectorAll<HTMLElement>("button")) {
      if (!inside(box(button.getBoundingClientRect()), rowBox) || !inside(box(button.getBoundingClientRect()), viewport)) {
        footerFaults.push(`button off the row: ${button.getAttribute("aria-label") ?? (button.textContent ?? "").trim()}`);
      }
    }
    // The actions trigger never gives way to the line (live phone check SHELL-11: 16 px wide at 320 on a full footer):
    // 28 px under a mouse, 44 on a touch screen, where its press reaches 44 px each way, every point of it its own.
    // Its press is read only where nothing else (the controls' band, a pill, the composer) lies over where it reaches.
    const trigger = row.querySelector<HTMLElement>("button[title='Message actions']");
    if (trigger) {
      const t = box(trigger.getBoundingClientRect());
      const coarse = matchMedia("(pointer: coarse)").matches;
      const wide = coarse ? 44 : 28;
      if (t.right - t.left < wide - 0.5) footerFaults.push(`actions trigger ${Math.round((t.right - t.left) * 10) / 10} px wide, not ${wide}`);
      const reach: Box = { left: t.left - 3, top: t.top - 8, right: t.right, bottom: t.bottom + 8 };
      if (coarse && inside(reach, viewport) && !obstacles.some((o) => meets(reach, o.box)) && !(controls && meets(reach, controls))) {
        const own = (x: number, y: number) => {
          const at = document.elementFromPoint(x, y);
          return at !== null && trigger.contains(at);
        };
        const midX = (t.left + t.right) / 2;
        const midY = (t.top + t.bottom) / 2;
        let across = 0;
        let down = 0;
        for (let x = Math.floor(t.left) - 12; x < t.right + 12; x += 1) if (own(x + 0.5, midY)) across += 1;
        for (let y = Math.floor(t.top) - 12; y < t.bottom + 12; y += 1) if (own(midX, y + 0.5)) down += 1;
        if (across < 44 || down < 44) footerFaults.push(`actions trigger's press ${across} x ${down}, not 44 x 44`);
      }
    }
    for (const stop of row.querySelectorAll<HTMLElement>("[tabindex='0']")) {
      let width = 0;
      const stopWalker = document.createTreeWalker(stop, NodeFilter.SHOW_TEXT);
      for (let node = stopWalker.nextNode(); node; node = stopWalker.nextNode()) {
        if ((node.textContent ?? "").trim() !== "·") width += shownWidth.get(node) ?? 0;
      }
      if (width < 8) footerFaults.push(`a tab stop that shows nothing (${Math.round(width)} px of text): ${(stop.getAttribute("aria-label") ?? "").slice(0, 40)}`);
    }
  }
  return { viewport, controls, pills: pillEls.map((b) => (b.textContent ?? "").trim()), underControls, underPills, footerFaults, footers, footerShown };
}

/** The phone's top row (usePhoneShellRow): its 6px inset, the row's 32px controls and 6px under them. */
const LANE_PX = 44;
/** The row's top inset, the controls' height, the left clearance (SHELL_PHONE_ROW_CLEAR_PX) and the corner's gap. */
const ROW_TOP_PX = 6;
const ROW_PX = 32;
const LANE_CLEAR_PX = 50;
const LANE_GAP_PX = 8;

type Lane = {
  band: boolean;
  icon: Box | null;
  slot: Box | null;
  controls: Box | null;
  controlsInSlot: boolean;
  /** Whether the strip of Share and the gear shows beside the input: never on a phone, where they are in the ⋮. */
  stripShown: boolean;
  corner: Box | null;
  /** The corner's buttons: the bell alone on a phone. */
  buttons: number;
  bell: boolean;
  viewportTop: number;
};

/** Runs in the page: the lane's three parts, where they stand, and where the thread starts. */
function measureLane(): Lane {
  const box = (el: Element | null): Box | null => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  };
  const controls = document.querySelector("[data-testid=chat-header-controls]");
  const slot = document.querySelector("[data-shell-phone-lane-slot]");
  const corner = document.querySelector("[data-shell-corner-root]");
  const region = document.querySelector("[data-chat-transcript-region]");
  const scroller = [...(region?.querySelectorAll<HTMLElement>("*") ?? [])].find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
  return {
    band: document.querySelector("[data-thread-corner-band]") !== null,
    icon: box(document.querySelector("[data-sidebar-toggle-holder]")),
    slot: box(slot),
    controls: box(controls),
    controlsInSlot: !!(slot && controls && slot.contains(controls)),
    stripShown: (() => {
      const strip = document.querySelector("[data-chat-controls-strip]");
      return !!strip && strip.getBoundingClientRect().width > 0;
    })(),
    corner: box(corner),
    buttons: corner?.querySelectorAll("button").length ?? 0,
    bell: corner?.querySelector("[data-shell-bell]") != null,
    viewportTop: scroller?.getBoundingClientRect().top ?? Number.NaN,
  };
}

/** B48: the controls in the lane's middle, on the icon's row, clear of both ends; the thread right under the lane. */
function expectControlsInLane(lane: Lane, where: string) {
  expect(lane.band, `${where}: no band of the thread's own`).toBe(false);
  expect(lane.controlsInSlot, `${where}: the controls are in the lane`).toBe(true);
  expect(lane.stripShown, `${where}: nothing of the controls above the input`).toBe(false);
  const { icon, controls, corner } = lane;
  if (!icon || !controls || !corner) throw new Error(`${where}: the lane's parts: ${JSON.stringify(lane)}`);
  const middle = (b: Box) => (b.top + b.bottom) / 2;
  expect(controls.top, `${where}: on the row's 10px inset`).toBeCloseTo(ROW_TOP_PX, 0);
  expect(controls.bottom - controls.top, `${where}: the row's height`).toBeCloseTo(ROW_PX, 0);
  expect(middle(controls), `${where}: centred on the sidebar icon`).toBeCloseTo(middle(icon), 0);
  expect(middle(controls), `${where}: centred on the corner`).toBeCloseTo(middle(corner), 0);
  expect(controls.left, `${where}: clear of the sidebar icon`).toBeCloseTo(LANE_CLEAR_PX, 0);
  expect(controls.left, `${where}: right of the sidebar icon`).toBeGreaterThan(icon.right);
  expect(corner.left - controls.right, `${where}: the corner the gap clear of the controls`).toBeGreaterThanOrEqual(LANE_GAP_PX - 0.5);
  expect(lane.bell, `${where}: the bell shows`).toBe(true);
  expect(lane.buttons, `${where}: the bell alone`).toBe(1);
  expect(lane.viewportTop, `${where}: the thread starts right under the lane`).toBeCloseTo(LANE_PX, 0);
}

async function open(browser: Browser, baseURL: string | undefined, width: number, height: number, query: string) {
  const context = await browser.newContext({ baseURL, viewport: { width, height }, deviceScaleFactor: 1, isMobile: width < 768, hasTouch: width < 768 });
  const page = await context.newPage();
  await page.goto(`${GALLERY}?${query}`);
  await page.locator("[data-progress-slot]").first().waitFor();
  // The web fonts swap in when they arrive and change every width on the line; measure with them in.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // The thread settles hidden and fades in pinned to its end (useThreadReveal); the pills spring in over 300 ms.
  await page.waitForTimeout(1200);
  return { page, close: () => context.close() };
}

async function settle(page: Page) {
  await page.waitForTimeout(450);
}

async function scrollThread(page: Page, to: number | "end") {
  await page.evaluate((target) => {
    const region = document.querySelector("[data-chat-transcript-region]");
    const scroller = [...(region?.querySelectorAll<HTMLElement>("*") ?? [])].find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    if (!scroller) throw new Error("no thread viewport");
    const max = scroller.scrollHeight - scroller.clientHeight;
    scroller.scrollTop = target === "end" ? max : Math.round(max * target);
  }, to);
  await settle(page);
}

function expectClearOfControls(report: Report, where: string) {
  expect(report.underControls, `${where}: thread content under the chat controls`).toEqual([]);
}

function expectRestingEndClear(report: Report, where: string) {
  expect(report.underPills, `${where}: thread content under a pill or the composer at the thread's end`).toEqual([]);
  expect(report.footerFaults, `${where}: reply footers`).toEqual([]);
  expect(report.footers, `${where}: a footer in view`).toBeGreaterThan(0);
}

for (const { width, height } of PHONES) {
  for (const theme of THEMES) {
    test.describe(`phone ${width}x${height} ${theme}`, () => {
      test("long thread: controls clear everywhere, the end clear of the pills, the reply start in the open", async ({ browser, baseURL }) => {
        const { page, close } = await open(browser, baseURL, width, height, `theme=${theme}`);
        try {
          expectControlsInLane(await page.evaluate(measureLane), "end");
          expectRestingEndClear(await page.evaluate(measure), "end");
          expectClearOfControls(await page.evaluate(measure), "end");
          for (const at of [0, 0.25, 0.5, 0.75]) {
            await scrollThread(page, at);
            expectClearOfControls(await page.evaluate(measure), `scrolled to ${at}`);
          }
          await scrollThread(page, "end");
          const startOfReply = page.getByRole("button", { name: "Start of reply" });
          if (await startOfReply.isVisible()) {
            await startOfReply.click();
            await settle(page);
            const report = await page.evaluate(measure);
            expectClearOfControls(report, "after Start of reply");
            // The reply's first line is in view and in the open.
            const firstLine = await page.evaluate(() => {
              const replies = document.querySelectorAll<HTMLElement>("[data-message-id]");
              const reply = replies[replies.length - 1];
              const text = reply.querySelector(".prose, p, h3");
              const r = (text ?? reply).getBoundingClientRect();
              return { top: r.top, bottom: r.top + 20 };
            });
            expect(firstLine.top, "the reply starts inside the viewport").toBeGreaterThanOrEqual(report.viewport.top - 0.5);
            if (report.controls) expect(firstLine.top, "the reply starts below the chat controls").toBeGreaterThanOrEqual(report.controls.bottom - 0.5);
          }
        } finally {
          await close();
        }
      });

      test("short thread: clear at rest", async ({ browser, baseURL }) => {
        const { page, close } = await open(browser, baseURL, width, height, `theme=${theme}&thread=short`);
        try {
          expectControlsInLane(await page.evaluate(measureLane), "short");
          const report = await page.evaluate(measure);
          expectClearOfControls(report, "short");
          expectRestingEndClear(report, "short");
        } finally {
          await close();
        }
      });

      test("composer open with the keyboard up: clear at the end and under the controls", async ({ browser, baseURL }) => {
        const { page, close } = await open(browser, baseURL, width, height, `theme=${theme}`);
        try {
          await page.setViewportSize({ width, height: Math.round(height * (1 - KEYBOARD_SHARE)) });
          await page.locator(".composer-root textarea").first().fill(
            ["Four lines of a draft", "about the Wednesday taster", "and what to bring", "on the day"].join("\n"),
          );
          await settle(page);
          // The controls stay in the lane while the composer's field has focus: the lane stays, so hiding them would
          // give the thread nothing back.
          await expect(page.getByTestId("chat-header-controls")).toBeVisible();
          expectControlsInLane(await page.evaluate(measureLane), "keyboard");
          await scrollThread(page, "end");
          const report = await page.evaluate(measure);
          expectClearOfControls(report, "keyboard, end");
          expectRestingEndClear(report, "keyboard, end");
          await scrollThread(page, 0);
          expectClearOfControls(await page.evaluate(measure), "keyboard, top");
          // The draft kept and the keyboard down (the window back to its height): the controls where they were, clear.
          await page.locator(".composer-root textarea").first().blur();
          await page.setViewportSize({ width, height });
          await settle(page);
          await expect(page.getByTestId("chat-header-controls")).toBeVisible();
          expectControlsInLane(await page.evaluate(measureLane), "keyboard down");
          await scrollThread(page, "end");
          const after = await page.evaluate(measure);
          expectClearOfControls(after, "draft kept, keyboard down, end");
          expectRestingEndClear(after, "draft kept, keyboard down, end");
        } finally {
          await close();
        }
      });
    });
  }
}

test.describe("the corner is the bell alone beside the controls (mobile shell section 04)", () => {
  test("at every phone width the bell stands clear of the controls' whole pill", async ({ browser, baseURL }) => {
    for (const { width, height } of PHONES) {
      const { page, close } = await open(browser, baseURL, width, height, "thread=short");
      try {
        const lane = await page.evaluate(measureLane);
        expectControlsInLane(lane, `${width}`);
        // The controls keep their whole pill: two 26 px triggers (information and the ⋮), 4 px apart, 4 px in.
        expect(lane.controls!.right - lane.controls!.left, `${width}: the pill whole`).toBeCloseTo(64, 0);
      } finally {
        await close();
      }
    }
  });

  // Frank, 2026-11-13: "dont move the live call buttons". During a call the badge leads the controls' pill in the
  // lane, as it always stood, its words never cut, and the bell still stands clear of it at 320.
  test("during a call the Live call badge leads the pill in the lane, whole, clear of the bell", async ({ browser, baseURL }) => {
    const { page, close } = await open(browser, baseURL, 320, 568, "thread=short&call=1");
    try {
      const lane = await page.evaluate(measureLane);
      expectControlsInLane(lane, "call");
      const pill = await page.evaluate(() => {
        const controls = document.querySelector("[data-testid=chat-header-controls]");
        const first = controls?.firstElementChild;
        return {
          leads: first?.hasAttribute("data-live-call-badge") ?? false,
          cut: controls ? controls.scrollWidth - controls.clientWidth : -1,
          width: controls?.getBoundingClientRect().width ?? 0,
        };
      });
      expect(pill.leads, "the badge leads the pill").toBe(true);
      expect(pill.cut, "the pill whole").toBe(0);
      expect(pill.width, "wider than the two triggers alone").toBeGreaterThan(64);
    } finally {
      await close();
    }
  });
});

/** A model name too long for a phone's footer line, and the footer's own words for it. */
const LONG_MODEL = "google/gemini-2.5-flash-preview-thinking-exp";
const LONG_LABEL = "gemini 2.5 flash preview thinking exp";

/** The last footer's model text, whole or cut with an ellipsis, and whether it shows the usage's input and output. */
function lastFooter(report: Report) {
  const shown = report.footerShown[report.footerShown.length - 1] ?? [];
  const model = shown.find((t) => t === LONG_LABEL || (t.endsWith("…") && LONG_LABEL.startsWith(t.slice(0, -1)))) ?? null;
  // A count and its unit are two text nodes ("2.0k", " in"), in order along the line.
  const line = shown.join(" ");
  return { shown, model, input: line.includes("2.0k in"), output: line.includes("227 out") };
}

for (const { width, height } of PHONES) {
  test(`a long model name at ${width}: the model whole or cut with an ellipsis, the input whole, both tooltips in reach`, async ({ browser, baseURL }) => {
    const { page, close } = await open(browser, baseURL, width, height, `thread=short&model=${LONG_MODEL}`);
    try {
      const report = await page.evaluate(measure);
      expect(report.footerFaults).toEqual([]);
      expect(report.footers).toBeGreaterThan(0);
      const footer = lastFooter(report);
      expect(footer.model, `the model shows: ${footer.shown.join(" ")}`).not.toBeNull();
      // At least its first four letters and the ellipsis (the full name is in its tooltip and its accessible name).
      expect(footer.model!.replace("…", "").length, footer.shown.join(" ")).toBeGreaterThanOrEqual(4);
      // The input always shows; the output follows once the whole name is in (DECISIONS 97, the order model, input,
      // output, cached, calls), so a line too narrow for both leaves the output out whole.
      expect(footer.input, `the input shows: ${footer.shown.join(" ")}`).toBe(true);
      if (footer.model !== LONG_LABEL) expect(footer.output, `the output waits for the whole name: ${footer.shown.join(" ")}`).toBe(false);
    } finally {
      await close();
    }
  });
}

test("an older reply at 320 (its time with the date): the footer line is narrower and still shows the model and the input", async ({ browser, baseURL }) => {
  for (const model of [LONG_MODEL, "anthropic/claude-opus-5-5"]) {
    const { page, close } = await open(browser, baseURL, 320, 568, `thread=short&when=old&model=${model}`);
    try {
      const report = await page.evaluate(measure);
      expect(report.footerFaults, model).toEqual([]);
      const shown = report.footerShown[report.footerShown.length - 1] ?? [];
      expect(shown.some((t) => /\(.+\)/.test(t)), `the time carries its date: ${shown.join(" ")}`).toBe(true);
      expect(shown.some((t) => t.startsWith("opus") || t.startsWith("gemini") || t.startsWith("gem")), `${model}: ${shown.join(" ")}`).toBe(true);
      expect(shown.join(" "), model).toContain("2.0k in");
    } finally {
      await close();
    }
  }
});

test.describe("desktop 1280", () => {
  for (const theme of THEMES) {
    test(`${theme}: the controls float over the thread, Share and the gear beside the input, and the footer shows every piece`, async ({ browser, baseURL }) => {
      const { page, close } = await open(browser, baseURL, 1280, 800, `theme=${theme}`);
      try {
        const report = await page.evaluate(measure);
        expect(report.controls, "the chat controls").not.toBeNull();
        // No band on the desktop: the thread's viewport starts at the top, under the floating controls.
        expect(report.viewport.top).toBeLessThanOrEqual((report.controls?.top ?? 0) - 7.5);
        // Share and the gear stand in the strip down by the input, not in the pill.
        const strip = page.locator("[data-chat-controls-strip]");
        await expect(strip).toBeVisible();
        expect((await strip.boundingBox())!.y, "the strip stands down by the input").toBeGreaterThan(400);
        await expect(page.getByTestId("chat-header-controls").getByRole("button", { name: "Share" })).toHaveCount(0);
        expect(report.footerFaults).toEqual([]);
        const lastFooter = await page.evaluate(() => {
          const slots = document.querySelectorAll("[data-progress-slot]");
          return (slots[slots.length - 1].textContent ?? "").replace(/\s+/g, " ");
        });
        for (const piece of ["8 steps", "opus 5.5", "2.0k in", "227 out", "96% cached", "6 calls"]) expect(lastFooter).toContain(piece);
        // The measure still sees the last reply's footer cut: scrolled until the thread's bottom edge runs through it.
        await page.evaluate(() => {
          const region = document.querySelector("[data-chat-transcript-region]");
          const scroller = [...(region?.querySelectorAll<HTMLElement>("*") ?? [])].find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
          const slots = document.querySelectorAll("[data-progress-slot]");
          const row = slots[slots.length - 1]?.querySelector(":scope > span > span");
          if (!scroller || !row) throw new Error("no thread viewport or footer");
          const line = row.getBoundingClientRect();
          scroller.scrollTop -= Math.round(scroller.getBoundingClientRect().bottom - (line.top + line.bottom) / 2);
        });
        await settle(page);
        expect((await page.evaluate(measure)).footerFaults, "a cut last footer is a fault").toContain('off screen: "opus 5.5"');
      } finally {
        await close();
      }
    });
  }
});
