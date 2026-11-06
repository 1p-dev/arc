/**
 * `shares.changed { shareId?, sessionKey?, rev }`, from the sharing service's
 * writes to every operator page (private-repo/1p/plans/shared-documents/ D30).
 *
 * WHO HEARS IT. Every operator connection that may read shares (the READ guard
 * in `server-broadcast.ts`): a share is drawn on its chat's header and on the
 * admin Sharing page, so there is no narrower set to send it to. Ids and
 * numbers only; each page reads `shares.list` or `shares.get` again with its
 * own scope, and drops a frame whose `rev` is older than one it applied.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { onSharesChanged } from "../../sharing/events.js";
import { SHARES_CHANGED_EVENT } from "../../sharing/types.js";

export function wireSharesChangedEvents(params: { broadcast: (event: string, payload: unknown) => void }): () => void {
  return onSharesChanged((change) => {
    params.broadcast(SHARES_CHANGED_EVENT, change);
  });
}
