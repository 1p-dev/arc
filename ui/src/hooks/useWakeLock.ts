import { useCallback, useEffect, useRef } from "react";

/**
 * Requests a screen wake lock while `active` is true.
 * Uses the Screen Wake Lock API (supported in Safari 16.4+, Chrome, Edge).
 * Falls back gracefully -- if the API is unavailable, this is a no-op.
 */
export function useWakeLock(active: boolean) {
  const sentinelRef = useRef<WakeLockSentinel | null>(null);

  const request = useCallback(async () => {
    if (!("wakeLock" in navigator)) return;
    try {
      sentinelRef.current = await navigator.wakeLock.request("screen");
    } catch {
      // Permission denied or not supported -- nothing to do.
    }
  }, []);

  const release = useCallback(async () => {
    try {
      await sentinelRef.current?.release();
    } catch {
      // Already released.
    }
    sentinelRef.current = null;
  }, []);

  // Re-acquire the lock when the page regains visibility (Safari releases it
  // when the tab is backgrounded, but we want it back when the user returns).
  useEffect(() => {
    if (!active) return;

    const handleVisibility = () => {
      if (document.visibilityState === "visible" && !sentinelRef.current) {
        void request();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [active, request]);

  useEffect(() => {
    if (active) {
      void request();
    } else {
      void release();
    }
    return () => { void release(); };
  }, [active, request, release]);
}
