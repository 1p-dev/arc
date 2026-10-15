import type { CardRecord, CardState } from "./types.js";

/**
 * "A card moved", as an in-process event.
 *
 * Emitted by the one writer of a card's state, the store's `transition`
 * (`store.ts`), after every move it makes: a press taking the lock, the
 * answer landing, a dismiss, the operator's reopen, the agent's `ui_update`
 * (a patch, a reset, a close), a dropped press given back. The gateway turns
 * it into `ui.cards.changed` for the pages that have the card's chat open
 * (`gateway/server/ui-cards-events.ts`), so an open card reads `ui.cards.get`
 * again instead of waiting for a reload.
 *
 * It carries the numbers that say whether a page's copy is current and
 * nothing else: what the card now shows is the RPC's answer, read with the
 * reader's own scope.
 *
 * The same shape as `sessions/participant-events.ts`: a set of listeners, and
 * a listener that throws never stops the others or the writer.
 */

export type UiCardsChange = {
  uiId: string;
  sessionKey: string;
  state: CardState;
  round: number;
  revision: number;
};

type UiCardsListener = (change: UiCardsChange) => void;

const UI_CARDS_LISTENERS = new Set<UiCardsListener>();

export function onUiCardsChanged(listener: UiCardsListener): () => void {
  UI_CARDS_LISTENERS.add(listener);
  return () => {
    UI_CARDS_LISTENERS.delete(listener);
  };
}

/** The change a stored card describes. */
export function uiCardsChangeOf(
  card: Pick<CardRecord, "uiId" | "sessionKey" | "state" | "round" | "revision">,
): UiCardsChange {
  return {
    uiId: card.uiId,
    sessionKey: card.sessionKey,
    state: card.state,
    round: card.round,
    revision: card.revision,
  };
}

export function emitUiCardsChanged(change: UiCardsChange): void {
  if (!change.uiId || !change.sessionKey) {
    return;
  }
  const frozen = uiCardsChangeOf(change);
  for (const listener of UI_CARDS_LISTENERS) {
    try {
      listener({ ...frozen });
    } catch {
      /* ignore */
    }
  }
}
