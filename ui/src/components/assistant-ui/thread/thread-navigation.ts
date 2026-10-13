import { getCardEntryLocators } from "./message-helpers";

export interface ThreadNavigationMetrics {
  scrollTop: number;
  scrollHeight: number;
  viewportTop: number;
  viewportHeight: number;
  replyTop: number | null;
  replyBottom: number | null;
  replyHeight: number | null;
}

export interface ThreadNavigationVisibility {
  nearBottom: boolean;
  startOfReplyVisible: boolean;
}

/** The deepest block inside a message that crosses the viewport's top edge,
 *  addressed by its child-index path from the message root. */
interface ThreadReaderAnchorBlock {
  path: readonly number[];
  viewportOffset: number;
}

interface ThreadReaderAnchorPoint {
  messageId: string;
  viewportOffset: number;
  /** Absent when the message has no element children to descend into, or when
   *  the reader is above its first block. The message-level offset is then the
   *  anchor on its own, which is exact for a message shorter than the viewport. */
  block?: ThreadReaderAnchorBlock;
}

export interface ThreadReaderAnchor extends ThreadReaderAnchorPoint {
  /** Later messages provide a stable fallback when a boundary group changes
   * identity as older transcript records are merged into it. */
  fallbacks?: readonly ThreadReaderAnchorPoint[];
}

export interface ThreadNewMessageCounter {
  historyKey: string;
  newestKey: number | null;
  totalMessageCount: number;
  count: number;
}

const START_OF_REPLY_CLEARANCE_PX = 24;
const START_OF_REPLY_TOP_GAP_PX = 16;
const WHEEL_LINE_HEIGHT_PX = 16;

interface ThreadNavigationGestureForwardingOptions {
  controls: HTMLElement;
  getViewport: () => HTMLElement | null;
  onScrollGesture: (deltaY: number) => boolean;
}

interface ThreadNavigationMessage {
  id: string;
  role: string;
  content?: unknown;
  metadata?: { custom?: unknown };
}

/**
 * A user row the runtime injected to carry a run on (the tools-loaded
 * continuation and its kin, all `[[oc:...]]`-prefixed) is plumbing, not a
 * new human turn: the reply before it is still the current one.
 */
function isRuntimeContinuationRow(message: ThreadNavigationMessage): boolean {
  if (message.role !== "user") return false;
  const content = message.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
            .join("")
        : "";
  return text.trimStart().startsWith("[[oc:");
}

interface ThreadEntryNavigationMessage {
  id?: string;
  metadata?: { custom?: unknown };
}

export type ThreadNavigationDomTarget =
  | { kind: "message"; id: string }
  | { kind: "entry"; id: string };

interface ScheduledThreadNavigationTargetLookupOptions {
  getViewport: () => HTMLElement | null;
  target: ThreadNavigationDomTarget;
  onResolved: (message: HTMLElement | null) => void;
}

interface ScheduledThreadMessageLookupOptions {
  getViewport: () => HTMLElement | null;
  messageId: string;
  onResolved: (message: HTMLElement | null) => void;
}

interface ScheduledThreadMessageCenteringOptions {
  getViewport: () => HTMLElement | null;
  getContent: () => HTMLElement | null;
  message: HTMLElement;
  onSettled: () => void;
}

const THREAD_MESSAGE_COMMIT_TIMEOUT_MS = 1_000;
const THREAD_MESSAGE_LAYOUT_SETTLE_MS = 500;

/** A changed locator cycle clears its completed key. Returning to the same
 * locator after a plain-chat or different-target render starts a new scroll. */
export function reconcileCompletedThreadNavigationKey(
  current: string,
  previousActiveNavigationKey: string | null,
  nextActiveNavigationKey: string | null,
): string {
  return previousActiveNavigationKey === nextActiveNavigationKey ? current : "";
}

/** Resolve the exact rendered card after assistant-ui commits the fetched
 * window. Its local runtime can commit after Thread's next frame, so observe
 * that one render boundary instead of polling the DOM. */
