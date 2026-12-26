/**
 * Older history comes in above the reader without moving anything on screen (the operator, 2026-10-13: bubbles that
 * grew or shrank by a pixel as a chat loaded, and on a chat of large cards "all over the place").
 *
 * The load-older sentinel (Thread.tsx) prepends a page of older rows, and the content `ResizeObserver` used to put the
 * view back: the pin to the bottom while the chat lands, the reader's anchor once they have scrolled. Two faults were
 * left:
 *
 * - The correction ran in the next frame's resize callbacks, after the commit, so anything that read the layout in
 *   between (a frame callback, an observer) saw every row displaced by the page's height (measured on mai: a bubble
 *   at 231.4 read 505.1, then 544.3, then 231.7).
 * - scrollTop holds whole pixels: Chrome rounds every write to the nearest one, at any device pixel ratio. A page of
 *   rows is a fractional height, so the view came back to within half a pixel (0.25 to 0.38 px on three of the five
 *   chats of the report). Chrome paints each edge of a box, and each line of text, on its nearest whole pixel, and the
 *   rows on screen sit at different fractions of a pixel: one sub-pixel shift moves some edges by a pixel and leaves
 *   others, so a bubble's painted top moved while its bottom stayed, and it read as a pixel taller or shorter. Scrolling
 *   one pixel more to put the first message back on its pixel row cannot cure that: it fixes one edge and moves others.
 *
 * So the thread holds the anchor in the commit itself, and whole. Before React writes the older rows into the
 * document it reads the first messages on screen and their exact tops (`capturePrependAnchor`, from
 * `getSnapshotBeforeUpdate`). After the write, before the browser paints (`componentDidUpdate`, a layout-phase
 * callback), it measures how far the anchor moved, on the message itself rather than from the change in scrollHeight.
 * The thread's top room, a spacer of less than a pixel above its first row, takes up the fraction of that move
 * (`wholeMoveRoom`), so every row moved by a whole number of pixels, and a whole-pixel scroll puts every row back on
 * the very position it had (`restorePrependAnchor`). The range grows by the same whole number, so a chat at its end
 * stays at its end.
 *
 * Three cases the first version missed (the review of 2026-10-13, on 8885b3a2):
 *
 * - The reply the opening page ended on takes in its own earlier entries when the older page lands, and its row is
 *   keyed by its first entry, so the row comes back under an older id (`msg-seq-121` became `msg-seq-43`) and remounts.
 *   The list's last id changed with it, so the change did not read as a top insertion, and the captured element was
 *   gone after the commit. The list's end is now its newest transcript entry (`rowSpanOf`), and a captured row that
 *   remounted is found again by that entry (`locateRow`). During a run the live rows after it (the placeholder, the
 *   streaming overlay) count only as live rows, since their ids change under a prepend (`listEndKeyOf`).
 * - A thread that did not fill the view has no range to scroll by: the hold was clamped, and the one row on screen
 *   moved down 163.5 px as the rows came in above it. The hold now asks the thread for room under its last message
 *   first (`makeRoom`, the bottom spacer of reply-start-hold.ts), so the scroll it needs exists.
 * - The second hold in the frame's resize callback measured against where the rows were before the commit, so it
 *   undid a scroll the reader made between the commit and that callback. It now puts back only what changed shape
 *   since the commit (`holdPrependAgain`).
 */
import { Component, type RefObject } from "react";
import { getTranscriptSeqs } from "./message-helpers";

/** A thread row; a row nested in another (a teammate's message inside a fold) moves with its parent. */
const ROW = "[data-message-id]";

/** Rows after the first on screen, held in reserve in case the first does not come through the commit as it was. */
const CANDIDATES = 4;

/** A height change below this is layout rounding, not a row whose content changed. */
const SAME_HEIGHT_PX = 0.5;

/** Chrome lays out in 1/64 px. The room is kept on that grid, so the move it makes whole is whole exactly. */
const LAYOUT_UNIT = 64;

/** A move smaller than half the layout unit is a float's last bit, not a move. */
const NO_MOVE_PX = 1 / (2 * LAYOUT_UNIT);

/** What the hold reads of a thread message: its id, and the transcript entries it covers. */
export type PrependMessage = { readonly id: string; readonly metadata?: { readonly custom?: unknown } };

/** The newest transcript seq a message covers, or null for one that has none (an optimistic send, the live overlay). */
export function newestSeqOf(message: PrependMessage | undefined): number | null {
  if (!message) return null;
  let newest: number | null = null;
  for (const seq of getTranscriptSeqs(message)) {
    if (typeof seq === "number" && Number.isFinite(seq) && (newest === null || seq > newest)) newest = seq;
  }
  return newest;
}

