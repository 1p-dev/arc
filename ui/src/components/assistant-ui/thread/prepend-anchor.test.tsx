/** @vitest-environment jsdom */
/**
 * Older history comes in above the reader without moving anything on screen (prepend-anchor.tsx). On three of the
 * five chats of the operator's report (2026-10-13) every row on screen moved by 0.25 to 0.38 px when the older page
 * landed: scrollTop takes whole pixels and the page was a fractional height. Chrome paints each edge on its nearest
 * pixel, so rows at different fractions of a pixel moved by a pixel or not at all, and a bubble read as a pixel taller
 * or shorter. jsdom lays nothing out, so these tests lay the rows out themselves: each row's top is the sum of the
 * heights above it (the top room's included) less the viewport's scrollTop, and scrollTop takes whole pixels and
 * stays in its range, as Chrome's does. Heights are on Chrome's layout grid of 1/64 px (111.375 where mai measured
 * 111.38).
 */
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capturePrependAnchor,
  endKeyOf,
  holdPrependAgain,
  isTopInsertion,
  isReplyWrittenDown,
  listEndKeyOf,
  pickAnchorRow,
  PrependAnchorHold,
  restorePrependAnchor,
  rowSpanOf,
  settlePrependHold,
  wholeMoveRoom,
  type PrependMessage,
} from "./prepend-anchor";
import { captureThreadReaderAnchor, getThreadReaderAnchorAdjustment } from "./thread-navigation";

/** jsdom 20 has no DOMRect constructor: the rect as `getBoundingClientRect` returns it. */
const rect = (top: number, height: number): DOMRect =>
  ({ x: 0, y: top, left: 0, top, width: 720, height, right: 720, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

const VIEW_TOP = 40;
const VIEW_HEIGHT = 766;

/** A laid-out element's height: a row's from its data attribute, the top room's and the bottom spacer's from their style. */
const heightOf = (element: HTMLElement) =>
  element.dataset.rowHeight !== undefined ? Number(element.dataset.rowHeight) : Number.parseFloat(element.style.height) || 0;
const LAID_OUT = "[data-row-height], [data-thread-top-room], [data-thread-spacer]";

/**
 * A viewport at y 40, 766 px tall, laying out its rows, top room and bottom spacer one under the other. scrollHeight
 * is the content rounded to a whole pixel; scrollTop rounds to a whole pixel and clamps to the range.
 */
function layOut(viewport: HTMLElement) {
  let scrollTop = 0;
  const laidOut = () => [...viewport.querySelectorAll<HTMLElement>(LAID_OUT)];
  const contentHeight = () => laidOut().reduce((sum, element) => sum + heightOf(element), 0);
  const max = () => Math.max(0, Math.round(contentHeight()) - VIEW_HEIGHT);
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => Math.max(VIEW_HEIGHT, Math.round(contentHeight())) });
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: VIEW_HEIGHT });
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.min(max(), Math.max(0, Math.round(value)));
    },
  });
  vi.spyOn(viewport, "getBoundingClientRect").mockImplementation(() => rect(VIEW_TOP, VIEW_HEIGHT));
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (!this.matches(LAID_OUT) || !viewport.contains(this)) return original.call(this);
    let top = VIEW_TOP - scrollTop;
    for (const element of laidOut()) {
      if (element === this) return rect(top, heightOf(element));
      top += heightOf(element);
    }
    return rect(0, 0);
  });
  return { max };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

/** A viewport holding a top room and rows of the given heights, keyed `r0`, `r1`, ... unless ids are given. */
function viewportWith(heights: readonly number[], ids: readonly string[] = heights.map((_, i) => `r${i}`)) {
  const viewport = document.createElement("div");
  const topRoom = document.createElement("div");
  topRoom.dataset.threadTopRoom = "";
  viewport.appendChild(topRoom);
  heights.forEach((height, i) => {
    const row = document.createElement("div");
    row.dataset.messageId = ids[i];
    row.dataset.rowHeight = String(height);
    viewport.appendChild(row);
  });
  document.body.appendChild(viewport);
  return { viewport, topRoom };
}

/** The thread's bottom spacer, after its rows, and the room-making the thread hands the hold. */
function bottomSpacer(viewport: HTMLElement) {
  const spacer = document.createElement("div");
  spacer.dataset.threadSpacer = "";
  viewport.appendChild(spacer);
  const makeRoom = vi.fn((px: number) => {
    spacer.style.height = `${heightOf(spacer) + px}px`;
  });
  return { spacer, makeRoom };
}

