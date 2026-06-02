import { useEffect, useRef } from "react";

/**
 * Cadence for the always-on "usage" surfaces: the header provider chips
 * (Claude / ChatGPT / Ollama), the "/" command usage panel, and the
 * session-token fallback. Two minutes keeps the numbers feeling live during a
 * working session without hammering the gateway.
 *
 * Spam is bounded on two sides: this hook suspends polling while the tab is
 * hidden, and the underlying RPC caches (see `providerUsage.ts` /
 * `providerAccounts.ts`, ~30-60s TTL with in-flight dedup) coalesce
 * near-simultaneous refreshes from multiple consumers into a single call. So
 * the header chips and the open "/" panel polling together still cost one RPC
 * per window, not two.
 *
 * Deliberately NOT used for the Usage analytics page (`sessions.usage`): that
 * call reads every session transcript from disk and polling it has OOM'd the
 * gateway before (see `useHeaderStats`).
 */
export const USAGE_POLL_INTERVAL_MS = 120_000;

/**
 * Run `refetch` on an interval while `enabled` and the tab is visible, and once
 * immediately whenever the tab regains visibility after being hidden.
 *
 * The interval is torn down while the tab is hidden, so a backgrounded tab
 * never touches the gateway; on refocus we pull a fresh value at once so a tab
 * left open for hours shows current numbers rather than a stale snapshot.
 *
 * Initial load is the caller's responsibility (a mount/connect effect) -- this
 * hook only handles the recurring refresh, so it does not double-fetch on
 * mount.
 */
export function useVisiblePolling(
  refetch: () => void,
  enabled: boolean,
  intervalMs: number = USAGE_POLL_INTERVAL_MS,
): void {
  // Keep the latest refetch without restarting the interval each time the
  // caller's callback identity changes (it changes on every gw/status change).
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;

  useEffect(() => {
    if (!enabled) return;

    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      if (timer !== null) return;
      timer = setInterval(() => {
        if (document.visibilityState === "visible") refetchRef.current();
      }, intervalMs);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        refetchRef.current();
        start();
      } else {
        stop();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    if (document.visibilityState === "visible") start();

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [enabled, intervalMs]);
}