export function scheduleThreadNavigationTargetLookup({
  getViewport,
  target,
  onResolved,
}: ScheduledThreadNavigationTargetLookupOptions): () => void {
  let observer: MutationObserver | null = null;
  let timeout: number | null = null;
  let settled = false;

  const cleanup = () => {
    observer?.disconnect();
    observer = null;
    if (timeout !== null) {
      window.clearTimeout(timeout);
      timeout = null;
    }
  };
  const resolve = (message: HTMLElement | null) => {
    if (settled) return;
    settled = true;
    cleanup();
    onResolved(message);
  };
  const findCommittedMessage = (): HTMLElement | null => {
    const viewport = getViewport();
    return viewport ? findThreadNavigationTargetElement(viewport, target) : null;
  };

  const frame = requestAnimationFrame(() => {
    const viewport = getViewport();
    if (!viewport) {
      resolve(null);
      return;
    }
    const committedMessage = findThreadNavigationTargetElement(viewport, target);
    if (committedMessage) {
      resolve(committedMessage);
      return;
    }

    observer = new MutationObserver(() => {
      const message = findCommittedMessage();
      if (message) resolve(message);
    });
    observer.observe(viewport, { childList: true, subtree: true });

    // Close the gap between the first lookup and observer registration.
    const messageAfterObserve = findCommittedMessage();
    if (messageAfterObserve) {
      resolve(messageAfterObserve);
      return;
    }
    timeout = window.setTimeout(() => resolve(null), THREAD_MESSAGE_COMMIT_TIMEOUT_MS);
  });
  return () => {
    settled = true;
    cancelAnimationFrame(frame);
    cleanup();
  };
}

export function scheduleThreadMessageLookup({
  getViewport,
  messageId,
  onResolved,
}: ScheduledThreadMessageLookupOptions): () => void {
  return scheduleThreadNavigationTargetLookup({
    getViewport,
    target: { kind: "message", id: messageId },
    onResolved,
  });
}

/** Keep a freshly hydrated deep-link target centred while its thread layout
 * settles. ResizeObserver reacts only to real layout changes; the single final
 * frame closes the navigation latch without polling the DOM. */
export function scheduleThreadMessageCentering({
  getViewport,
  getContent,
  message,
  onSettled,
}: ScheduledThreadMessageCenteringOptions): () => void {
  let frame: number | null = null;
  let settleTimer: number | null = null;
  let observer: ResizeObserver | null = null;
  let settled = false;

  const cleanup = () => {
    observer?.disconnect();
    observer = null;
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer);
      settleTimer = null;
    }
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    cleanup();
    onSettled();
  };
  const center = () => {
    frame = null;
    if (settled) return;
    const viewport = getViewport();
    if (!viewport || !viewport.contains(message)) {
      finish();
      return;
    }
    const viewportRect = viewport.getBoundingClientRect();
    const messageRect = message.getBoundingClientRect();
    const viewportHeight = viewport.clientHeight || viewportRect.height;
    const delta =
      (messageRect.top + messageRect.bottom) / 2 -
      (viewportRect.top + viewportHeight / 2);
    if (Math.abs(delta) > 0.5) {
      viewport.scrollTop = Math.max(0, viewport.scrollTop + delta);
    }
  };
  const scheduleCenter = () => {
    if (settled || frame !== null) return;
    frame = requestAnimationFrame(center);
  };

  const viewport = getViewport();
  if (!viewport || !viewport.contains(message)) {
    finish();
    return () => undefined;
  }
  observer = new ResizeObserver(scheduleCenter);
  observer.observe(viewport);
  const content = getContent();
  if (content && content !== viewport) observer.observe(content);
  observer.observe(message);
  scheduleCenter();
  settleTimer = window.setTimeout(() => {
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    center();
    finish();
  }, THREAD_MESSAGE_LAYOUT_SETTLE_MS);

  return () => {
    settled = true;
    cleanup();
  };
}

/** Returns the latest assistant reply only when no newer user turn supersedes
 * it. Trailing system notices, and the user rows the runtime injects to carry
 * a run on, belong to the surrounding turn and are skipped. */
export function findCurrentAssistantReplyId(
  messages: readonly ThreadNavigationMessage[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === "user" && !isRuntimeContinuationRow(message)) return null;
    if (message.role === "assistant") return message.id;
  }
  return null;
}