const row = (viewport: HTMLElement, id: string) => viewport.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const tops = (viewport: HTMLElement, prefix = "r") =>
  [...viewport.querySelectorAll<HTMLElement>(`[data-message-id^='${prefix}']`)].map((element) => element.getBoundingClientRect().top);

/** Puts rows of the given heights in front of `before` (the first row), under the top room, as a page of older history does. */
function prepend(viewport: HTMLElement, heights: readonly number[], prefix = "old", before = viewport.querySelector("[data-message-id]")) {
  heights.forEach((height, i) => {
    const older = document.createElement("div");
    older.dataset.messageId = `${prefix}${i}`;
    older.dataset.rowHeight = String(height);
    viewport.insertBefore(older, before);
  });
}

/** A row that came back under another id: the old element goes, a new one takes its place. */
function rekey(viewport: HTMLElement, from: string, to: string, height = heightOf(row(viewport, from))) {
  const old = row(viewport, from);
  const replacement = document.createElement("div");
  replacement.dataset.messageId = to;
  replacement.dataset.rowHeight = String(height);
  old.replaceWith(replacement);
  return replacement;
}

const message = (id: string, seqs: readonly number[] = []): PrependMessage => ({ id, metadata: { custom: { transcriptSeqs: [...seqs] } } });

/** The browser's clamp: writing the current scrollTop back lets the double clamp it to the shrunken range. */
function clampToRange(viewport: HTMLElement): void {
  const top = viewport.scrollTop;
  viewport.scrollTop = top;
}

