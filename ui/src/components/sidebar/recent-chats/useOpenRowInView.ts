import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** The folders and the open chat's team may arrive a moment after the rows and push the open row down again. */
export const OPEN_ROW_SETTLE_MS = 1_500;
/** The day heading that sticks to the list's top covers this much of it. */
const STICKY_HEADING_PX = 40;

const OPEN_ROW = '[data-sidebar-navigation-current="true"]';

/**
 * Brings the open chat's row into view when the list first appears, if it is among the rows drawn. Once only: from
 * `OPEN_ROW_SETTLE_MS` after the first rows, or as soon as the person touches the list or opens another chat, it never
 * scrolls again. It runs before each paint, so the list is never seen at its old place first.
 */
export function useOpenRowInView({
  scrollRef,
  loading,
  openKey,
  onScrolled,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  loading: boolean;
  openKey: string | null | undefined;
  /** Told the new scroll position, for whoever keeps the list's place. */
  onScrolled: (top: number) => void;
}): void {
  const done = useRef(false);
  const firstKey = useRef(openKey);
  const loadedAt = useRef<number | null>(null);

  useEffect(() => {
    const stop = (event: Event) => {
      const list = scrollRef.current?.closest("[data-sidebar-chat-list]") ?? scrollRef.current?.parentElement;
      if (event.target instanceof Node && list?.contains(event.target)) done.current = true;
    };
    // A pointer that moves over the list may be about to press a row; before the rows are there it can't be.
    const stopOnceLoaded = (event: Event) => {
      if (loadedAt.current !== null) stop(event);
    };
    const kinds = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    kinds.forEach((kind) => window.addEventListener(kind, stop, { capture: true, passive: true }));
    window.addEventListener("pointermove", stopOnceLoaded, { capture: true, passive: true });
    return () => {
      kinds.forEach((kind) => window.removeEventListener(kind, stop, { capture: true }));
      window.removeEventListener("pointermove", stopOnceLoaded, { capture: true });
    };
  }, [scrollRef]);

  useLayoutEffect(() => {
    if (done.current) return;
    firstKey.current ??= openKey;
    if (!loading) loadedAt.current ??= performance.now();
    const settled = loadedAt.current !== null && performance.now() - loadedAt.current > OPEN_ROW_SETTLE_MS;
    if (settled || openKey !== firstKey.current || (!openKey && !loading)) {
      done.current = true;
      return;
    }
    const list = scrollRef.current;
    const row = list?.querySelector<HTMLElement>(OPEN_ROW);
    if (!list || !row) return;
    const box = list.getBoundingClientRect();
    const at = row.getBoundingClientRect();
    const stickyTopEl = list.querySelector<HTMLElement>("[data-sidebar-list-top]");
    const stickyTopPx = stickyTopEl && getComputedStyle(stickyTopEl).position === "sticky"
      ? stickyTopEl.getBoundingClientRect().height
      : 0;
    if (at.top >= box.top + stickyTopPx + STICKY_HEADING_PX && at.bottom <= box.bottom) return;
    list.scrollTop += at.top + at.height / 2 - (box.top + box.height / 2);
    onScrolled(list.scrollTop);
  });
}