/** A user row another agent put into the turn: a teammate's team-chat message or an inter-session message. */
function isAgentRow(message: ThreadNavigationMessage): boolean {
  const custom = message.metadata?.custom;
  if (!custom || typeof custom !== "object") return false;
  const { teamChat, interSession } = custom as { teamChat?: unknown; interSession?: unknown };
  return Boolean(teamChat || interSession);
}

/**
 * The operator's latest message: the current turn is everything after it. Unlike the current reply
 * (`findCurrentAssistantReplyId`), a teammate's message, an inter-session message and the runtime's continuation
 * rows do not end the turn, so a card in a row they follow still belongs to it (the reply-start hold,
 * `reply-start-hold.ts`). Null when no such message is in the window.
 */
export function findLatestOperatorMessageId(
  messages: readonly ThreadNavigationMessage[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user" && !isRuntimeContinuationRow(message) && !isAgentRow(message)) return message.id;
  }
  return null;
}

/** Keeps the contextual thread controls driven by geometry rather than by
 * assistant-ui's internal scroll state. */
export function deriveThreadNavigationVisibility(
  metrics: ThreadNavigationMetrics,
  bottomThreshold: number,
): ThreadNavigationVisibility {
  const nearBottom =
    metrics.scrollHeight - metrics.scrollTop - metrics.viewportHeight <= bottomThreshold;
  const hasLongReply =
    metrics.viewportHeight > 0 &&
    metrics.replyHeight != null &&
    metrics.replyHeight >= metrics.viewportHeight;
  const replyStartIsAbove =
    metrics.replyTop != null &&
    metrics.replyTop <= metrics.viewportTop - START_OF_REPLY_CLEARANCE_PX;
  const replyStillCrossesViewport =
    metrics.replyBottom != null &&
    metrics.replyBottom >= metrics.viewportTop + START_OF_REPLY_CLEARANCE_PX;

  return {
    nearBottom,
    startOfReplyVisible: hasLongReply && replyStartIsAbove && replyStillCrossesViewport,
  };
}

/** Looks up an assistant-ui message without interpolating its opaque ID into a
 * CSS selector. IDs can contain characters that would otherwise need escaping. */
export function findThreadMessageElement(
  viewport: HTMLElement,
  messageId: string,
): HTMLElement | null {
  const messages = viewport.querySelectorAll<HTMLElement>("[data-message-id]");
  for (const message of messages) {
    if (message.dataset.messageId === messageId) return message;
  }
  return null;
}

/** Find a divider-owned target without interpolating an opaque entry id into a
 * selector. Locator ids may contain any JSONL entry-id character. */
export function findThreadEntryElement(
  viewport: HTMLElement,
  entryId: string,
): HTMLElement | null {
  const entries = viewport.querySelectorAll<HTMLElement>("[data-entry-id]");
  for (const entry of entries) {
    if (entry.dataset.entryId === entryId) return entry;
  }
  return null;
}

export function findThreadNavigationTargetElement(
  viewport: HTMLElement,
  target: ThreadNavigationDomTarget,
): HTMLElement | null {
  return target.kind === "entry"
    ? findThreadEntryElement(viewport, target.id)
    : findThreadMessageElement(viewport, target.id);
}

function customCompactionEntryId(custom: unknown): string | null {
  if (!custom || typeof custom !== "object" || Array.isArray(custom)) return null;
  const record = custom as Record<string, unknown>;
  const compaction = record.compaction;
  if (compaction && typeof compaction === "object" && !Array.isArray(compaction)) {
    const entryId = (compaction as Record<string, unknown>).id;
    if (typeof entryId === "string" && entryId) return entryId;
  }
  // A boundary the converter folded onto its compaction episode is owned by
  // the episode's card, which carries the boundary's `data-entry-id`.
  const episode = record.compactionEpisode;
  if (episode && typeof episode === "object" && !Array.isArray(episode)) {
    const entryId = (episode as Record<string, unknown>).compactionEntryId;
    if (typeof entryId === "string" && entryId) return entryId;
  }
  return null;
}