describe("which change is older rows coming in at the top", () => {
  const span = (firstId: string | null, endKey: string | null, count: number) => ({ firstId, endKey, count });

  it("is a new first row over the same end, with no row lost", () => {
    // A page of older history (342aa2c2 on mai: 5 rows became 39), or the window over the loaded rows widening.
    expect(isTopInsertion(span("msg-seq-101", "seq:105", 5), span("msg-client-1d1b", "seq:105", 39))).toBe(true);
    // Older records merged into the first card give it an older first id; the count can stay.
    expect(isTopInsertion(span("msg-seq-40", "seq:90", 12), span("msg-seq-31", "seq:90", 12))).toBe(true);
  });

  it("is the reply the opening page ended on taking in its own earlier entries, under an older id (8885b3a2)", () => {
    // The review of 2026-10-13: the one row, msg-seq-121, came back as msg-seq-43 under its prompt. Its last id
    // changed, so the first version of this hold took it for a change at the end and never ran.
    const before = [message("msg-seq-121", [121, 122, 125])];
    const after = [message("msg-seq-42", [42]), message("msg-seq-43", [43, 44, 80, 121, 122, 125])];
    expect(rowSpanOf(before)).toEqual({ firstId: "msg-seq-121", endKey: "seq:125", count: 1 });
    expect(isTopInsertion(rowSpanOf(before), rowSpanOf(after))).toBe(true);
  });

  it("leaves every other change to the follow", () => {
    // The first render of the chat.
    expect(isTopInsertion(span(null, null, 0), span("a", "seq:9", 5))).toBe(false);
    // A new message at the end.
    expect(isTopInsertion(span("a", "seq:8", 5), span("a", "seq:9", 6))).toBe(false);
    // The window sliding as the chat grows: the first row goes and a new one ends the list.
    expect(isTopInsertion(span("a", "seq:8", 50), span("b", "seq:9", 50))).toBe(false);
    // Rows lost at the top with the end unchanged (a rewrite) is not a prepend.
    expect(isTopInsertion(span("a", "seq:9", 50), span("c", "seq:9", 48))).toBe(false);
    // Nothing changed.
    expect(isTopInsertion(span("a", "seq:9", 5), span("a", "seq:9", 5))).toBe(false);
    // A reply's next entry merged into its row: the end moved.
    const streaming = [message("msg-seq-3", [3]), message("msg-seq-4", [4, 5])];
    const grown = [message("msg-seq-3", [3]), message("msg-seq-4", [4, 5, 6])];
    expect(isTopInsertion(rowSpanOf(streaming), rowSpanOf(grown))).toBe(false);
  });

  it("ends on the last message's newest entry, or its id when it has none", () => {
    expect(endKeyOf(message("msg-seq-43", [43, 125, 121]))).toBe("seq:125");
    expect(endKeyOf(message("msg-client-9f", []))).toBe("id:msg-client-9f");
    expect(endKeyOf({ id: "msg-7" })).toBe("id:msg-7");
    expect(endKeyOf(undefined)).toBeNull();
  });

  it("ends a live list on the last message whose id holds, and counts the live rows after it", () => {
    const prompt = message("msg-client-9f", [60]);
    expect(listEndKeyOf([message("msg-seq-50", [50, 55]), prompt])).toBe("seq:60");
    // assistant-ui's Thinking placeholder, and the streaming overlay keyed by its place in the raw list.
    expect(listEndKeyOf([prompt, message("__optimistic__k2x9")])).toBe("seq:60+live");
    expect(listEndKeyOf([prompt, message("msg-57")])).toBe("seq:60+live");
    expect(listEndKeyOf([message("msg-client-1a"), { id: "__optimistic__q" }])).toBe("id:msg-client-1a+live");
    expect(listEndKeyOf([{ id: "__optimistic__q" }])).toBe("start+live");
    expect(listEndKeyOf([])).toBeNull();
  });

  it("is older rows coming in above a live run: the placeholder and the overlay change their ids, the end holds", () => {
    // The overlay is msg-<index> in the raw list: 20 older rows move it from msg-3 to msg-23.
    const streaming = [message("msg-seq-50", [50, 55]), message("msg-client-9f", [60]), message("msg-3")];
    const older = [message("msg-seq-31", [31]), ...streaming.slice(0, 2), message("msg-23")];
    expect(isTopInsertion(rowSpanOf(streaming), rowSpanOf(older))).toBe(true);
    // The placeholder takes a fresh id with every store update, the page's included.
    const thinking = [message("msg-seq-50", [50, 55]), message("msg-client-9f", [60]), message("__optimistic__a")];
    const thinkingOlder = [message("msg-seq-31", [31]), ...thinking.slice(0, 2), message("__optimistic__b")];
    expect(isTopInsertion(rowSpanOf(thinking), rowSpanOf(thinkingOlder))).toBe(true);
    // Still not a top insertion: the placeholder churning alone, the reply's first durable row, a second live row.
    const churned = [...thinking.slice(0, 2), message("__optimistic__c")];
    expect(isTopInsertion(rowSpanOf(thinking), rowSpanOf(churned))).toBe(false);
    const landed = [message("msg-seq-31", [31]), ...thinking.slice(0, 2), message("msg-seq-61", [61])];
    expect(isTopInsertion(rowSpanOf(thinking), rowSpanOf(landed))).toBe(false);
    const queued = [message("msg-seq-31", [31]), ...streaming.slice(0, 2), message("msg-23"), message("msg-24")];
    expect(isTopInsertion(rowSpanOf(streaming), rowSpanOf(queued))).toBe(false);
  });
});

describe("the top room makes the move whole", () => {
  const whole = (room: number, moved: number) => moved + (wholeMoveRoom(room, moved) - room);

  it("takes up the fraction of a page, so the rows move by a whole number of pixels", () => {
    // 342aa2c2: the page moved the rows by 6,236.375 px.
    expect(wholeMoveRoom(0, 6_236.375)).toBe(0.625);
    expect(whole(0, 6_236.375)).toBe(6_237);
    // A second page with the room already holding a fraction: it stays under a pixel.
    expect(wholeMoveRoom(0.625, 100.5)).toBe(0.125);
    expect(whole(0.625, 100.5)).toBe(100);
    // Rows above that shrank.
    expect(whole(0.125, -10.25)).toBe(-10);
  });

  it("leaves a whole move and its room alone, and never reaches a pixel", () => {
    expect(wholeMoveRoom(0.25, 640)).toBe(0.25);
    for (const [room, moved] of [[0, 0.015625], [0.984375, 0.015625], [0.5, 7.5], [0.75, 1_859.640625]] as const) {
      const next = wholeMoveRoom(room, moved);
      expect(next).toBeGreaterThanOrEqual(0);
      expect(next).toBeLessThan(1);
      expect(Number.isInteger(whole(room, moved))).toBe(true);
    }
  });
});

