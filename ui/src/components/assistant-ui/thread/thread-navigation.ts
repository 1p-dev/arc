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
}

/** Returns the latest assistant reply only when no newer user turn supersedes
 * it. Trailing system notices belong to the surrounding turn and are skipped. */
export function findCurrentAssistantReplyId(
  messages: readonly ThreadNavigationMessage[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return null;
    if (message?.role === "assistant") return message.id;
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
