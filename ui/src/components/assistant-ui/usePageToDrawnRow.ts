import { useEffect, useRef } from "react";

/** The wait before asking again after a page that brought nothing: it doubles from the first to the last. */
export const PAGE_RETRY_FIRST_MS = 1_000;
export const PAGE_RETRY_LAST_MS = 15_000;

/**
 * Pages back through a chat until a row draws.
 *
 * Older history loads as the person scrolls towards it, which needs something on screen to scroll. A chat whose loaded
 * rows all draw nothing (rows for the model alone, replies that failed before a word) has no such thing, so nothing
 * would ever ask for the rows before them and the chat stayed on its loading cover. While `needed`, this asks instead,
 * one page at a time: each page that lands changes `loadOlder` or `loadedRows`, and the next is asked for from there. It
 * ends when a row draws or the start of the history is reached, both of which make `needed` false.
 *
 * A page that brings nothing (the connection is down, the request failed) changes neither, so it is asked for again after
 * a wait, never at once.
 */
export function usePageToDrawnRow({
  needed,
  loadedRows,
  loadOlder,
}: {
  needed: boolean;
  loadedRows: number;
  /** Resolves true when it widened what is shown or fetched rows. */
  loadOlder: () => Promise<boolean>;
}): void {
  const retryMs = useRef(PAGE_RETRY_FIRST_MS);

  useEffect(() => {
    if (!needed) {
      retryMs.current = PAGE_RETRY_FIRST_MS;
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const page = async () => {
      const progressed = await loadOlder().catch(() => false);
      if (progressed) retryMs.current = PAGE_RETRY_FIRST_MS;
      if (!live || progressed) return;
      timer = setTimeout(() => void page(), retryMs.current);
      retryMs.current = Math.min(retryMs.current * 2, PAGE_RETRY_LAST_MS);
    };
    void page();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [needed, loadedRows, loadOlder]);
}