describe("capturing the first message on screen", () => {
  it("takes the top-level rows that intersect the viewport, first on screen first, with their exact tops", () => {
    const { viewport } = viewportWith([300, 183, 111.375, 394, 900]);
    layOut(viewport);
    viewport.scrollTop = 302;
    const rows = capturePrependAnchor(viewport, (id) => (id === "r1" ? 77 : null));
    expect(rows.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(rows[0].top).toBe(VIEW_TOP + 300 - 302);
    expect(rows[1].top).toBe(VIEW_TOP + 483 - 302);
    expect(rows[0].newestSeq).toBe(77);
    expect(rows[1].newestSeq).toBeNull();
  });

  it("skips a row nested inside another row: it moves with its parent", () => {
    const { viewport } = viewportWith([400, 400]);
    const nested = document.createElement("div");
    nested.dataset.messageId = "inner";
    row(viewport, "r0").appendChild(nested);
    layOut(viewport);
    expect(capturePrependAnchor(viewport).map((r) => r.id)).toEqual(["r0", "r1"]);
  });
});

describe("holding the first message on screen as older rows come in", () => {
  it("puts every row on screen back on the very position it had, whatever fraction of a pixel each sits at", () => {
    // Rows at different fractions of a pixel: a shift of a third of a pixel paints some a pixel off and not others.
    const { viewport, topRoom } = viewportWith([100.375, 183, 111.375, 394.25, 2_000]);
    layOut(viewport);
    viewport.scrollTop = 100;
    const before = tops(viewport);
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [2_000, 4_000.34375, 236]);
    const held = restorePrependAnchor(viewport, anchor, topRoom);
    expect(tops(viewport)).toEqual(before);
    expect(held?.scrollTop).toBe(viewport.scrollTop);
    expect(Number.parseFloat(topRoom.style.height)).toBeGreaterThan(0);
    expect(Number.parseFloat(topRoom.style.height)).toBeLessThan(1);
  });

  it("measures the move on the message, not from the change in scrollHeight", () => {
    const { viewport, topRoom } = viewportWith([500, 500.5, 500]);
    layOut(viewport);
    viewport.scrollTop = 600;
    const before = tops(viewport);
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [250.5, 0, 120.25]);
    restorePrependAnchor(viewport, anchor, topRoom);
    expect(tops(viewport)).toEqual(before);
  });

  it("keeps a chat at its end at its end: the range grows by exactly the scroll", () => {
    // 342aa2c2 on mai: the chat sat at its end, a half-pixel correction past the end of the range was clamped away.
    const { viewport, topRoom } = viewportWith([600.296875, 183, 583.40625]);
    const { max } = layOut(viewport);
    viewport.scrollTop = max();
    const before = tops(viewport);
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [6_236.375]);
    const held = restorePrependAnchor(viewport, anchor, topRoom);
    expect(tops(viewport)).toEqual(before);
    expect(held?.scrollTop).toBe(max());
    // A second page lands on the room the first one left.
    const again = capturePrependAnchor(viewport);
    prepend(viewport, [1_859.640625], "older");
    restorePrependAnchor(viewport, again, topRoom);
    expect(tops(viewport)).toEqual(before);
    expect(viewport.scrollTop).toBe(max());
  });

  it("without a top room, brings the message back to within half a pixel", () => {
    const { viewport } = viewportWith([100.375, 183, 111.375, 394, 2_000]);
    layOut(viewport);
    viewport.scrollTop = 100;
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [6_236.34375]);
    restorePrependAnchor(viewport, anchor, null);
    expect(Math.abs(anchor[0].element.getBoundingClientRect().top - anchor[0].top)).toBeLessThan(0.5);
  });

  it("holds the next message on screen when the first one changed height in the commit (older records merged into it)", () => {
    const { viewport, topRoom } = viewportWith([400, 300, 300]);
    layOut(viewport);
    viewport.scrollTop = 200;
    const anchor = capturePrependAnchor(viewport);
    expect(anchor.map((r) => r.id)).toEqual(["r0", "r1", "r2"]);
    const secondBefore = anchor[1].top;
    // The first card took in older records at its top (400 to 650.5) and a page came in above it.
    row(viewport, "r0").dataset.rowHeight = "650.5";
    prepend(viewport, [800]);
    expect(pickAnchorRow(viewport, anchor)).toMatchObject({ element: row(viewport, "r1"), edge: "top" });
    restorePrependAnchor(viewport, anchor, topRoom);
    expect(row(viewport, "r1").getBoundingClientRect().top).toBe(secondBefore);
  });

  it("holds a row that changed height by its foot when it is the only one on screen: it grew at its top", () => {
    const { viewport, topRoom } = viewportWith([900]);
    const { max } = layOut(viewport);
    viewport.scrollTop = max();
    const footBefore = row(viewport, "r0").getBoundingClientRect().bottom;
    const anchor = capturePrependAnchor(viewport);
    row(viewport, "r0").dataset.rowHeight = "1150.5";
    prepend(viewport, [300]);
    expect(pickAnchorRow(viewport, anchor)?.edge).toBe("bottom");
    restorePrependAnchor(viewport, anchor, topRoom);
    expect(row(viewport, "r0").getBoundingClientRect().bottom).toBe(footBefore);
    expect(viewport.scrollTop).toBe(max());
  });

  it("finds a row that came back under an older id by its newest entry, and holds it (8885b3a2 at 390)", () => {
    // The card's row, msg-seq-121, came back as msg-seq-43 under its prompt as the first older page landed. The hold
    // never ran, the integer pin to the bottom put the row back, and its top went from -739 to -738.5.
    const { viewport, topRoom } = viewportWith([1_398.5], ["msg-seq-121"]);
    const { max } = layOut(viewport);
    viewport.scrollTop = max();
    const topBefore = row(viewport, "msg-seq-121").getBoundingClientRect().top;
    const anchor = capturePrependAnchor(viewport, () => 125);
    const replacement = rekey(viewport, "msg-seq-121", "msg-seq-43");
    prepend(viewport, [227.25], "msg-seq-42-", replacement);
    // Without the newest entry the row is gone and nothing is held.
    expect(pickAnchorRow(viewport, anchor)).toBeNull();
    const rowIdOfSeq = (seq: number) => (seq === 125 ? "msg-seq-43" : null);
    const held = restorePrependAnchor(viewport, anchor, topRoom, { rowIdOfSeq });
    expect(held?.anchor.element).toBe(replacement);
    expect(replacement.getBoundingClientRect().top).toBe(topBefore);
    expect(viewport.scrollTop).toBe(max());
  });

  it("does not hold the reply's old element once the thread has handed it to another row", () => {
    // 8885b3a2 at 390, live: the thread hands a vanished row's key to a new row of the same role in its slot
    // (row-keys.ts), so the reply's element came back as the 34 px row above it, msg-seq-24, and the reply itself
    // remounted as msg-seq-43. Measured on the element, the hold scrolled 1,174 px the wrong way.
    const { viewport, topRoom } = viewportWith([1_208.5625], ["msg-seq-121"]);
    const { max } = layOut(viewport);
    viewport.scrollTop = max();
    const element = row(viewport, "msg-seq-121");
    const topBefore = element.getBoundingClientRect().top;
    const anchor = capturePrependAnchor(viewport, () => 140);
    element.dataset.messageId = "msg-seq-24";
    element.dataset.rowHeight = "34";
    const reply = document.createElement("div");
    reply.dataset.messageId = "msg-seq-43";
    reply.dataset.rowHeight = "1208.5625";
    element.after(reply);
    const held = restorePrependAnchor(viewport, anchor, topRoom, { rowIdOfSeq: (seq) => (seq === 140 ? "msg-seq-43" : null) });
    expect(held?.anchor.element).toBe(reply);
    expect(reply.getBoundingClientRect().top).toBe(topBefore);
    // Without the newest entry the old id is gone, and the element now under another id is not taken for it.
    expect(pickAnchorRow(viewport, anchor)).toBeNull();
  });

  it("makes room under the last message for a thread that did not fill the view (8885b3a2 at 1440)", () => {
    // The one row on screen moved down 163.5 px as its prompt came in above it: the thread was 766 px in a 766 px
    // view, the range after the insert was 25 px and the hold needed 189.
    const { viewport, topRoom } = viewportWith([602.5], ["msg-seq-121"]);
    const { spacer, makeRoom } = bottomSpacer(viewport);
    layOut(viewport);
    const topBefore = row(viewport, "msg-seq-121").getBoundingClientRect().top;
    const anchor = capturePrependAnchor(viewport, () => 125);
    const replacement = rekey(viewport, "msg-seq-121", "msg-seq-43");
    prepend(viewport, [188.5], "msg-seq-42-", replacement);
    restorePrependAnchor(viewport, anchor, topRoom, { rowIdOfSeq: () => "msg-seq-43", makeRoom });
    expect(replacement.getBoundingClientRect().top).toBe(topBefore);
    expect(makeRoom).toHaveBeenCalledTimes(1);
    // The room fills what was empty under the row before: nothing new shows, and the chat is at its end.
    expect(heightOf(spacer)).toBe(163);
    expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
  });

  it("without room to make, is clamped by the range, as the pin to the bottom would be", () => {
    const { viewport, topRoom } = viewportWith([200, 200]);
    const { max } = layOut(viewport);
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [900]);
    expect(restorePrependAnchor(viewport, anchor, topRoom)?.scrollTop).toBe(max());
  });

  it("falls back to a row still in the document when the first was replaced", () => {
    const { viewport } = viewportWith([400, 300]);
    layOut(viewport);
    viewport.scrollTop = 100;
    const anchor = capturePrependAnchor(viewport);
    row(viewport, "r0").remove();
    prepend(viewport, [700, 37.5]);
    expect(pickAnchorRow(viewport, anchor)?.element).toBe(row(viewport, "r1"));
  });

  it("reports no scroll when nothing moved, so the thread marks no scroll as its own", () => {
    const { viewport, topRoom } = viewportWith([400, 400, 400]);
    layOut(viewport);
    viewport.scrollTop = 100;
    const anchor = capturePrependAnchor(viewport);
    expect(restorePrependAnchor(viewport, anchor, topRoom)?.scrollTop).toBeNull();
  });
});

