import { useEffect, useState } from "react";

/**
 * `value` once it has stopped changing for `delayMs`. It starts at `initial` (by default the first value), so a
 * caller that mounts with something already typed can still wait for the pause before it acts on it.
 */
export function useDebouncedValue<T>(value: T, delayMs = 250, initial: T = value): T {
  const [settled, setSettled] = useState(initial);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}