function cardOwnsCompactionEntry(
  message: ThreadEntryNavigationMessage,
  entryId: string,
): boolean {
  const custom = message.metadata?.custom;
  if (!custom || typeof custom !== "object" || Array.isArray(custom)) return false;
  if (customCompactionEntryId(custom) === entryId) return true;
  const { timelineBefore, timelineAfter } = custom as Record<string, unknown>;
  const timeline = [
    ...(Array.isArray(timelineBefore) ? timelineBefore : []),
    ...(Array.isArray(timelineAfter) ? timelineAfter : []),
  ];
  return timeline.some((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    return customCompactionEntryId((entry as Record<string, unknown>).custom) === entryId;
  });
}

/** Resolve a transcript entry to the exact DOM owner. Compaction markers keep
 * their own target even when the converter folds them onto a neighbouring card. */
export function findThreadNavigationTargetByEntryId(
  messages: readonly ThreadEntryNavigationMessage[],
  entryId: string,
): ThreadNavigationDomTarget | null {
  for (const message of messages) {
    if (cardOwnsCompactionEntry(message, entryId)) {
      return { kind: "entry", id: entryId };
    }
    if (
      message.id &&
      getCardEntryLocators(message).some((locator) => locator.entryId === entryId)
    ) {
      return { kind: "message", id: message.id };
    }
  }
  return null;
}

/** Resolves a durable transcript entry to the assistant-ui card that represents
 * it. Folded system dividers are included because they share their host card's
 * DOM element. */
export function findThreadMessageIdByEntryId(
  messages: readonly ThreadEntryNavigationMessage[],
  entryId: string,
): string | null {
  for (const message of messages) {
    if (
      message.id &&
      getCardEntryLocators(message).some((locator) => locator.entryId === entryId)
    ) {
      return message.id;
    }
  }
  return null;
}

/**
 * How far into a message the anchor will descend.
 *
 * Deep enough to reach a paragraph or a list item through the wrappers a
 * message row puts around its content, shallow enough to stop before inline
 * spans, whose rects are line boxes and move for reasons that have nothing to
 * do with where the reader is.
 */
const MAX_ANCHOR_BLOCK_DEPTH = 6;

/** Rect height without reading `height`, which callers stubbing geometry in
 *  tests do not always provide. */
function rectHeight(rect: DOMRect): number {
  return rect.bottom - rect.top;
}

/**
 * Descends to the deepest block crossing the viewport's top edge.
 *
 * Anchoring the MESSAGE is exact only while the message is short. Reading
 * mid-thread usually means sitting inside one long reply, and holding that
 * reply's top still while a narrower column makes it taller pushes the
 * paragraph being read down and out of view -- the reader lands earlier in the
 * text, which is the reflow bug this exists to stop. The block the reader is
 * actually looking at moves with the text instead.
 */
function captureAnchorBlock(
  message: HTMLElement,
  viewportTop: number,
): ThreadReaderAnchorBlock | undefined {
  const path: number[] = [];
  let node = message;
  for (let depth = 0; depth < MAX_ANCHOR_BLOCK_DEPTH; depth += 1) {
    // Indexed against the raw child collection, never a filtered copy of it:
    // the path is re-walked as `children[index]`, and one <svg> in a message
    // row would otherwise slide every later index by one.
    const children = Array.from(node.children);
    // The first child still reaching below the top edge is the one holding the
    // reader's line; anything wholly above it has already scrolled past.
    const index = children.findIndex((child) => {
      if (!(child instanceof HTMLElement)) return false;
      const rect = child.getBoundingClientRect();
      return rectHeight(rect) > 0 && rect.bottom > viewportTop + 1;
    });
    const next = index === -1 ? null : children[index];
    if (!(next instanceof HTMLElement)) break;
    node = next;
    path.push(index);
  }
  if (path.length === 0) return undefined;
  return { path, viewportOffset: node.getBoundingClientRect().top - viewportTop };
}

/** Re-walks a captured path. Returns null if the shape changed under it -- a
 *  message streaming new content can -- and for a block that is not laid out.
 *
 *  A width change can put a hidden element where the captured block was. In
 *  the narrow column beside the tabs the first child of an operator's message
 *  is an empty spacer; in the wide column the same element is the name row,
 *  `md:hidden` there, so `display: none` with a rect of zeros. Its top read as
 *  the viewport's own, the adjustment came out as half a pixel, and the second
 *  wave of reflow as the tabs closed (238 px) was never corrected (the review
 *  of 2026-10-13 on 8fd46d9d). Capture takes only blocks with a height; the
 *  re-walk holds to the same rule and falls back to the message. */
