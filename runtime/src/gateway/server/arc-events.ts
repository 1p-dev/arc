/**
 * `arc.changed`, from every journal write and every change to a session row
 * or a division the arc tree shows (`arc-live/events.ts`), to every operator
 * page.
 *
 * WHO HEARS IT. Every operator connection that may read (the READ guard in
 * `server-broadcast.ts`), which is the scope of `arc.tree`, `arc.waiting` and
 * `journal.query`, the reads a page refreshes from it; node connections never.
 * Dropped for a slow socket rather than queued: a page that misses one reads
 * again on the next.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { ARC_CHANGED_EVENT, onArcChanged } from "../../arc-live/events.js";

export function wireArcChangedEvents(params: {
  broadcast: (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;
}): () => void {
  return onArcChanged((change) => {
    params.broadcast(ARC_CHANGED_EVENT, change, { dropIfSlow: true });
  });
}