/**
 * Where a message ends: its newest transcript entry, else its id. A row that takes in its own earlier entries comes
 * back under an older id, and its newest entry is the same.
 */
export function endKeyOf(message: PrependMessage | undefined): string | null {
  if (!message) return null;
  const seq = newestSeqOf(message);
  return seq !== null ? `seq:${seq}` : `id:${message.id}`;
}

/**
 * A message at the live end whose id is not its own to keep: assistant-ui's "Thinking" placeholder takes a fresh
 * `__optimistic__` id on every store update, and a row with no transcript entry, id or client id (the streaming
 * overlay) is keyed by its place in the raw list, `msg-<index>`, which moves as older rows come in above it
 * (lib/message-converter.ts `stableMessageId`).
 */
function isLiveEnd(message: PrependMessage): boolean {
  return newestSeqOf(message) === null && (message.id.startsWith("__optimistic__") || /^msg-\d+$/.test(message.id));
}

/**
 * Where the list ends: the end of its last message whose id holds (`endKeyOf`), then one mark for each live row
 * after it. During a run the last row is the placeholder or the streaming overlay, whose ids change with every
 * store update or prepend, so keyed on the last id the list's end moved under a prepend and the hold never ran.
 */
export function listEndKeyOf(messages: readonly PrependMessage[]): string | null {
  if (messages.length === 0) return null;
  let index = messages.length - 1;
  while (index >= 0 && isLiveEnd(messages[index])) index -= 1;
  const live = "+live".repeat(messages.length - 1 - index);
  return `${index >= 0 ? endKeyOf(messages[index]) : "start"}${live}`;
}

/**
 * Whether the list's end changed only because the running reply was written down: its live row became a transcript
 * row in the same place. That is no next message, so the room under the thread's end stays (Thread.tsx).
 */
export function isReplyWrittenDown(
  before: { readonly end: string | null; readonly count: number },
  after: { readonly end: string | null; readonly count: number; readonly role: string | null },
): boolean {
  return after.role === "assistant" && before.count === after.count && before.end?.endsWith("+live") === true && after.end?.endsWith("+live") === false;
}

/** The ends of the thread's message list, enough to tell rows inserted at its top from any other change. */
export type ThreadRowSpan = {
  readonly firstId: string | null;
  /** `listEndKeyOf` the list. */
  readonly endKey: string | null;
  readonly count: number;
};

export function rowSpanOf(messages: readonly PrependMessage[]): ThreadRowSpan {
  return { firstId: messages[0]?.id ?? null, endKey: listEndKeyOf(messages), count: messages.length };
}

/**
 * Whether the list changed only at its top: older rows came in, or the window over the loaded rows widened. The list
 * ends on the same entry and no row was lost, and the first row is a different one. Older records merged into the
 * first card also give it a new first id, and older entries merged into the last row give it one too. Anything that
 * changes the end (a new message, the window sliding as the chat grows) belongs to the follow, not to this hold.
 */
export function isTopInsertion(prev: ThreadRowSpan, next: ThreadRowSpan): boolean {
  return (
    prev.count > 0 &&
    prev.firstId !== null &&
    prev.endKey !== null &&
    next.firstId !== prev.firstId &&
    next.endKey === prev.endKey &&
    next.count >= prev.count
  );
}

/** A message on screen when older rows were about to come in: where it was, how tall, and its newest entry. */
export type PrependAnchorRow = {
  readonly element: HTMLElement;
  readonly id: string;
  /** The newest transcript seq of its message, to find the row again if it remounts under an older id. */
  readonly newestSeq: number | null;
  /** Its `getBoundingClientRect().top`, exact. */
  readonly top: number;
  readonly height: number;
};

/** Whether `element` is a top-level row of `viewport`, not one nested in another row. */
function isTopLevelRow(viewport: HTMLElement, element: HTMLElement): boolean {
  const parentRow = element.parentElement?.closest(ROW);
  return !(parentRow && viewport.contains(parentRow));
}

/**
 * The top-level message rows whose boxes intersect the viewport, first on screen first, with their exact tops.
 * `newestSeqOfRow` gives each its message's newest transcript seq.
 */
