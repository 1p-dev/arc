import { useEffect, useRef, useState, type RefObject } from "react";
import { rememberedHeightExact } from "@/components/ui-cards/chat/heights";

/**
 * Settle-then-reveal for the chat thread, extracted from Thread so the reveal
 * decision is unit-testable on its own, frame by frame, under fake timers (the
 * real Thread is tested with its geometry stubbed in thread-landing.test.tsx
 * and prepend-anchor.thread.test.tsx).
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
 *
 * A card in view that is still drawing is the other detected case. A card
 * this browser has not seen draw holds a 96 px place until its record and its
 * chunk are in, then grows to its height, and the follow keeps the bottom, so
 * everything above the card's foot moved: 552 px on 8885b3a2 at 1440 and
 * 653 px at 390, 91 ms to 1.0 s after the reveal, on every cold load (the
 * review of 2026-10-13). The settle holds while such a card is in view, and
 * settles afresh once it draws, for at most CARD_HOLD_CAP_MS past the moment
 * the thread would have shown, checked on every frame. Every other chat
 * reveals exactly as before.
 *
 * Only a place that will change holds (`placeWillChange`). A card this browser
 * has seen draw at this width holds its place at the height it drew at
 * (ui-cards/chat/heights.ts), so drawing moves nothing: on a warm reload of
 * 8885b3a2 the mount was 647.9 px at 1440 from the first frame, and holding
 * for it delayed the reveal by 333 ms to 1.5 s for no move at all (the review
 * of 2026-10-13). A card seen only at another width holds, as an unseen one
 * does: its place is a guess.
 *
 * The cap means a card slower than 1.5 s still moves the thread as it draws:
 * with its record held back 2.5 s, 552 px at 1440 and 653 px at 390, after the
 * reveal. The operator ruled the cap; the draw itself is ui-cards' to speed up.
 */
const HOLD_CAP_MS = 400;

/** The longest a card in view that is still drawing holds the reveal: the slowest measured draw (1.0 s, a cold dev load) with room to spare. */
const CARD_HOLD_CAP_MS = 1_500;

/**
 * A card still drawing: its mount holds the card's place and `[data-ui-cards="skeleton"]` lies over that place until
 * the record and the chunk are in (ui-cards/chat/UiCardEntry.tsx, private-repo/1p/plans/ui-cards/).
 */
const CARD_DRAWING = '[data-ui-cards="skeleton"]';
const CARD_MOUNT = '[data-ui-cards="mount"]';

/** A difference below this is layout rounding: Chrome lays out in 1/64 px, and heights.ts keeps heights to that step. */
const SAME_HEIGHT_PX = 0.5;

/**
 * Whether a card still drawing will change its place's height when it draws, read from the place its mount holds
 * now. The mount holds the placeholder's 96 px or the height this browser remembered the card drawing at, read once
 * as the mount first laid out (ui-cards/chat/UiCardEntry.tsx). That place is the mount's own box: the marker lies
 * over it out of the flow, and the mount draws nothing else until the card does. A place that is not the height the
 * store has for the card at the mount's width will change. That is the placeholder, and also a mount that read the
 * store before the card's height was written there (another tab, a second mount of the same card): a read of the
 * store alone took it for a remembered place while it still held 96 px (the review of 2026-10-13).
 *
 * A place is taken as the card's only when it is the height the card drew at this very width
 * (`rememberedHeightExact`). A card seen only at another width gets the nearest width's height as its reserve
 * (`rememberedHeight`, which the mount reads), and draws at its own: 21 px off on 8885b3a2, remembered at a mount
 * width of 720 and shown at 485, so every row on screen moved 21 px as the card drew 2.4 s after the reveal (the same
 * review). That reserve is a guess, so it holds like the placeholder.
 */
function placeWillChange(place: Element): boolean {
  const mount = place.closest<HTMLElement>(CARD_MOUNT);
  const uiId = mount?.dataset.uiId;
  if (!mount || !uiId) return true;
  const { width, height } = mount.getBoundingClientRect();
  const exact = rememberedHeightExact(uiId, width);
  return exact === null || Math.abs(height - exact) >= SAME_HEIGHT_PX;
}

/** Whether a card that is still drawing, at a place it will grow out of, intersects the viewport. */
export function cardDrawingInView(viewport: HTMLElement): boolean {
  const drawing = viewport.querySelectorAll(CARD_DRAWING);
  if (drawing.length === 0) return false;
  const { top, bottom } = viewport.getBoundingClientRect();
  for (const place of drawing) {
    const rect = place.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom && placeWillChange(place)) return true;
  }
  return false;
}

export function useThreadReveal({
  messageCount,
  hasContent = false,
  suppressAutoScroll,
  seededFromRevisitCache,
  viewportRef,
  holdReveal = false,
}: {
  messageCount: number;
  /** True when non-message content (an Inbox entry card before any reply) is ready to settle and pin at its end. */
  hasContent?: boolean;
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
  // When a card in view first held a reveal that was otherwise due; kept across
  // the settle's restarts for the same reason.
  const cardHoldStartRef = useRef<number | null>(null);
  const ready = messageCount > 0 || hasContent;

  useEffect(() => {
    if (threadRevealed || !ready) return;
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
      // A card hold that has had its time shows the thread at once. Checked on
      // every frame: a height that keeps changing (a streaming reply) restarts
      // the settle, and waiting for it to come due again overran the cap by
      // 0.4 s.
      if (cardHoldStartRef.current !== null && Date.now() - cardHoldStartRef.current >= CARD_HOLD_CAP_MS) {
        setThreadRevealed(true);
        return;
      }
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
      if (stableFrames >= 3 || Date.now() - settleStart > 450) {
        // A card in view still drawing: hold, and settle afresh once it has.
        if (cardDrawingInView(el)) {
          cardHoldStartRef.current ??= Date.now();
          if (Date.now() - cardHoldStartRef.current < CARD_HOLD_CAP_MS) {
            stableFrames = 0;
            lastH = -1;
            settleStart = Date.now();
            raf = requestAnimationFrame(tick);
            return;
          }
        }
        setThreadRevealed(true);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [messageCount, ready, threadRevealed, suppressAutoScroll, seededFromRevisitCache, viewportRef]);

  return threadRevealed;
}
