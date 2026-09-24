import { useEffect, useState } from "react";

/** setTimeout's ceiling; a longer delay fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Re-render once when a deadline passes. A timed state such as an Engram
 * pause lapses without any event from the runtime, so a surface that shows
 * one arms a single timer on the nearest deadline instead of polling.
 */
export function useRerenderAt(deadline: number | null): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (deadline === null) return;
    const delay = Math.min(Math.max(0, deadline - Date.now()) + 250, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => setTick((tick) => tick + 1), delay);
    return () => clearTimeout(timer);
  }, [deadline]);
}
