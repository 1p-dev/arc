// Geometry helpers for the open progress log's scroll-to-top up-arrow button
// and its close-from-far-down return to the enclosing reply.

/** How far above the viewport top the panel's top must be before the up-arrow appears. */
export const PROGRESS_LOG_TOP_OUT_PX = 24;
/** Minimum visible slice of the panel below the viewport top so the button never clips at the top edge. */
export const PROGRESS_LOG_MIN_VISIBLE_PX = 72;
/** Minimum body height (rows only) before reserving the sticky arrow row at the panel's bottom. */
export const PROGRESS_LOG_MIN_LONG_PX = 280;
/** Breathing room above the panel (or reply) when scrolling to its top. */
export const PROGRESS_LOG_TOP_GAP_PX = 16;
/** Breathing room above the panel when the reply text above it is tall, keeping the footer toggle in view. */
export const PROGRESS_LOG_CLOSE_FOOTER_GAP_PX = 56;
/** Small tolerance before deciding the panel's top has scrolled above the viewport on close. */
const CLOSE_TOP_ABOVE_PX = 4;

export interface ProgressLogScrollMetrics {
  viewportTop: number;
  viewportHeight: number;
  panelTop: number;
  panelBottom: number;
  rowsHeight: number;
}

export interface ProgressLogScrollState {
  /** Reserve the in-flow sticky row below the last step so the up-arrow never covers the last row or shifts layout on scroll. */
  reserveArrowSlot: boolean;
  /** Show the up-arrow while the panel's top is out of view and enough of the panel stays visible. */
  showScrollTop: boolean;
}

export function deriveProgressLogScrollState(metrics: ProgressLogScrollMetrics): ProgressLogScrollState {
  const panelHeight = metrics.panelBottom - metrics.panelTop;
  const contentHeight = metrics.rowsHeight > 0 ? metrics.rowsHeight : panelHeight;
  const minLong =
    metrics.viewportHeight > 0
      ? Math.min(PROGRESS_LOG_MIN_LONG_PX, Math.round(metrics.viewportHeight * 0.55))
      : PROGRESS_LOG_MIN_LONG_PX;
  const reserveArrowSlot = contentHeight >= minLong;
  const topOutOfView = metrics.panelTop <= metrics.viewportTop - PROGRESS_LOG_TOP_OUT_PX;
  const enoughVisible = metrics.panelBottom >= metrics.viewportTop + PROGRESS_LOG_MIN_VISIBLE_PX;
  return {
    reserveArrowSlot,
    showScrollTop: reserveArrowSlot && topOutOfView && enoughVisible,
  };
}

export interface ProgressLogCloseScrollTarget {
  target: "message" | "panel";
  topGapPx: number;
}

/**
 * Where to leave the reader when closing an open steps panel from far down.
 * Returns null when the panel's top is already in view (no jump needed).
 */
export function deriveProgressLogCloseScrollTarget({
  panelTop,
  messageTop,
  viewportTop,
  viewportHeight,
}: {
  panelTop: number;
  messageTop: number | null;
  viewportTop: number;
  viewportHeight: number;
}): ProgressLogCloseScrollTarget | null {
  if (panelTop >= viewportTop - CLOSE_TOP_ABOVE_PX) return null;
  const maxReplyAbove = Math.max(240, Math.round(viewportHeight * 0.55));
  if (messageTop !== null && panelTop - messageTop <= maxReplyAbove) {
    return { target: "message", topGapPx: PROGRESS_LOG_TOP_GAP_PX };
  }
  return {
    target: "panel",
    topGapPx: messageTop !== null ? PROGRESS_LOG_CLOSE_FOOTER_GAP_PX : PROGRESS_LOG_TOP_GAP_PX,
  };
}
