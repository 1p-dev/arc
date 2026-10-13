/**
 * A picked row's detail folds after the answer, as the demo folds it (DECISIONS 69). The demo's places card draws the
 * detail only while its row is picked and the card is not answered (`exp === p.id && !answered`), so Book a table
 * folds it; a reopened card (the answered tag's cross, ruling 27) shows it again on the picked row. The fold is the
 * move it opened with (reveal.ts: a measured 270 ms spring, bounce 0, whole pixels), and the card's height change must
 * not move the thread: each frame of the fold keeps the detail's top where it was on screen (lib/keep-in-place.ts), so
 * nothing above it moves, and when the card is last and the scroller's range shrinks under it the thread adds the
 * missing height under its last message.
 *
 * jsdom lays nothing out, so the detail's height is read from what the reveal writes, and the scroller is a fake with
 * a browser's rules (Tabs.height.test.tsx): its range is the content's height less its own, and `scrollTop` is clamped
 * to that range, so a shrink at the bottom drags everything above it down unless something holds it.
 */
import fs from "node:fs";
import path from "node:path";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerScrollerHold } from "@/lib/keep-in-place";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/rows-that-open.json"), "utf8")) as {
  title: string;
  components: CardSpec["components"];
  data: Record<string, unknown>;
  finalActions: string[];
};

/** The open detail's height (the demo's hours line and its 28 px pills under 10 px of air). */
const DETAIL_PX = 70;
/** The detail's top in the content, what follows it to the content's end, and the scroller's own height. */
const DETAIL_Y = 1400;
const BELOW = 220;
const VIEW = 600;

function placesCard(state: CardRecord["state"], revision: number): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_settle69places000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: recipe.title,
    spec: { components: recipe.components },
    // Ember & Rye picked: its detail is open under its words.
    data: { ...recipe.data, selection: "ember" },
    finalActions: recipe.finalActions,
    wait: true,
    round: 1,
    revision,
    state,
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    answeredEntryId: state === "answered" ? "entry-1" : null,
  };
}

/** What the reveal wrote: `auto` is the open detail's measured height. */
const heightOf = (box: HTMLElement) => (box.style.height === "auto" || box.style.height === "" ? DETAIL_PX : parseFloat(box.style.height));

let offsetHeight: PropertyDescriptor | undefined;
beforeEach(() => {
  offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains("uc-detail-inner")) return DETAIL_PX;
      if (this.classList.contains("uc-detail")) return heightOf(this);
      return 0;
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight);
});