export function capturePrependAnchor(
  viewport: HTMLElement,
  newestSeqOfRow: (id: string) => number | null = () => null,
): PrependAnchorRow[] {
  const { top: viewTop, bottom: viewBottom } = viewport.getBoundingClientRect();
  const rows: PrependAnchorRow[] = [];
  for (const element of viewport.querySelectorAll<HTMLElement>(ROW)) {
    if (!isTopLevelRow(viewport, element)) continue;
    const rect = element.getBoundingClientRect();
    const height = rect.bottom - rect.top;
    if (height <= 0 || rect.bottom <= viewTop || rect.top >= viewBottom) continue;
    const id = element.dataset.messageId ?? "";
    rows.push({ element, id, newestSeq: newestSeqOfRow(id), top: rect.top, height });
    if (rows.length >= CANDIDATES) break;
  }
  return rows;
}

/** The top-level row with this message id, if one is in the viewport. */
function rowById(viewport: HTMLElement, id: string): HTMLElement | null {
  for (const element of viewport.querySelectorAll<HTMLElement>(ROW)) {
    if (element.dataset.messageId === id && isTopLevelRow(viewport, element)) return element;
  }
  return null;
}

/**
 * Where a captured row is after the commit: the row now holding its newest entry (a row that took in its own earlier
 * entries comes back under an older id), else the row under its old id. The element it was captured in counts only
 * while it still carries that id: the thread hands a row's key, and so its element, to another message (row-keys.ts),
 * and before the reply kept its key by its newest entry, on 8885b3a2 at 390 the reply's element came back as the
 * 34 px row above it and the hold, measuring that, scrolled 1,174 px the wrong way.
 */
export function locateRow(
  viewport: HTMLElement,
  row: PrependAnchorRow,
  rowIdOfSeq: (seq: number) => string | null = () => null,
): HTMLElement | null {
  const id = (row.newestSeq !== null ? rowIdOfSeq(row.newestSeq) : null) ?? row.id;
  if (!id) return null;
  if (row.element.isConnected && row.element.dataset.messageId === id && viewport.contains(row.element)) return row.element;
  return rowById(viewport, id);
}

/** The edge of a row the hold keeps still. */
type Edge = "top" | "bottom";

const edgeOf = (element: HTMLElement, edge: Edge) => {
  const rect = element.getBoundingClientRect();
  return edge === "top" ? rect.top : rect.bottom;
};

/** The row to hold, the edge to hold it by, and where that edge was before the commit. */
export type PickedAnchor = { readonly element: HTMLElement; readonly edge: Edge; readonly then: number };

/**
 * The first captured row still in the document at the height it had, held by its top. Else the first still in it,
 * held by its bottom: in a change at the top of the list a row changes height only by taking in older records at its
 * own top (the first card, or the reply the opening page ended on), so its bottom is where the reader's line is.
 */
export function pickAnchorRow(
  viewport: HTMLElement,
  rows: readonly PrependAnchorRow[],
  rowIdOfSeq?: (seq: number) => string | null,
): PickedAnchor | null {
  const located = rows.flatMap((row) => {
    const element = locateRow(viewport, row, rowIdOfSeq);
    return element ? [{ row, element }] : [];
  });
  for (const { row, element } of located) {
    const rect = element.getBoundingClientRect();
    if (Math.abs(rect.bottom - rect.top - row.height) < SAME_HEIGHT_PX) return { element, edge: "top", then: row.top };
  }
  const first = located[0];
  return first ? { element: first.element, edge: "bottom", then: first.row.top + first.row.height } : null;
}

/**
 * The top room's next height, in [0, 1) px: the room it had plus whatever makes `moved` whole, less a pixel when
 * that reaches one. Everything under the room moves with it, so after the change the rows have moved by
 * `moved + (next - room)`, a whole number of pixels.
 */
export function wholeMoveRoom(room: number, moved: number): number {
  const fraction = moved - Math.floor(moved);
  let next = room + (fraction === 0 ? 0 : 1 - fraction);
  if (next >= 1) next -= 1;
  // On the layout grid, so a float's last bit never leaves the move a hair off whole.
  return Math.round(next * LAYOUT_UNIT) / LAYOUT_UNIT;
}

/** The room's height as the thread set it. */
function roomOf(topRoom: HTMLElement): number {
  return Number.parseFloat(topRoom.style.height) || 0;
}

/** Room under the last message, in whole pixels, so a scroll past the end of the range can be made. */
export type MakeRoom = (px: number) => void;

