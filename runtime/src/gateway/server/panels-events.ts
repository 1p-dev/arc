/**
 * `panels.changed { sessionKey, rev }`, from the panels service's writes
 * (`panels/events.ts`) to the pages that have the chat open (private-repo/1p/plans/panels/).
 *
 * The agent opens a tab, the person closes one on another device, a view is
 * saved: each write goes out as one small frame so every open page reads
 * `panels.get` again. Before this, the pane opened only from a live tool event
 * the page happened to catch, and a device that missed it never saw the pane.
 *
 * TO THE CHAT'S OWN SUBSCRIBERS ONLY, as `ui.cards.changed` is: the
 * connections that called `sessions.messages.subscribe` for the session. The
 * numbers only; what the tabs are is `panels.get`, read with the page's own
 * scope (READ, as the guard in `server-broadcast.ts` asks of this event).
 */

import { onPanelsChanged } from "../../panels/events.js";

export const PANELS_CHANGED_EVENT = "panels.changed";

export function wirePanelsChangedEvents(params: {
  subscribersOf: (sessionKey: string) => ReadonlySet<string>;
  broadcastToConnIds: (event: string, payload: unknown, connIds: ReadonlySet<string>) => void;
}): () => void {
  return onPanelsChanged((change) => {
    const connIds = params.subscribersOf(change.sessionKey);
    if (connIds.size === 0) {
      return;
    }
    params.broadcastToConnIds(PANELS_CHANGED_EVENT, change, connIds);
  });
}