describe("holding again in the frame's resize callback", () => {
  /** A held prepend of two older pages over five rows, the view 222 px down. */
  function heldPrepend() {
    const { viewport, topRoom } = viewportWith([183, 111.375, 394, 600, 2_000]);
    layOut(viewport);
    viewport.scrollTop = 222;
    const before = tops(viewport);
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [3_000.203125, 3_236.140625], "old");
    const held = restorePrependAnchor(viewport, anchor, topRoom)!;
    expect(tops(viewport)).toEqual(before);
    return { viewport, topRoom, before, held };
  }

  it("puts back what changed shape since the hold, and only that: a scroll made in between stands", () => {
    // The review of 2026-10-13 on a2a-42a207ea, with real wheel input: the hold in the resize callback measured
    // against where the rows were before the commit, so it took back the reader's 40 px scroll of that frame.
    const { viewport, topRoom, before, held } = heldPrepend();
    viewport.scrollTop += 40;
    row(viewport, "old1").dataset.rowHeight = "1376.5";
    const top = holdPrependAgain(viewport, held.anchor, topRoom);
    expect(top).toBe(viewport.scrollTop);
    expect(tops(viewport)).toEqual(before.map((t) => t - 40));
    // Nothing changed since: holding again moves nothing.
    expect(holdPrependAgain(viewport, held.anchor, topRoom)).toBeNull();
  });

  it("takes the browser's clamp for no scroll: rows that shrink under the held scrollTop leave nothing off its place", () => {
    // The review of 2026-10-13 on a2a-42a207ea at 1440: the reader 440 px from the end, the page's long messages
    // folded 1,859 px after the commit, and the browser clamped the held scrollTop to the end of the shorter range,
    // 1,419 px up. Taken as a scroll that stands, the clamp left the rows 1,419 px off their place.
    const { viewport, topRoom } = viewportWith([183, 111.375, 394, 600, 2_000]);
    const { max } = layOut(viewport);
    viewport.scrollTop = max() - 300;
    const before = tops(viewport);
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [3_000.203125, 3_236.140625], "old");
    const held = restorePrependAnchor(viewport, anchor, topRoom)!;
    expect(tops(viewport)).toEqual(before);

    row(viewport, "old1").dataset.rowHeight = "1376.5";
    clampToRange(viewport); // the browser's clamp
    expect(viewport.scrollTop).toBe(max());
    holdPrependAgain(viewport, held.anchor, topRoom);
    expect(tops(viewport)).toEqual(before);
  });

  it("keeps a scroll the reader made up from the end the browser clamped to", () => {
    const { viewport, topRoom } = viewportWith([183, 111.375, 394, 600, 2_000]);
    const { max } = layOut(viewport);
    viewport.scrollTop = max() - 300;
    const before = tops(viewport);
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [3_000.203125, 3_236.140625], "old");
    const held = restorePrependAnchor(viewport, anchor, topRoom)!;

    row(viewport, "old1").dataset.rowHeight = "1376.5";
    clampToRange(viewport); // the browser's clamp
    viewport.scrollTop -= 40; // then the reader, 40 px up
    holdPrependAgain(viewport, held.anchor, topRoom);
    expect(tops(viewport)).toEqual(before.map((t) => t + 40));
  });

  it("takes the reader's anchor afresh after the hold, so the next resize does not jump the view", () => {
    // The same frame: the reader's scroll event captured the anchor against the layout before the hold, and the
    // hold's own scroll event is not captured. A 50 px block appended below three seconds later went through the
    // reader-anchor follow and jumped the view by 4,282 px.
    const { viewport, topRoom, held } = heldPrepend();
    viewport.scrollTop += 40;
    row(viewport, "old1").dataset.rowHeight = "1376.5";
    const capturedByScroll = captureThreadReaderAnchor(viewport)!;
    let readerAnchor = capturedByScroll;
    settlePrependHold(viewport, () => holdPrependAgain(viewport, held.anchor, topRoom), false, () => {
      readerAnchor = captureThreadReaderAnchor(viewport)!;
    });
    expect(readerAnchor).not.toBe(capturedByScroll);
    expect(getThreadReaderAnchorAdjustment(viewport, readerAnchor)).toBe(0);
    // What the anchor taken by the scroll would have done to the next resize.
    expect(Math.abs(getThreadReaderAnchorAdjustment(viewport, capturedByScroll)!)).toBeGreaterThan(1_000);
  });

  it("while following the end, pins to it only when content grew below as well", () => {
    const { viewport, topRoom } = viewportWith([600.296875, 183, 583.40625]);
    const { max } = layOut(viewport);
    viewport.scrollTop = max();
    const anchor = capturePrependAnchor(viewport);
    prepend(viewport, [6_236.375]);
    const held = restorePrependAnchor(viewport, anchor, topRoom)!;
    const recapture = vi.fn();
    settlePrependHold(viewport, () => holdPrependAgain(viewport, held.anchor, topRoom), true, recapture);
    expect(viewport.scrollTop).toBe(max());
    expect(recapture).not.toHaveBeenCalled();
    const last = viewport.querySelectorAll<HTMLElement>("[data-message-id]");
    last[last.length - 1].dataset.rowHeight = "700";
    settlePrependHold(viewport, () => holdPrependAgain(viewport, held.anchor, topRoom), true, recapture);
    expect(viewport.scrollTop).toBe(max());
  });
});

