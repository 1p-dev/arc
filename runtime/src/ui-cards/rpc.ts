import { getAppCredentialStore } from "../apps/app-credential.js";
import { appConnectionOf } from "../apps/permissions/index.js";
import { isPlatformCallerOwnedSessionKey } from "../gateway/platform-caller-session.js";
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
 * A card goes out as the store reads it (`CardRecord`), with its `recipe`
 * when it has one. The chat reads no card by its recipe: it heads and frames
 * every card by its components (DECISIONS 76).
 */

export const UI_CARDS_GET_METHOD = "ui.cards.get";
export const UI_CARDS_LIST_METHOD = "ui.cards.list";

export type UiCardsReadRuntime = {
  store: UiInstancesStore;
  /** The session's cards as the transcript says, or null when it has no transcript any more. */
  rebuild: (sessionKey: string) => Promise<CardRecord[] | null> | CardRecord[] | null;
  /** The vault field's capture tickets for an open card, for its owner only (lane vault-field); never stored, never in the transcript. */
  vaultTicketsFor?: (
    card: CardRecord,
    reader: { client: GatewayClient | null | undefined; sessionKey?: string },
  ) => CardVaultTicketGrant[] | undefined;
  /** True for a card whose chat takes no secret (`secret-chats.ts`): its vault fields take no value, and the view says so. */
  secretsRefused?: (card: CardRecord) => boolean;
  /** True for a card whose answer waits in the chat's queue (`queued-presses.ts`): the view says so. */
  answerWaits?: (card: CardRecord) => boolean;
  /** The workspace a card's list of files is in (`file-chips-workspace.ts`), so the chat can open a file beside it; null when it offers none. */
  filesWorkspace?: (card: CardRecord) => Promise<string | null> | string | null;
};

/** The workspace a card's files are in, for this read; a lookup that fails leaves the chips unopenable, never the read failed. */
async function readFilesWorkspace(runtime: UiCardsReadRuntime, card: CardRecord): Promise<string | null> {
  try {
    return (await runtime.filesWorkspace?.(card)) ?? null;
  } catch {
    return null;
  }
}

export function createUiCardsHandlers(params: {
  runtime: () => UiCardsReadRuntime | null;
  now: () => number;
}): GatewayRequestHandlers {
  const rebuildSession = async (runtime: UiCardsReadRuntime, sessionKey: string): Promise<void> => {
    const rebuilt = await runtime.rebuild(sessionKey);
    if (rebuilt) {
      runtime.store.replaceSession(sessionKey, rebuilt);
    } else {
      runtime.store.deleteBySession(sessionKey);
    }
  };
  // A chat with several cards asks for each of them at once: they share one read of its transcript.
  const rebuilding = new Map<string, Promise<void>>();
  const refresh = (runtime: UiCardsReadRuntime, sessionKey: string): Promise<void> => {
    const running = rebuilding.get(sessionKey);
    if (running) {
      return running;
    }
    const started = rebuildSession(runtime, sessionKey).finally(() => rebuilding.delete(sessionKey));
    rebuilding.set(sessionKey, started);
    return started;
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
      const softwareCaller = client?.internal?.platformCaller;
      settleStalePendingPresses({ store: runtime.store, now: params.now });
      let card = runtime.store.get(uiId);
      if (card && softwareCaller && !isPlatformCallerOwnedSessionKey(softwareCaller.actor, card.sessionKey)) {
        card = null;
      }
      if (card && runtime.store.sessionIsStale(card.sessionKey)) {
        await refresh(runtime, card.sessionKey);
        card = runtime.store.get(uiId);
      } else if (!card && sessionKey) {
        await refresh(runtime, sessionKey);
        card = runtime.store.get(uiId);
      }
      if (card && softwareCaller && !isPlatformCallerOwnedSessionKey(softwareCaller.actor, card.sessionKey)) {
        card = null;
      }
      // Media handles become URLs for this reader only; the stored card is unchanged (seam S10).
      const app = appConnectionOf(client);
      const readerDeviceId =
        client?.connect.device?.id ?? (app ? getAppCredentialStore().get(app.credential)?.mintedByDeviceId : undefined);
      const [readable] = card ? await resolveCardsForReader([card], { deviceId: readerDeviceId }) : [];
      const vaultTickets = readable ? runtime.vaultTicketsFor?.(readable, { client, sessionKey }) : undefined;
      const secretsRefused = readable ? runtime.secretsRefused?.(readable) === true : false;
      const answerWaits = readable ? runtime.answerWaits?.(readable) === true : false;
      const filesWorkspaceId = readable ? await readFilesWorkspace(runtime, readable) : null;
      respond(true, {
        card: readable
          ? {
              ...readable,
              ...(vaultTickets?.length ? { vaultTickets } : {}),
              ...(secretsRefused ? { secretsRefused: true } : {}),
              ...(answerWaits ? { answerWaits: true } : {}),
              ...(filesWorkspaceId ? { filesWorkspaceId } : {}),
            }
          : null,
      });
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
        await refresh(runtime, sessionKey);
      }
      const cards = await resolveCardsForReader(runtime.store.listBySession(sessionKey), {
        deviceId: client?.connect.device?.id,
      });
      respond(true, { cards });
    },
  };
}
