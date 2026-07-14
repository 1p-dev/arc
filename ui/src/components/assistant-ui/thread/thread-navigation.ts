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