describe("the hold in the commit", () => {
  /**
   * A thread of rows in a viewport, with the hold after them as the Thread renders it. The viewport takes its ref
   * through a new callback on every render, as assistant-ui's Viewport does: React detaches it in the commit and
   * attaches it again only after the layout callbacks inside it, so the hold finds the ref empty after the commit.
   * Rows are keyed by their message id, as the thread keys them, so a row that changes id remounts.
   */
  function Thread({
    messages,
    heights,
    onHeld,
    active = true,
    viewportRef,
    topRoomRef,
  }: {
    messages: PrependMessage[];
    heights: Record<string, number>;
    onHeld: (top: number | null, again: () => number | null) => void;
    active?: boolean;
    viewportRef: { current: HTMLDivElement | null };
    topRoomRef: { current: HTMLDivElement | null };
  }) {
    return (
      <div
        ref={(element) => {
          viewportRef.current = element;
        }}
      >
        <div ref={topRoomRef} data-thread-top-room="" />
        {messages.map(({ id }) => (
          <div key={id} data-message-id={id} data-row-height={heights[id]} />
        ))}
        <PrependAnchorHold messages={messages} viewportRef={viewportRef} topRoomRef={topRoomRef} active={() => active} onHeld={onHeld} />
      </div>
    );
  }
  const heights: Record<string, number> = { a: 183, b: 111.375, c: 394, d: 600, o1: 3_000.203125, o2: 3_236.140625 };
  const list = (...ids: string[]) => ids.map((id, i) => message(id, [i + 1]));
  const thread = [message("a", [10]), message("b", [11]), message("c", [12]), message("d", [13])];
  const older = [message("o1", [1]), message("o2", [2])];
  const refs = () => ({ viewportRef: { current: null as HTMLDivElement | null }, topRoomRef: { current: null as HTMLDivElement | null } });

  it("reads the anchor before React writes the older rows and puts every row back before the browser paints", () => {
    const { viewportRef, topRoomRef } = refs();
    const onHeld = vi.fn();
    const view = render(<Thread messages={thread} heights={heights} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    const viewport = viewportRef.current!;
    layOut(viewport);
    viewport.scrollTop = 222;
    const before = ["a", "b", "c", "d"].map((id) => row(viewport, id).getBoundingClientRect().top);
    view.rerender(<Thread messages={[...older, ...thread]} heights={heights} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    // Synchronously after the commit: no frame passed, and every row is where it was.
    expect(["a", "b", "c", "d"].map((id) => row(viewport, id).getBoundingClientRect().top)).toEqual(before);
    expect(onHeld).toHaveBeenCalledTimes(1);
    expect(onHeld).toHaveBeenCalledWith(viewport.scrollTop, expect.any(Function));
  });

  it("holds again after the older rows change shape before the paint", () => {
    // a2a-42a207ea on mai: after the commit the page's rows changed shape again before the frame painted (the
    // content shrank by 1,859 px), and the pin to the bottom took the view back only to a quarter of a pixel.
    const { viewportRef, topRoomRef } = refs();
    const onHeld = vi.fn();
    const view = render(<Thread messages={thread} heights={heights} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    const viewport = viewportRef.current!;
    layOut(viewport);
    viewport.scrollTop = 222;
    const before = ["a", "b", "c", "d"].map((id) => row(viewport, id).getBoundingClientRect().top);
    view.rerender(<Thread messages={[...older, ...thread]} heights={heights} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    row(viewport, "o2").dataset.rowHeight = "1376.5";
    const again = onHeld.mock.calls[0][1] as () => number | null;
    expect(again()).toBe(viewport.scrollTop);
    expect(["a", "b", "c", "d"].map((id) => row(viewport, id).getBoundingClientRect().top)).toEqual(before);
    expect(again()).toBeNull();
  });

  it("holds a reply that came back under an older id as its own earlier entries came in, though its row remounted", () => {
    const { viewportRef, topRoomRef } = refs();
    const onHeld = vi.fn();
    const tall = { ...heights, "msg-seq-121": 1_398.5, "msg-seq-43": 1_398.5, "msg-seq-42": 227.25 };
    const opening = [message("msg-seq-121", [121, 125])];
    const view = render(<Thread messages={opening} heights={tall} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    const viewport = viewportRef.current!;
    const { max } = layOut(viewport);
    viewport.scrollTop = max();
    const topBefore = row(viewport, "msg-seq-121").getBoundingClientRect().top;
    const landed = [message("msg-seq-42", [42]), message("msg-seq-43", [43, 80, 121, 125])];
    view.rerender(<Thread messages={landed} heights={tall} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    expect(onHeld).toHaveBeenCalledTimes(1);
    expect(row(viewport, "msg-seq-43").getBoundingClientRect().top).toBe(topBefore);
  });

  it("leaves a new message at the end, and a thread still settling out of sight, to the follow and the reveal", () => {
    const { viewportRef, topRoomRef } = refs();
    const onHeld = vi.fn();
    const view = render(<Thread messages={list("a", "b", "c")} heights={heights} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    layOut(viewportRef.current!);
    viewportRef.current!.scrollTop = 100;
    view.rerender(<Thread messages={list("a", "b", "c", "d")} heights={heights} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} />);
    expect(onHeld).not.toHaveBeenCalled();
    const settled = list("a", "b", "c", "d");
    view.rerender(<Thread messages={[message("o1", [0]), ...settled]} heights={heights} onHeld={onHeld} viewportRef={viewportRef} topRoomRef={topRoomRef} active={false} />);
    expect(onHeld).not.toHaveBeenCalled();
  });
});

describe("isReplyWrittenDown", () => {
  const running = { end: "seq:60+live", count: 4 };

  it("tells the running reply becoming a transcript row from a next message", () => {
    expect(isReplyWrittenDown(running, { end: "seq:61", count: 4, role: "assistant" })).toBe(true);
    // A next message, with the reply written down in the same commit or not.
    expect(isReplyWrittenDown(running, { end: "seq:62", count: 5, role: "user" })).toBe(false);
    expect(isReplyWrittenDown({ end: "seq:60", count: 4 }, { end: "seq:61", count: 5, role: "assistant" })).toBe(false);
    // The run goes on.
    expect(isReplyWrittenDown(running, { end: "seq:61+live", count: 4, role: "assistant" })).toBe(false);
  });
});
