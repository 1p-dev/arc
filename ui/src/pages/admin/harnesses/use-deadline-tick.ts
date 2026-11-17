import { useEffect, useState } from "react";

/** A setTimeout's longest delay; a cooldown further off is re-armed by the page's own reads long before. */
const LONGEST_MS = 2 ** 31 - 1;

/**
 * Re-renders once, just after `deadline` (an instant on the runtime's clock), and calls `onDeadline` so the page reads
 * again. A cooldown and a wait end by the clock with no event, so a page that says "Cooling 3m" must not go on saying it
 * (ui-design, timed states expire by derivation): one timer on the nearest deadline, never a poll.
 */
export function useDeadlineTick(deadline: number | null, skewMs: number, onDeadline: () => void): void {
  const [, bump] = useState(0);
  useEffect(() => {
    if (deadline === null) return;
    const delay = Math.min(Math.max(deadline - (Date.now() + skewMs), 0) + 500, LONGEST_MS);
    const id = window.setTimeout(() => {
      bump((n) => n + 1);
      onDeadline();
    }, delay);
    return () => window.clearTimeout(id);
    // `onDeadline` is the caller's reload, whose identity changes with the connection: the timer is for the deadline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deadline, skewMs]);
}
