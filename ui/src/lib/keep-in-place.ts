/**
 * Keeping a point on screen through a change of the content around it (private-repo/1p/plans/ui-cards/): a tab
 * switch in a card swaps a panel of one height for a panel of another, and nothing above or below the card may
 * move on screen because of it.
 *
 * The component reads its anchor's top before the change and calls `keepInPlace` after it, in a layout effect, so
 * the correction lands in the same frame as the change. A scroller that runs its own follow (the chat thread
 * pinning to its bottom, `components/assistant-ui/thread/reply-start-hold.ts`) registers a hold here: it skips
 * that frame's follow, and when the scroller cannot move far enough because its range shrank under the anchor
 * (the card is last and the new panel is shorter, so the bottom rose), it adds the missing height as room under
 * its last message. In any other scroller the anchor is moved back as far as the range allows.
 *
 * Lives in `lib/` because the card components may import nothing from the app but `lib/`
 * (`components/ui-cards/components/import-discipline.test.ts`), and the thread imports it too.
 */

export type ScrollerHold = {
  /** The scroller's own follow leaves the next frame alone. */
  skipFollow(): void;
  /** Adds `px` of room under the last thing in the scroller, so its range can hold the anchor. */
  extendBottom(px: number): void;
  /** Marks a scrollTop this hold wrote as the scroller's own, so its scroll event does not re-arm follow or replace the reader anchor. */
  markOwnScroll?(top: number): void;
};

const holds = new WeakMap<Element, ScrollerHold>();

/** Registers the hold a scroller offers; returns the removal. */
export function registerScrollerHold(scroller: Element, hold: ScrollerHold): () => void {
  holds.set(scroller, hold);
  return () => {
    if (holds.get(scroller) === hold) holds.delete(scroller);
  };
}

/** The element that scrolls `node`: the nearest ancestor whose overflow scrolls, else the page. */
export function scrollerOf(node: Element): HTMLElement | null {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const overflow = getComputedStyle(element).overflowY;
    if (overflow === "auto" || overflow === "scroll" || overflow === "overlay") return element;
  }
  return (document.scrollingElement as HTMLElement | null) ?? null;
}

/** Below half a pixel a move is rounding, not a change. */
const MOVED_PX = 0.5;

/**
 * Puts `anchor` back where it was on screen: `before` is its top in the viewport, read before the change. Call it
 * after the change, in a layout effect, so the correction is painted with it.
 *
 * Pass `{ extendBottom: false }` when the collapsing block is tall enough that adding a bottom spacer could push the
 * reader's messages off the top and leave an empty viewport: the scroller then holds the anchor only within its real
 * scroll range while still skipping follow and marking its own scroll.
 */
export function keepInPlace(
  anchor: Element,
  before: number,
  options: { extendBottom?: boolean } = {},
): void {
  const { extendBottom = true } = options;
  const scroller = scrollerOf(anchor);
  if (!scroller) return;
  const hold = holds.get(scroller);
  hold?.skipFollow();
  const moved = anchor.getBoundingClientRect().top - before;
  if (Math.abs(moved) < MOVED_PX) {
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2) {
      hold?.markOwnScroll?.(scroller.scrollTop);
    }
    return;
  }
  const from = scroller.scrollTop;
  scroller.scrollTop = from + moved;
  const missing = moved - (scroller.scrollTop - from);
  if (extendBottom && missing > MOVED_PX && hold) {
    hold.extendBottom(missing);
    scroller.scrollTop = from + moved;
  }
  hold?.markOwnScroll?.(scroller.scrollTop);
}
