import { useEffect, useState } from "react";

/**
 * How long a load lasts before its loader may show (Frank, 2026-11-13: "never do that, always either use a 300ms
 * delay before showing a loader, or use skeleton"). A load that ends sooner shows no loader at all, so nothing
 * flickers; one that runs longer shows it from here. The rule is in dev-skills/ui-design.
 */
export const LOADER_DELAY_MS = 300;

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
