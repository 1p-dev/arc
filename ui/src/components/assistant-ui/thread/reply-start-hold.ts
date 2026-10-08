/**
 * A tall block keeps the reply's start in view (planning/ui-cards/lanes/thread-2.md, fault 2).
 *
 * The thread follows the bottom while a reply streams (Thread.tsx, the streaming follow). A card arrives as a
 * 96 px placeholder and grows to its full height in one frame when its record is drawn; on the live hotels check
 * that was 3,795 px, and following the bottom put the person on the card's last line with the reply's start
 * 3,500 px above. A block marked with `HOLD_REPLY_START` (the card mount, ui-cards/chat/UiCardEntry.tsx) that
 * grows so far that following the bottom would carry the start the person is reading off the top of the view
 * holds the view instead: nothing moves, so the reply's first line (or the block's head, when the block opens
 * the reply or the reply's start had already scrolled away) stays where it was. The thread then stops following,
 * as if the person had scrolled up; its "New messages" pill and the "Start of reply" pill take over, and reaching
 * the bottom follows again. A block that still leaves the start in view after the pin is followed as before.
 *
 * Read in the thread's content `ResizeObserver` callback, after layout and before paint, while `scrollTop` is
 * still where the last frame painted it (the viewport has `overflow-anchor: none`), so "where it was" is simply
 * not moving. Geometry only, no layout animation, nothing at idle.
 */

/** The attribute a block carries when its growth must not drag the reply's start out of view. */
export const HOLD_REPLY_START = "data-hold-reply-start";

const SELECTOR = `[${HOLD_REPLY_START}]`;

/** Growth below a pixel is rounding, not a block arriving. */
const GROWTH_PX = 1;

export type BlockGrowthTracker = {
  /** The held block in `reply` that grew most since the last call, if any; every block's height is recorded. */
  grown(reply: HTMLElement | null): HTMLElement | null;
};

/**
 * Remembers each held block's height between the thread's resize callbacks. A block seen for the first time
 * has not grown (a card already drawn, or one mounting at its place's height); only a change from a height
 * this page saw counts.
 */
export function createBlockGrowthTracker(): BlockGrowthTracker {
  const heights = new WeakMap<Element, number>();
  return {
    grown(reply) {
      if (!reply) return null;
      let grownMost: HTMLElement | null = null;
      let most = GROWTH_PX;
      for (const block of reply.querySelectorAll<HTMLElement>(SELECTOR)) {
        const height = block.getBoundingClientRect().height;
        const last = heights.get(block);
        heights.set(block, height);
        if (last !== undefined && height - last > most) {
          most = height - last;
          grownMost = block;
        }
      }
      return grownMost;
    },
  };
}

/**
 * Whether following the bottom now would carry the start the person is reading off the top of the view: the
 * reply's first line while it is in view, else the grown block's head while that is.
 */
export function holdsReplyStart(viewport: HTMLElement, reply: HTMLElement, block: HTMLElement): boolean {
  const followBy = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  if (followBy <= 0) return false;
  const top = viewport.getBoundingClientRect().top;
  const bottom = top + viewport.clientHeight;
  const inView = (y: number) => y >= top && y < bottom;
  const replyTop = reply.getBoundingClientRect().top;
  const blockTop = block.getBoundingClientRect().top;
  const start = inView(replyTop) ? replyTop : inView(blockTop) ? blockTop : null;
  return start !== null && start - followBy < top;
}

/**
 * The thread's side of a hold asked from inside a card (`lib/keep-in-place.ts`): a tab switch keeps its track on
 * screen, and the thread must not undo that.
 *
 * `createFollowSkip`: the follow-to-bottom leaves one frame alone. The skip is set in the switch's layout effect
 * and taken by the content `ResizeObserver` callback of the frame that paints the switch; if no resize comes (two
 * panels of one height) it lapses two frames later, so it can never swallow a later, unrelated resize.
 */
export function createFollowSkip(): { set(): void; take(): boolean } {
  let skip = false;
  let generation = 0;
  return {
    set() {
      skip = true;
      const mine = ++generation;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (generation === mine) skip = false;
        }),
      );
    },
    take() {
      const was = skip;
      skip = false;
      return was;
    },
  };
}

/**
 * `createBottomSpacer`: room under the last message, for a card that is last and switched to a shorter panel. The
 * scroll range shrank by the difference, so the bottom edge rose and everything above would fall; the spacer keeps
 * the range, so nothing on screen moves. It never moves what is on screen when it goes: a scroll trims away the
 * part of it below the view (the person's own scroll up removes it as it leaves, and at the bottom it stays until
 * there is something to show there), and the next message removes it.
 */
export function createBottomSpacer(spacer: HTMLElement): { extend(px: number): void; trim(viewport: HTMLElement): void; collapse(): void; height(): number } {
  let height = 0;
  const set = (px: number) => {
    height = Math.max(0, Math.round(px));
    spacer.style.height = height > 0 ? `${height}px` : "";
  };
  return {
    extend(px) {
      set(height + px);
    },
    trim(viewport) {
      if (height === 0) return;
      const visible = viewport.getBoundingClientRect().bottom - spacer.getBoundingClientRect().top;
      if (visible < height) set(Math.max(0, visible));
    },
    collapse() {
      if (height > 0) set(0);
    },
    height: () => height,
  };
}
