import { useCallback, useEffect, useRef } from "react";

/**
 * Makes an in-app "navigable surface" (a preview pane, a file modal, ...)
 * respond to the browser Back/Forward buttons without changing the URL.
 *
 * The mechanism: each navigation pushes a same-URL history entry whose `state`
 * carries the item being shown. Because the pathname never changes, react-router
 * ignores these entries (no route re-render); only this hook's popstate listener
 * reacts. Back walks to the previous item, then closes the surface; Forward
 * replays because each entry carries its own item.
 *
 * We spread the existing `history.state` into every pushed entry so react-router's
 * own bookkeeping keys (`key`, `idx`, `usr`) are preserved and it stays in sync.
 *
 * @param key       Unique namespace for this surface's history state, so two
 *                  surfaces (e.g. preview pane + file modal) don't collide.
 * @param onRestore Show `item` WITHOUT recording history (a Back/Forward landed
 *                  on it).
 * @param onClose   Tear the surface down (Back stepped past the first item).
 */
export function useBrowserBackStack<T>({
  key,
  onRestore,
  onClose,
}: {
  key: string;
  onRestore: (item: T) => void;
  onClose: () => void;
}) {
  // How many history entries this surface currently owns (0 == closed).
  const depthRef = useRef(0);
  const onRestoreRef = useRef(onRestore);
  const onCloseRef = useRef(onClose);
  onRestoreRef.current = onRestore;
  onCloseRef.current = onClose;

  useEffect(() => {
    const handler = (e: PopStateEvent) => {
      const state = e.state as Record<string, unknown> | null;
      const entry = state?.[key] as { item: T; depth: number } | undefined;
      if (entry && entry.item != null) {
        depthRef.current = entry.depth;
        onRestoreRef.current(entry.item);
      } else if (depthRef.current > 0) {
        // Landed on an entry that predates this surface -> it's gone.
        depthRef.current = 0;
        onCloseRef.current();
      }
    };
    window.addEventListener("popstate", handler);
    return () => window.removeEventListener("popstate", handler);
  }, [key]);

  /** Record a navigation to `item` so Back returns to whatever preceded it. */
  const push = useCallback((item: T) => {
    const depth = depthRef.current + 1;
    depthRef.current = depth;
    const base = (window.history.state ?? {}) as Record<string, unknown>;
    window.history.pushState({ ...base, [key]: { item, depth } }, "");
  }, [key]);

  /**
   * Unwind every entry this surface pushed -- call when it's dismissed by a
   * means other than Back (an explicit close button / Escape), so the history
   * stack doesn't keep phantom entries that would re-open it on a later Back.
   */
  const reset = useCallback(() => {
    const depth = depthRef.current;
    depthRef.current = 0;
    if (depth > 0) window.history.go(-depth);
  }, []);

  return { push, reset };
}
