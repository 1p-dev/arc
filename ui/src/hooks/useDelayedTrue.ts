import { useEffect, useState } from "react";

/**
 * True only once `value` has stayed true for `delayMs`; flips back to false
 * the instant `value` does. Use to gate a loading skeleton so a fast
 * response never flashes it -- a request that resolves in under `delayMs`
 * looks instant instead of blinking.
 */
export function useDelayedTrue(value: boolean, delayMs = 200): boolean {
  const [delayed, setDelayed] = useState(false);

  useEffect(() => {
    if (!value) {
      setDelayed(false);
      return;
    }
    const id = setTimeout(() => setDelayed(true), delayMs);
    return () => clearTimeout(id);
  }, [value, delayMs]);

  return value && delayed;
}
