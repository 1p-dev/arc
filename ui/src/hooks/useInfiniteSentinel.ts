import { useEffect } from "react";

/**
 * Endless scroll primitive. Fires `onVisible` whenever `sentinelRef` scrolls
 * into view within the `rootRef` scroll container, or the viewport when the
 * root is null (with a 300px pre-load margin). Callers must guard their fetch
 * so overlapping visibility events don't kick off duplicate loads for the
 * same offset. Re-arms whenever
 * `enabled` or `onVisible` change; pass a stable `onVisible` (useCallback).
 */
export function useInfiniteSentinel(
  sentinelRef: React.RefObject<HTMLElement>,
  rootRef: React.RefObject<HTMLElement> | null,
  onVisible: () => void,
  enabled: boolean,
): void {
  useEffect(() => {
    if (!enabled) return;
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onVisible();
      },
      { root: rootRef?.current ?? null, rootMargin: "300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [sentinelRef, rootRef, onVisible, enabled]);
}