function resolveAnchorBlock(
  message: HTMLElement,
  path: readonly number[],
): HTMLElement | null {
  let node: HTMLElement = message;
  for (const index of path) {
    const child = node.children[index];
    if (!(child instanceof HTMLElement)) return null;
    node = child;
  }
  if (node === message) return null;
  return rectHeight(node.getBoundingClientRect()) > 0 ? node : null;
}

/** Captures the first message crossing the viewport's top edge, plus a few
 * later candidates. The later rows keep the reader anchored if the boundary
 * group changes identity while older transcript records are merged into it. */
export function captureThreadReaderAnchor(
  viewport: HTMLElement,
): ThreadReaderAnchor | null {
  const viewportTop = viewport.getBoundingClientRect().top;
  const messages = viewport.querySelectorAll<HTMLElement>("[data-message-id]");
  const candidates: ThreadReaderAnchorPoint[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const messageId = message.dataset.messageId;
    if (!messageId || seen.has(messageId)) continue;
    const rect = message.getBoundingClientRect();
    if (candidates.length === 0 && rect.bottom <= viewportTop + 1) continue;
    seen.add(messageId);
    const block = captureAnchorBlock(message, viewportTop);
    candidates.push({
      messageId,
      viewportOffset: rect.top - viewportTop,
      ...(block ? { block } : {}),
    });
    if (candidates.length >= 8) break;
  }
  const [primary, ...fallbacks] = candidates;
  if (!primary) return null;
  return fallbacks.length > 0 ? { ...primary, fallbacks } : primary;
}

/** The anchor as it reads once the view has scrolled `by` px further down and
 *  nothing changed shape: every offset `by` less.
 *
 *  For a scroll event that fires after rows changed shape and before the
 *  content resize callback has put the view back. Measured afresh there, the
 *  anchor would take the moved rows as where the reader is, and the callback
 *  would find nothing to correct: on 342aa2c2 at 390 two pictures in the page
 *  just loaded grew 319.5 px each while the reader flung up through it, and the
 *  rows on screen jumped 639 px (the review of 2026-10-13). Carried along the
 *  reader's own scroll instead, the anchor keeps that scroll and the callback
 *  puts back only what the rows moved. */
export function shiftThreadReaderAnchor(
  anchor: ThreadReaderAnchor,
  by: number,
): ThreadReaderAnchor {
  if (by === 0) return anchor;
  const shift = (point: ThreadReaderAnchorPoint): ThreadReaderAnchorPoint => ({
    ...point,
    viewportOffset: point.viewportOffset - by,
    ...(point.block
      ? { block: { ...point.block, viewportOffset: point.block.viewportOffset - by } }
      : {}),
  });
  const { fallbacks, ...primary } = anchor;
  return fallbacks
    ? { ...shift(primary), fallbacks: fallbacks.map(shift) }
    : shift(primary);
}

/** Returns the scrollTop correction needed to keep the captured reading
 * position at the same visible offset. Appending below the anchor returns zero.
 *
 * Prefers the captured block over its message: the two agree whenever the
 * message keeps its shape, and disagree exactly when it does not -- a reflow
 * that retypesets the message the reader is inside. Falls back to the message
 * whenever the block cannot be re-resolved, which is the behaviour this had
 * before blocks existed. */
export function getThreadReaderAnchorAdjustment(
  viewport: HTMLElement,
  anchor: ThreadReaderAnchor,
): number | null {
  const viewportTop = viewport.getBoundingClientRect().top;
  for (const candidate of [anchor, ...(anchor.fallbacks ?? [])]) {
    const message = findThreadMessageElement(viewport, candidate.messageId);
    if (!message) continue;
    const block = candidate.block
      ? resolveAnchorBlock(message, candidate.block.path)
      : null;
    if (block && candidate.block) {
      return block.getBoundingClientRect().top - viewportTop - candidate.block.viewportOffset;
    }
    const currentOffset = message.getBoundingClientRect().top - viewportTop;
    return currentOffset - candidate.viewportOffset;
  }
  return null;
}

/** Counts tail arrivals without mistaking older history prepended above for
 * unread messages. The caller resets the counter by reporting nearBottom. */
