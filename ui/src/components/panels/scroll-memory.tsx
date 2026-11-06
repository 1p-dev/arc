import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * A tab's reading position, kept across a reload and across the flap's
 * collapse, which unmounts the tabs (private-repo/1p/plans/panels/ phase 2, B27). The panes
 * draw their own scrollers, so this watches from outside: the scroller with the
 * most to scroll is the page, its position is saved as a fraction (the same
 * place whatever the width), and it is put back once the content is tall
 * enough to hold it. A position is saved, never told to the agent.
 */

const RESTORE_WINDOW_MS = 4000;
const RESTORE_TICK_MS = 150;
const SAVE_AFTER_MS = 300;

function scrollRange(el: HTMLElement): number {
  return el.scrollHeight - el.clientHeight;
}

function scrollsVertically(el: HTMLElement): boolean {
  const overflowY = getComputedStyle(el).overflowY;
  return overflowY === "auto" || overflowY === "scroll";
}

/** The scroller with the most to scroll inside `root`: the page, not a code block's own. */
function mainScroller(root: HTMLElement): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestRange = 0;
  for (const el of root.querySelectorAll<HTMLElement>("*")) {
    const range = scrollRange(el);
    if (range > bestRange + 1 && scrollsVertically(el)) {
      best = el;
      bestRange = range;
    }
  }
  return best;
}

export function ScrollMemory({
  saved,
  onSave,
  children,
}: {
  /** The saved position, 0 to 1. */
  saved: number | undefined;
  onSave: (fraction: number) => void;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  // Read once: the position to come back to is the one saved when the tab was drawn.
  const [restoreTo] = useState(() => saved);
  const restoringRef = useRef(restoreTo !== undefined && restoreTo > 0);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !restoringRef.current || restoreTo === undefined) return;
    const started = Date.now();
    const timer = window.setInterval(() => {
      const scroller = mainScroller(root);
      const range = scroller ? scrollRange(scroller) : 0;
      if (scroller && range > 0) {
        scroller.scrollTop = Math.round(restoreTo * range);
        restoringRef.current = false;
        window.clearInterval(timer);
      } else if (Date.now() - started > RESTORE_WINDOW_MS) {
        restoringRef.current = false;
        window.clearInterval(timer);
      }
    }, RESTORE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [restoreTo]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let page: HTMLElement | null = null;
    let timer = 0;
    // Scroll does not bubble, so listen in the capture phase for every scroller inside.
    const onScroll = (event: Event) => {
      if (restoringRef.current) return;
      const el = event.target;
      if (!(el instanceof HTMLElement)) return;
      const range = scrollRange(el);
      if (range <= 0) return;
      // The page is the scroller with the most to scroll; a code block's own scroll is not the reading position.
      if (page !== el && (!page?.isConnected || range > scrollRange(page))) page = el;
      if (el !== page) return;
      const fraction = Math.round((el.scrollTop / range) * 1000) / 1000;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => onSaveRef.current(fraction), SAVE_AFTER_MS);
    };
    root.addEventListener("scroll", onScroll, true);
    return () => {
      root.removeEventListener("scroll", onScroll, true);
      window.clearTimeout(timer);
    };
  }, []);

  return (
    <div ref={rootRef} className="h-full">
      {children}
    </div>
  );
}
