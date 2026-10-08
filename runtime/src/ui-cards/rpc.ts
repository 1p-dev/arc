import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayClient, GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { settleStalePendingPresses } from "./accept.js";
import { resolveCardsForReader } from "./media.js";
import type { UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";
import type { CardVaultTicketGrant } from "./vault-tickets.js";

/**
 * The read RPCs (seam S6): `ui.cards.get { uiId, sessionKey? }` and
 * `ui.cards.list { sessionKey }`, both READ scope. The UI fetches a card by
 * the id in the tool result; a row the table has lost, or one marked stale
 * by a transcript rewrite, is rebuilt from the transcript before it answers.
 *
 * A card that does not exist is an empty result (`card: null`), not a
 * refusal: the UI shows nothing where a card would be. A runtime that has not
 * installed the cards at all is a refusal, named.
 *
 * A card goes out as the store reads it (`CardRecord`): a card shown before
 * recipes carries `recipe: { name }` and nothing else for it, the old
 * reference the migration kept beside it being storage only (DECISIONS 60).
 * A card filled from a recipe (DECISIONS 68) goes out without its `recipe`:
 * the chat reads `recipe` as a card shown before recipes and heads and frames
 * such a card its own way (`ui/src/components/ui-cards/chat/head.ts` and
 * `frame.ts`), while a filled card is the recipe's components and draws as
 * that card sent as components does. `forTheChat` goes once the chat tells
 * the two apart by `recipe.filled`.
 */

/** A card as the chat receives it: a filled card without the recipe it came from (see the note above). */
export function forTheChat(card: CardRecord): CardRecord {
  if (!card.recipe?.filled) {
    return card;
  }
  const { recipe: _filledFrom, ...rest } = card;
  return rest;
}

export const UI_CARDS_GET_METHOD = "ui.cards.get";
export const UI_CARDS_LIST_METHOD = "ui.cards.list";

export type UiCardsReadRuntime = {
  store: UiInstancesStore;
  /** The session's cards as the transcript says, or null when it has no transcript any more. */
  rebuild: (sessionKey: string) => CardRecord[] | null;
  /** The vault field's capture tickets for an open card, for its owner only (lane vault-field); never stored, never in the transcript. */
  vaultTicketsFor?: (card: CardRecord, reader: { client: GatewayClient | null | undefined; sessionKey?: string }) => CardVaultTicketGrant[] | undefined;
};

export function createUiCardsHandlers(params: {
  runtime: () => UiCardsReadRuntime | null;
  now: () => number;
}): GatewayRequestHandlers {
  const refresh = (runtime: UiCardsReadRuntime, sessionKey: string): void => {
    const rebuilt = runtime.rebuild(sessionKey);
    if (rebuilt) {
      runtime.store.replaceSession(sessionKey, rebuilt);
    } else {
      runtime.store.deleteBySession(sessionKey);
    }
  };

  return {
    [UI_CARDS_GET_METHOD]: async ({ params: raw, respond, client }) => {
      const runtime = params.runtime();
      if (!runtime) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "UI cards are not installed on this runtime."));
        return;
      }
      const p = (raw ?? {}) as { uiId?: unknown; sessionKey?: unknown };
      const uiId = typeof p.uiId === "string" ? p.uiId.trim() : "";
      if (!uiId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "uiId is required"));
        return;
      }
      const sessionKey = typeof p.sessionKey === "string" && p.sessionKey.trim() ? p.sessionKey.trim() : undefined;
      settleStalePendingPresses({ store: runtime.store, now: params.now });
      let card = runtime.store.get(uiId);
      if (card && runtime.store.sessionIsStale(card.sessionKey)) {
        refresh(runtime, card.sessionKey);
        card = runtime.store.get(uiId);
      } else if (!card && sessionKey) {
        refresh(runtime, sessionKey);
        card = runtime.store.get(uiId);
      }
      // Media handles become URLs for this reader only; the stored card is unchanged (seam S10).
      const [readable] = card ? await resolveCardsForReader([forTheChat(card)], { deviceId: client?.connect.device?.id }) : [];
      const vaultTickets = readable ? runtime.vaultTicketsFor?.(readable, { client, sessionKey }) : undefined;
      respond(true, { card: readable ? (vaultTickets?.length ? { ...readable, vaultTickets } : readable) : null });
    },
    [UI_CARDS_LIST_METHOD]: async ({ params: raw, respond, client }) => {
      const runtime = params.runtime();
      if (!runtime) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "UI cards are not installed on this runtime."));
        return;
      }
      const p = (raw ?? {}) as { sessionKey?: unknown };
      const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
      if (!sessionKey) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "sessionKey is required"));
        return;
      }
      settleStalePendingPresses({ store: runtime.store, now: params.now });
      if (runtime.store.sessionIsStale(sessionKey)) {
        refresh(runtime, sessionKey);
      }
      const cards = await resolveCardsForReader(runtime.store.listBySession(sessionKey).map(forTheChat), {
        deviceId: client?.connect.device?.id,
      });
      respond(true, { cards });
    },
  };
}