export function updateThreadNewMessageCounter(
  current: ThreadNewMessageCounter,
  next: Omit<ThreadNewMessageCounter, "count"> & { nearBottom: boolean },
): ThreadNewMessageCounter {
  const historyChanged = next.historyKey !== current.historyKey;
  const historyShrank = next.totalMessageCount < current.totalMessageCount;
  let count = current.count;
  if (next.nearBottom || historyChanged || historyShrank) {
    count = 0;
  } else if (next.newestKey !== current.newestKey) {
    count += Math.max(1, next.totalMessageCount - current.totalMessageCount);
  }

  if (
    next.historyKey === current.historyKey &&
    next.newestKey === current.newestKey &&
    next.totalMessageCount === current.totalMessageCount &&
    count === current.count
  ) {
    return current;
  }
  return {
    historyKey: next.historyKey,
    newestKey: next.newestKey,
    totalMessageCount: next.totalMessageCount,
    count,
  };
}

/** Converts viewport-relative message geometry into the viewport's scrollTop. */
export function getThreadMessageScrollTop({
  currentScrollTop,
  viewportTop,
  messageTop,
}: {
  currentScrollTop: number;
  viewportTop: number;
  messageTop: number;
}): number {
  return Math.max(
    0,
    currentScrollTop + messageTop - viewportTop - START_OF_REPLY_TOP_GAP_PX,
  );
}

/** Converts browser wheel units into the pixel delta used by scrollTop. */
export function getThreadNavigationWheelDelta({
  deltaY,
  deltaMode,
  viewportHeight,
}: {
  deltaY: number;
  deltaMode: number;
  viewportHeight: number;
}): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  if (deltaMode === 1) return deltaY * WHEEL_LINE_HEIGHT_PX;
  if (deltaMode === 2) return deltaY * Math.max(0, viewportHeight);
  return deltaY;
}

/** Bridges wheel and touch-drag gestures from sibling overlay controls into
 * the thread viewport while leaving their click and keyboard behaviour alone. */
export function attachThreadNavigationGestureForwarding({
  controls,
  getViewport,
  onScrollGesture,
}: ThreadNavigationGestureForwardingOptions): () => void {
  let lastTouchY: number | null = null;

  const onWheel = (event: WheelEvent) => {
    const viewport = getViewport();
    if (!viewport) return;
    const deltaY = getThreadNavigationWheelDelta({
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      viewportHeight: viewport.clientHeight,
    });
    if (!onScrollGesture(deltaY)) return;
    event.preventDefault();
  };
  const onTouchStart = (event: TouchEvent) => {
    lastTouchY = event.touches.length === 1 ? event.touches[0]?.clientY ?? null : null;
  };
  const onTouchMove = (event: TouchEvent) => {
    const touchY = event.touches.length === 1 ? event.touches[0]?.clientY ?? null : null;
    if (touchY == null || lastTouchY == null) {
      lastTouchY = touchY;
      return;
    }
    const deltaY = lastTouchY - touchY;
    lastTouchY = touchY;
    if (!onScrollGesture(deltaY)) return;
    event.preventDefault();
  };
  const onTouchEnd = () => {
    lastTouchY = null;
  };

  controls.addEventListener("wheel", onWheel, { passive: false });
  controls.addEventListener("touchstart", onTouchStart, { passive: true });
  controls.addEventListener("touchmove", onTouchMove, { passive: false });
  controls.addEventListener("touchend", onTouchEnd, { passive: true });
  controls.addEventListener("touchcancel", onTouchEnd, { passive: true });
  return () => {
    controls.removeEventListener("wheel", onWheel);
    controls.removeEventListener("touchstart", onTouchStart);
    controls.removeEventListener("touchmove", onTouchMove);
    controls.removeEventListener("touchend", onTouchEnd);
    controls.removeEventListener("touchcancel", onTouchEnd);
  };
}

/** Forwards a gesture received by an overlay control to the thread viewport. */
export function forwardThreadNavigationScroll(
  viewport: Pick<HTMLElement, "scrollTop">,
  deltaY: number,
  onIntent: (deltaY: number) => void,
): boolean {
  if (!Number.isFinite(deltaY) || deltaY === 0) return false;
  onIntent(deltaY);
  viewport.scrollTop += deltaY;
  return true;
}