/** Scrolls by a whole number of pixels, asking for room below first when the range is too short for it. */
function scrollByWhole(viewport: HTMLElement, step: number, makeRoom: MakeRoom | undefined): void {
  if (step === 0) return;
  const want = viewport.scrollTop + step;
  const short = want - (viewport.scrollHeight - viewport.clientHeight);
  if (short > 0 && makeRoom) makeRoom(short);
  viewport.scrollTop = want;
}

/**
 * Scrolls so `offset()` (how far the anchor is below where it belongs, in px) comes to nothing. The top room takes up
 * the fraction and the scroll is whole; the remainder is then nothing. Measured again after the scroll, an anchor
 * still half a pixel or more away (a browser on another layout grid, a range that could not be made) is nudged by
 * the rounded remainder.
 */
function moveBy(viewport: HTMLElement, offset: () => number, topRoom: HTMLElement | null, makeRoom: MakeRoom | undefined): void {
  let moved = offset();
  if (Math.abs(moved) < NO_MOVE_PX) return;
  if (topRoom) {
    const room = roomOf(topRoom);
    const next = wholeMoveRoom(room, moved);
    if (next !== room) {
      topRoom.style.height = next > 0 ? `${next}px` : "";
      moved = offset();
    }
  }
  scrollByWhole(viewport, Math.round(moved), makeRoom);
  const remainder = offset();
  if (Math.abs(remainder) >= 0.5) scrollByWhole(viewport, Math.round(remainder), makeRoom);
}

/**
 * The anchor a hold kept, where it left it in the content (its edge plus scrollTop), and the scrollTop it left, to
 * hold it again by.
 */
export type HeldPrependAnchor = { readonly element: HTMLElement; readonly edge: Edge; at: number; top: number };

export type PrependHoldOptions = {
  /** The id of the row that now holds a transcript seq, to find a captured row that remounted under an older id. */
  readonly rowIdOfSeq?: (seq: number) => string | null;
  readonly makeRoom?: MakeRoom;
};

/**
 * Puts the captured anchor back on the very position it had. Returns the scrollTop it left (null when it did not
 * scroll) and the anchor, or null when no captured row is left to hold.
 */
export function restorePrependAnchor(
  viewport: HTMLElement,
  rows: readonly PrependAnchorRow[],
  topRoom: HTMLElement | null,
  { rowIdOfSeq, makeRoom }: PrependHoldOptions = {},
): { scrollTop: number | null; anchor: HeldPrependAnchor } | null {
  const picked = pickAnchorRow(viewport, rows, rowIdOfSeq);
  if (!picked) return null;
  const { element, edge, then } = picked;
  const from = viewport.scrollTop;
  moveBy(viewport, () => edgeOf(element, edge) - then, topRoom, makeRoom);
  const to = viewport.scrollTop;
  return { scrollTop: to === from ? null : to, anchor: { element, edge, at: edgeOf(element, edge) + to, top: to } };
}

/**
 * The hold once more, later in the frame: puts back only how far the anchor moved in the content since it was held
 * (rows that changed shape before the paint), so a scroll made since, the reader's or the thread's own, stands.
 * Returns the scrollTop it left, or null when it did not scroll.
 *
 * Except the browser's clamp. Rows that shrink after the commit can shorten the range under the scrollTop the hold
 * left, and the browser then clamps it to the new end: nobody scrolled, so only what was scrolled from that end
 * stands. Taken as a scroll, the clamp left the rows on screen as far from their place as it moved (1,419 px on
 * a2a-42a207ea at 1440, the review of 2026-10-13).
 */
export function holdPrependAgain(
  viewport: HTMLElement,
  anchor: HeldPrependAnchor,
  topRoom: HTMLElement | null,
  makeRoom?: MakeRoom,
): number | null {
  if (!anchor.element.isConnected) return null;
  const from = viewport.scrollTop;
  const end = viewport.scrollHeight - viewport.clientHeight;
  // Where the scroll since the hold starts: the end of the range when the browser clamped the hold's scrollTop to it.
  const start = anchor.top > end && from <= end ? end : anchor.top;
  // Where the anchor would be on screen now had nothing changed shape: the scroll since the hold moved it, and stands.
  const belongs = anchor.at - anchor.top - (from - start);
  moveBy(viewport, () => edgeOf(anchor.element, anchor.edge) - belongs, topRoom, makeRoom);
  const to = viewport.scrollTop;
  anchor.at = edgeOf(anchor.element, anchor.edge) + to;
  anchor.top = to;
  return to === from ? null : to;
}

