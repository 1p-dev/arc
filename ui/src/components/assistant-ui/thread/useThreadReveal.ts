import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * Settle-then-reveal for the chat thread, extracted from Thread so the reveal
 * decision is unit-testable (Thread itself has no test harness -- it sits on
 * the assistant-ui primitive stack).
 *
 * Once content first appears, keep the thread hidden (opacity-0) and pinned to
 * the bottom until its height stops changing, then fade it in. This hides the
 * load-time scroll/height churn -- late content growth (images, markdown, the
 * compaction summary) re-pinning the bottom, and the dev-only StrictMode
 * double seed/fetch -- so the operator never sees the "shows an earlier part,
 * then jumps to the end" flash or the scrollbar jumping.
 *
 * Two fast paths reveal without the heuristic:
 * - A scroll target (search deep-link) reveals immediately without
 *   force-pinning, so it doesn't fight the scroll-to-message.
 * - A revisit-cache seed is the exact rows rendered moments ago, so there is
 *   no load churn to hide: pin the bottom once and reveal on the next frame.
 *   Waiting out the stable-height loop instead reads as ~half a second of
 *   overlay, because the atomic open's arrival mid-settle resets the counter.
 *
 * `holdReveal` is for one detected case only: the opening page does not fill
 * the view and the server says older history exists, so the screen would show
 * a chat with its start missing and have it pop in a moment later. The caller
 * sets it while that one older page is in flight; the settle restarts once it
 * lands, and the hold never lasts past HOLD_CAP_MS (the operator, 2026-10-13:
 * show once everything in view is in place, cap only the detected case).
 * Every other chat reveals exactly as before.
 */
const HOLD_CAP_MS = 400;

export function useThreadReveal({
  messageCount,
  suppressAutoScroll,
  seededFromRevisitCache,
  viewportRef,
  holdReveal = false,
}: {
  messageCount: number;
  suppressAutoScroll: boolean;
  seededFromRevisitCache: boolean;
  viewportRef: RefObject<HTMLElement | null>;
  holdReveal?: boolean;
}): boolean {
  const [threadRevealed, setThreadRevealed] = useState(false);
  const holdRef = useRef(holdReveal);
  holdRef.current = holdReveal;
  // The cap runs from when the hold began, not from the settle's latest
  // restart: the settle restarts whenever the message count moves, which a
  // hold's own page does, so a per-run start would let the hold outlive it.
  const holdStartRef = useRef<number | null>(null);
  if (holdReveal && holdStartRef.current === null) holdStartRef.current = Date.now();
  if (!holdReveal) holdStartRef.current = null;

  useEffect(() => {
    if (threadRevealed || messageCount === 0) return;
    if (suppressAutoScroll) { setThreadRevealed(true); return; }
    if (seededFromRevisitCache) {
      const el = viewportRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      setThreadRevealed(true);
      return;
    }
    let raf = 0;
    let stableFrames = 0;
    let lastH = -1;
    const start = Date.now();
    let settleStart = start;
    const tick = () => {
      const el = viewportRef.current;
      if (!el) { setThreadRevealed(true); return; }
      el.scrollTop = el.scrollHeight; // hold at the bottom while settling
      // The detected short-chat case: the start's page is in flight. Keep
      // holding, and settle afresh once it lands so its prepend stays hidden.
      if (holdRef.current && Date.now() - (holdStartRef.current ?? start) < HOLD_CAP_MS) {
        stableFrames = 0;
        lastH = -1;
        settleStart = Date.now();
        raf = requestAnimationFrame(tick);
        return;
      }
      const h = el.scrollHeight;
      if (h === lastH) stableFrames += 1;
      else { stableFrames = 0; lastH = h; }
      // Reveal once height has held for a few frames, or after a safety cap so
      // a never-quiet thread (e.g. actively streaming) still shows promptly.
      if (stableFrames >= 3 || Date.now() - settleStart > 450) { setThreadRevealed(true); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [messageCount, threadRevealed, suppressAutoScroll, seededFromRevisitCache, viewportRef]);

  return threadRevealed;
}
