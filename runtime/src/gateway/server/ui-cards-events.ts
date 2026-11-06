/**
 * `ui.cards.changed { uiId, sessionKey, state, round, revision }`, from the
 * cards store's moves (`ui-cards/events.ts`) to the pages that have the card's
 * chat open (private-repo/1p/plans/ui-cards/, seam S6).
 *
 * A card changes without a new row in the chat: the agent patches it, resets
 * it or closes it with `ui_update`, the answer lands, the operator reopens it
 * from another tab, a dropped press is given back. Each move goes out as one
 * small frame so an open card reads `ui.cards.get` again instead of waiting for
 * a reload.
 *
 * TO THE CHAT'S OWN SUBSCRIBERS ONLY: the connections that called
 * `sessions.messages.subscribe` for the card's session, the same set
 * `session.message` goes to. The numbers only; what the card now shows is
 * `ui.cards.get`, read with the page's own scope (READ, as the guard in
 * `server-broadcast.ts` asks of this event). Not `dropIfSlow`: a dropped frame
 * leaves a card locked or stale until the page is reloaded.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { onUiCardsChanged } from "../../ui-cards/events.js";

export const UI_CARDS_CHANGED_EVENT = "ui.cards.changed";

export function wireUiCardsChangedEvents(params: {
  subscribersOf: (sessionKey: string) => ReadonlySet<string>;
  broadcastToConnIds: (event: string, payload: unknown, connIds: ReadonlySet<string>) => void;
}): () => void {
  return onUiCardsChanged((change) => {
    const connIds = params.subscribersOf(change.sessionKey);
    if (connIds.size === 0) {
      return;
    }
    params.broadcastToConnIds(UI_CARDS_CHANGED_EVENT, change, connIds);
  });
}