/** The first row's detail inside a fake browser scroller, scrolled to its bottom: the card is the last thing in the thread. */
function fakeThread(scroller: HTMLElement, detail: HTMLElement) {
  let stored = 0;
  let spacer = 0;
  const max = () => Math.max(0, DETAIL_Y + heightOf(detail) + BELOW + spacer - VIEW);
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => VIEW });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => max() + VIEW });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => Math.min(stored, max()),
    set: (value: number) => {
      stored = Math.max(0, Math.min(value, max()));
    },
  });
  vi.spyOn(detail, "getBoundingClientRect").mockImplementation(() => {
    const top = DETAIL_Y - scroller.scrollTop;
    const height = heightOf(detail);
    return { top, bottom: top + height, left: 0, right: 720, width: 720, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  scroller.scrollTop = max();
  return { extend: (px: number) => (spacer += px), spacer: () => spacer, top: () => detail.getBoundingClientRect().top };
}

function draw(card: CardRecord, answered?: string) {
  const view = (c: CardRecord, a?: string) => (
    <div data-testid="scroller" style={{ overflowY: "auto" }}>
      <UiSurface card={c} onAction={() => {}} readOnly={false} answered={a} live />
    </div>
  );
  const result = render(view(card, answered));
  return { ...result, redraw: (c: CardRecord, a?: string) => result.rerender(view(c, a)) };
}

/** The row's detail, beside the row's own radio (lane cards-a11y). */
const detailOf = (name: string) => screen.getByRole("radio", { name: new RegExp(name) }).closest(".uc-choice")?.querySelector(".uc-detail") as HTMLElement;

describe("a picked row's detail folds after the answer (DECISIONS 69)", () => {
  it("folds the open detail when the card is answered, with the move it opened with, and shows it again when the card is reopened", async () => {
    const { redraw } = draw(placesCard("open", 1));
    await screen.findByText("Little Saffron");
    const detail = detailOf("Ember & Rye");
    expect(detail).not.toHaveAttribute("aria-hidden");
    expect(detail.style.height).toBe("auto");

    // The record says answered: the detail folds, through whole-pixel heights, and is closed at rest.
    const heights: string[] = [];
    const watch = new MutationObserver(() => heights.push(detail.style.height));
    watch.observe(detail, { attributes: true, attributeFilter: ["style"] });
    redraw(placesCard("answered", 1), "choose");
    expect(detail).toHaveAttribute("aria-hidden", "true");
    await waitFor(() => expect(detail).toHaveAttribute("data-collapsed", "true"), { timeout: 2000 });
    watch.disconnect();
    expect(detail.style.height).toBe("0px");
    // Moved, not dropped: frames between open and shut, each a whole pixel, falling to nothing.
    const frames = heights.map((h) => parseFloat(h));
    expect(frames.length).toBeGreaterThan(3);
    expect(frames.every((h) => Number.isInteger(h) && h >= 0 && h <= DETAIL_PX)).toBe(true);
    expect(frames.some((h) => h > 0 && h < DETAIL_PX)).toBe(true);
    expect(frames.at(-1)).toBe(0);

    // The answered tag's cross reopens it (a new revision, open): the picked row's detail is back under its words.
    redraw(placesCard("open", 2));
    expect(detail).not.toHaveAttribute("aria-hidden");
    await waitFor(() => expect(detail.style.height).toBe("auto"), { timeout: 2000 });
    expect(detail).not.toHaveAttribute("data-collapsed");
    // Only the picked row's.
    expect(detailOf("Little Saffron")).toHaveAttribute("aria-hidden", "true");
  });

  it("an answered card drawn on a reload shows its picked row folded at rest", async () => {
    draw(placesCard("answered", 1), "choose");
    await screen.findByText("Little Saffron");
    const detail = detailOf("Ember & Rye");
    expect(detail).toHaveAttribute("aria-hidden", "true");
    expect(detail).toHaveAttribute("data-collapsed", "true");
    expect(detail.style.height).toBe("0px");
  });

  it("keeps everything above the card where it is while the detail folds: the card is last and the thread at its bottom", async () => {
    const { redraw } = draw(placesCard("open", 1));
    await screen.findByText("Little Saffron");
    const detail = detailOf("Ember & Rye");
    const scroller = screen.getByTestId("scroller");
    const thread = fakeThread(scroller, detail);
    const skipFollow = vi.fn();
    const off = registerScrollerHold(scroller, { skipFollow, extendBottom: thread.extend });
    const before = thread.top();

    // Every height the fold writes is read back with the thread's place: the detail's top never moves.
    const tops: number[] = [];
    const watch = new MutationObserver(() => tops.push(thread.top()));
    watch.observe(detail, { attributes: true, attributeFilter: ["style"] });
    redraw(placesCard("answered", 1), "choose");
    await waitFor(() => expect(detail).toHaveAttribute("data-collapsed", "true"), { timeout: 2000 });
    watch.disconnect();
    expect(tops.length).toBeGreaterThan(3);
    expect(tops.every((top) => top === before)).toBe(true);
    // The range shrank by the whole detail at the bottom: the thread made it up under its last message.
    expect(thread.spacer()).toBe(DETAIL_PX);
    // And its own follow-to-bottom left each of those frames alone.
    expect(skipFollow.mock.calls.length).toBeGreaterThanOrEqual(tops.length);
    off();
  });

  it("a card in the middle of the thread: the fold moves nothing above it and adds no room", async () => {
    const { redraw } = draw(placesCard("open", 1));
    await screen.findByText("Little Saffron");
    const detail = detailOf("Ember & Rye");
    const scroller = screen.getByTestId("scroller");
    const thread = fakeThread(scroller, detail);
    act(() => {
      scroller.scrollTop = 900;
    });
    const skipFollow = vi.fn();
    const off = registerScrollerHold(scroller, { skipFollow, extendBottom: thread.extend });
    const before = thread.top();
    redraw(placesCard("answered", 1), "choose");
    await waitFor(() => expect(detail).toHaveAttribute("data-collapsed", "true"), { timeout: 2000 });
    expect(thread.top()).toBe(before);
    expect(thread.spacer()).toBe(0);
    off();
  });
});