/**
 * The content resize callback of the frame that paints the older rows (Thread.tsx): the hold once more, then the
 * follow when the thread follows its end, else `recapture`, the reader's anchor taken afresh. A scroll the reader
 * made between the commit and this callback was captured against the layout before this hold, and this hold's own
 * scroll event is not captured (Thread.tsx `ownScrollTopRef`), so without it the anchor would stay where the rows
 * were before they changed shape, and the next resize would jump the view by the difference. Returns the scrollTop
 * the hold left, or null.
 *
 * `following` is whether the thread followed its end when the rows came in (and still does), never whether the view
 * is at the end now: rows that shrink after the commit can shorten the range under the held scrollTop until the
 * browser clamps it to the end, and following then would throw a reader who had scrolled up to the bottom.
 */
export function settlePrependHold(
  viewport: HTMLElement,
  again: () => number | null,
  following: boolean,
  recapture: () => void,
): number | null {
  const top = again();
  if (following) {
    if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 1) viewport.scrollTop = viewport.scrollHeight;
  } else {
    recapture();
  }
  return top;
}

export type PrependAnchorHoldProps = {
  /** The thread's messages, as the rows render them. */
  messages: readonly PrependMessage[];
  viewportRef: RefObject<HTMLElement | null>;
  /** The spacer above the thread's first row that takes up the fraction of a move. */
  topRoomRef: RefObject<HTMLElement | null>;
  /** Read at the commit: whether the thread is on screen. A thread still settling is pinned by its reveal instead. */
  active: () => boolean;
  /** Room under the last message, for a thread that did not fill the view and so has no range to hold it by. */
  makeRoom?: MakeRoom;
  /**
   * After the hold: the scrollTop it left (null when it did not scroll), for the thread to treat as its own scroll,
   * and the same hold to apply again until the frame paints. What a commit brings in can still change shape before
   * then (a layout effect outside the list, a fold drawing its run of messages), and the thread's resize callback,
   * the last thing before the paint, puts back what moved since (`holdPrependAgain`).
   */
  onHeld: (scrollTop: number | null, again: () => number | null) => void;
};

/** What the hold reads before the commit: the rows, and the elements they were read in. */
type PrependAnchorSnapshot = {
  readonly viewport: HTMLElement;
  readonly topRoom: HTMLElement | null;
  readonly rows: readonly PrependAnchorRow[];
};

/**
 * The hold, as the one React lifecycle that runs before the commit writes the document: `getSnapshotBeforeUpdate`
 * reads the anchor, `componentDidUpdate` puts it back before the browser paints. It renders nothing and must sit
 * after the message list in the tree, so the rows' own layout effects have run when it measures.
 *
 * The viewport is kept from the snapshot, not read from the ref again: the thread's viewport takes its ref through a
 * callback that React detaches in the commit and attaches again only once the layout callbacks inside it have run,
 * this one included, so the ref reads null here (measured on the live thread).
 */
export class PrependAnchorHold extends Component<PrependAnchorHoldProps> {
  getSnapshotBeforeUpdate(prev: PrependAnchorHoldProps): PrependAnchorSnapshot | null {
    if (prev.messages === this.props.messages) return null;
    if (!isTopInsertion(rowSpanOf(prev.messages), rowSpanOf(this.props.messages)) || !this.props.active()) return null;
    const viewport = this.props.viewportRef.current;
    if (!viewport) return null;
    const newestSeqOfRow = (id: string) => newestSeqOf(prev.messages.find((message) => message.id === id));
    const rows = capturePrependAnchor(viewport, newestSeqOfRow);
    return rows.length > 0 ? { viewport, topRoom: this.props.topRoomRef.current, rows } : null;
  }

  componentDidUpdate(_prev: PrependAnchorHoldProps, _state: unknown, snapshot: PrependAnchorSnapshot | null): void {
    if (!snapshot || !snapshot.viewport.isConnected) return;
    const { viewport, rows } = snapshot;
    const { messages, makeRoom, onHeld } = this.props;
    const topRoom = () => (snapshot.topRoom?.isConnected ? snapshot.topRoom : null);
    const rowIdOfSeq = (seq: number) => messages.find((message) => getTranscriptSeqs(message).includes(seq))?.id ?? null;
    const held = restorePrependAnchor(viewport, rows, topRoom(), { rowIdOfSeq, makeRoom });
    if (!held) return;
    const again = () => (viewport.isConnected ? holdPrependAgain(viewport, held.anchor, topRoom(), makeRoom) : null);
    onHeld(held.scrollTop, again);
  }

  render(): null {
    return null;
  }
}
