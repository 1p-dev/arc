import type { DatabaseSync } from "node:sqlite";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { deliverPassiveSystemEntry } from "../agents/session-input/passive-entry.js";
import { findRecordedSessionInputOutcome } from "../agents/session-input/store.js";
import { createUiTools, type UiToolContext, type UiTool } from "../agents/tools/ui-show.js";
import { operatorScopesSatisfy, WRITE_SCOPE } from "../gateway/method-scopes.js";
import { isOperatorChatConnection } from "../gateway/operator-chat-connection.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { resolveTranscriptPath } from "../gateway/server-methods/chat-transcript-append.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { setCardOwnerLookup } from "../panels/card-owner.js";
import { getPanelsService } from "../panels/service.js";
import { fitPanelTitle } from "../panels/state.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  type AcceptUiResponseInput,
  type AcceptUiResponseResult,
  createUiResponseAcceptor,
  normalizeUiResponse,
  type UiResponseAcceptance,
  type UiResponseAcceptor,
  type UiResponseRefusal,
} from "./accept.js";
import type { CardBuildDeps } from "./build.js";
import { CARD_EDITS_RETENTION_MS, createCardEditsStore } from "./card-edits-store.js";
import { type CardEditNotice, type CardEditsService, composeCardEditNotice, createCardEdits } from "./card-edits.js";
import { CARD_DELIVERY_RETENTION_MS, type CardChannels, createCardChannels } from "./channels/channels.js";
import { createUiCardDeliveriesStore } from "./channels/deliveries.js";
import { emitUiCardsChanged, uiCardsChangeOf } from "./events.js";
import { setAcceptedPressKeyLookup } from "./press-keys.js";
import { createQueuedPresses, type QueuedPresses } from "./queued-presses.js";
import { rebuildSessionCards } from "./rebuild.js";
import { createUiCardsHandlers } from "./rpc.js";
import { createUiCardsSaveHandlers } from "./save-rpc.js";
import { cardHasInteractiveInputs } from "./spec-fields.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import { readCurrentTranscriptEntries } from "./transcript-entries.js";
import type { CardRecord } from "./types.js";
import { describeUndeliveredPress } from "./undelivered-press.js";
import { type CardVault, type CardVaultDeps, createCardVault } from "./vault-promote.js";
import type { CardVaultTicketGrant } from "./vault-tickets.js";
import { ensureUiCardsTranscriptWatch } from "./watch.js";

// Its owner is the gateway's connection module, so the operator inbox reads the same rule (T-7c41d2e9a8b3).
export { isOperatorChatConnection };

export type {
  AcceptUiResponseResult,
  UiResponseAcceptance,
  UiResponseRefusal,
  UiResponseRefusalReason,
} from "./accept.js";
export { neutraliseUiResponseMarkersForModel } from "./model-context.js";
export { readTranscriptEntries } from "./transcript-entries.js";
export type { CardRecord, CardSpec, CardState, UiResponse } from "./types.js";

/**
 * The wiring manifest for UI cards, stage 1 (lane cards-doors). Everything
 * boot has to call is here, in one place:
 *
 * - `installUiCards({ validate, limits, catalogue, schemas })` once, after
 *   the migrations and before tools and RPCs: it opens the store over
 *   1p.db, builds the tool factories and the acceptor, and subscribes the
 *   answer watcher. The collaborators are the canon catalogue's (seam S1).
 * - `uiCardsHandlers`: the two read RPCs, to spread into the core handlers.
 * - the returned `tools.uiShow(ctx)` and `tools.uiUpdate(ctx)`, to register
 *   as per-run tools in the communication group.
 * - `neutraliseUiResponseMarkersForModel(messages)`, to call where history
 *   becomes model context.
 *
 * The two doors (`agent`, `chat.send`) call `acceptUiResponseAtDoor`, which
 * refuses by name until the install has happened.
 *
 * Every move the store makes is published on the in-process bus
 * (`events.ts`), which the gateway turns into `ui.cards.changed` for the
 * pages that have the card's chat open.
 */

export type UiCardsInstall = Omit<CardBuildDeps, "resolveProjectId"> & {
  resolveProjectId?: CardBuildDeps["resolveProjectId"];
  now?: () => number;
  /** Test seam: the database to open the store on. Defaults to 1p.db. */
  db?: DatabaseSync;
  /** The vault field's collaborators (lane vault-field): tickets, their TTL and the hardened save. Without them a press carrying a secret is refused. */
  vault?: CardVaultDeps;
  /** The workspace a card's list of files is in (`file-chips-workspace.ts`). Without it the chips open nothing. */
  filesWorkspace?: (card: CardRecord) => Promise<string | null>;
};

export type UiCardsRuntime = {
  store: UiInstancesStore;
  accept: UiResponseAcceptor;
  /** What the doors call: the acceptor with the vault field's promotion inside the lock (`vault-promote.ts`). */
  acceptPress: (input: AcceptUiResponseInput) => Promise<AcceptUiResponseResult>;
  vault: CardVault | null;
  /** The answers that wait in their chat's queue, and the lock each gives back when its row goes (`queued-presses.ts`). */
  queuedPresses: QueuedPresses;
  /** Cards on channels (slice 6): the projection, the press path and the settle (`channels/channels.ts`). */
  channels: CardChannels;
  /** The capture tickets `ui.cards.get` adds to an open card for its owner only. */
  vaultTicketsFor: (
    card: CardRecord,
    reader: { client: GatewayClient | null | undefined; sessionKey?: string },
  ) => CardVaultTicketGrant[] | undefined;
  /** A card whose chat takes no secret (`secret-chats.ts`), for `ui.cards.get` to say so to the view. */
  secretsRefused: (card: CardRecord) => boolean;
  /** A card whose answer waits in the chat's queue, for `ui.cards.get` to say so to the view. */
  answerWaits: (card: CardRecord) => boolean;
  /** The workspace a card's list of files is in, for `ui.cards.get` to name, so the chat can open a file beside it. */
  filesWorkspace: (card: CardRecord) => Promise<string | null>;
  /** What the person types into an open card, saved as they type and read by the agent (`card-edits.ts`). */
  edits: CardEditsService;
  tools: { uiShow: (ctx: UiToolContext) => UiTool; uiUpdate: (ctx: UiToolContext) => UiTool };
  rebuild: (sessionKey: string) => Promise<CardRecord[] | null>;
  /** Unsubscribe the watcher and forget the install. Tests only. */
  dispose: () => void;
};

let current: UiCardsRuntime | null = null;

/** The session's transcript file, resolved the way the chat doors resolve it, or null. */
export function locateSessionTranscript(sessionKey: string): string | null {
  try {
    const { cfg, storePath, entry, canonicalKey } = loadSessionEntry(sessionKey);
    if (!entry?.sessionId) {
      return null;
    }
    return resolveTranscriptPath({
      sessionId: entry.sessionId,
      storePath,
      sessionFile: entry.sessionFile,
      agentId: resolveSessionAgentId({ sessionKey: canonicalKey, config: cfg }),
    });
  } catch {
    return null;
  }
}

export function installUiCards(params: UiCardsInstall): UiCardsRuntime {
  current?.dispose();
  const now = params.now ?? (() => Date.now());
  const db = params.db ?? getPlayerOneDb();
  const vault = params.vault ? createCardVault(params.vault) : null;
  // The store's moves drop a card's capture tickets and staged secrets when it is dismissed, answered or reopened,
  // and every move is published for `ui.cards.changed`.
  const baseStore = createUiInstancesStore({
    db,
    now,
    onChange: (card) => emitUiCardsChanged(uiCardsChangeOf(card)),
    isQueued: (sessionKey, pressKey) => findRecordedSessionInputOutcome(db, sessionKey, pressKey) === "queued",
  });
  const store = vault ? vault.observe(baseStore) : baseStore;
  const queuedPresses = createQueuedPresses(store);
  const deps: CardBuildDeps = {
    validate: params.validate,
    ...(params.validateDataModel ? { validateDataModel: params.validateDataModel } : {}),
    limits: params.limits,
    catalogue: params.catalogue,
    ...(params.schemas ? { schemas: params.schemas } : {}),
    ...(params.resolveProjectId ? { resolveProjectId: params.resolveProjectId } : {}),
  };
  const rebuild = async (sessionKey: string): Promise<CardRecord[] | null> => {
    const entries = await readCurrentTranscriptEntries(() => locateSessionTranscript(sessionKey));
    if (!entries) {
      return null;
    }
    let agentId: string | undefined;
    try {
      agentId = resolveSessionAgentId({ sessionKey });
    } catch {
      agentId = undefined;
    }
    return rebuildSessionCards({ entries, sessionKey, agentId, deps });
  };
  const stopWatch = ensureUiCardsTranscriptWatch(store);
  setAcceptedPressKeyLookup((key) => store.hasPressKey(key));
  const accept = createUiResponseAcceptor({ store, now, limits: params.limits });
  // Where cards were sent on channels; rows past their use are dropped here.
  const deliveries = createUiCardDeliveriesStore({ db, now });
  try {
    deliveries.prune(new Date(now() - CARD_DELIVERY_RETENTION_MS).toISOString());
  } catch {
    // A prune that fails leaves old rows; nothing reads them.
  }
  const channels = createCardChannels({ store, deliveries });
  // What the person types into an open card; rows untouched past their use are dropped here.
  const editsStore = createCardEditsStore({ db });
  try {
    editsStore.prune(new Date(now() - CARD_EDITS_RETENTION_MS).toISOString());
  } catch {
    // A prune that fails leaves old rows; a row for another round or revision reads as no edits.
  }
  const edits = createCardEdits({
    store,
    edits: editsStore,
    limits: params.limits,
    now,
    canonical: canonicalSessionKey,
    notify: (notice) => void tellCardEdit(notice),
  });
  const acceptAtDoor = vault
    ? vault.withPromotion(accept, store)
    : async (input: AcceptUiResponseInput) => accept(input);
  const runtime: UiCardsRuntime = {
    store,
    accept,
    // Every accepted answer, from any door, tells the channel messages what it reads as.
    acceptPress: async (input) => {
      const result = await acceptAtDoor(input);
      if (result.ok) {
        channels.noteAccepted(result);
        const pressKey = result.final && input.queue ? store.lockInfo(result.uiId)?.pressKey : null;
        if (pressKey) {
          const press = { uiId: result.uiId, pressKey };
          if (input.queue === "entering") {
            queuedPresses.entering(press);
          } else {
            queuedPresses.queued(press);
          }
        }
      }
      return result;
    },
    vault,
    queuedPresses,
    channels,
    vaultTicketsFor: (card, reader) =>
      vault?.ticketsFor(card, {
        operatorChat: isOperatorChatConnection(reader.client),
        canWrite: operatorScopesSatisfy(reader.client?.connect?.scopes ?? [], WRITE_SCOPE),
        sessionKey: reader.sessionKey ? canonicalSessionKey(reader.sessionKey) : null,
      }),
    secretsRefused: (card) => vault?.secretsRefused(card) ?? false,
    answerWaits: (card) => queuedPresses.waits(card.uiId),
    filesWorkspace: async (card) => (await params.filesWorkspace?.(card)) ?? null,
    edits,
    tools: createUiTools({
      ...deps,
      store,
      edits,
      now,
      locateTranscript: locateSessionTranscript,
      channels,
      showInTab,
    }),
    rebuild,
    dispose: () => {
      stopWatch();
      queuedPresses.dispose();
      channels.dispose();
      if (current === runtime) {
        current = null;
        setAcceptedPressKeyLookup(null);
        setCardOwnerLookup(null);
      }
    },
  };
  current = runtime;
  // A card tab shows only a card its own chat showed (private-repo/1p/plans/panels/ phase 3).
  setCardOwnerLookup((uiId, sessionKey) => {
    const card = store.get(uiId);
    return card !== null && canonicalSessionKey(card.sessionKey) === canonicalSessionKey(sessionKey);
  });
  return runtime;
}

export function getUiCardsRuntime(): UiCardsRuntime | null {
  return current;
}

/**
 * The read RPCs and the save of what the person types, spread into the core handlers at boot. Safe to spread before
 * the install: they refuse by name until then.
 */
export const uiCardsHandlers = {
  ...createUiCardsHandlers({ runtime: () => current, now: () => Date.now() }),
  ...createUiCardsSaveHandlers({ edits: () => current?.edits ?? null, operatorChat: isOperatorChatConnection }),
};

/**
 * Tells a card's chat which of its fields the person changed since the agent last saw them, never the values, without
 * waking it: a `card-edit` system entry, joined to the running turn or recorded with none, hidden from the chat. Only
 * the latest per card reaches the model, so a long edit is one line, not one per save.
 */
async function tellCardEdit(notice: CardEditNotice): Promise<void> {
  try {
    await deliverPassiveSystemEntry({
      sessionKey: notice.sessionKey,
      type: "card-edit",
      text: composeCardEditNotice(notice),
      data: { uiId: notice.uiId, fields: notice.fields },
      rollupKey: `card-edit:${notice.uiId}`,
      modelContextLimit: 1,
      idempotencyKey: `card-edit:${notice.uiId}:${notice.at}`,
    });
  } catch {
    // A notice that cannot be written is lost; the values are saved, and the agent reads them when it reads the card.
  }
}

/**
 * Is this the runtime's own dispatch of a card press made in a channel chat,
 * for this card? The `crd` path (`channels/channels.ts`) checked the presser
 * against the card's allowed senders and its delivery before it built the
 * connection; the mark is server-internal (`client.internal`), absent from
 * the wire, and names the one card it may answer.
 */
export function isCardChannelPressConnection(client: GatewayClient | null | undefined, uiResponse: unknown): boolean {
  const press = client?.internal?.uiCardChannelPress;
  const uiId =
    uiResponse && typeof uiResponse === "object" && !Array.isArray(uiResponse)
      ? (uiResponse as { uiId?: unknown }).uiId
      : undefined;
  return client?.connect?.role === "operator" && Boolean(press?.uiId) && press?.uiId === uiId;
}

/**
 * The press the queue sends on with this request, or undefined. The queue's own dispatch says so in the client's
 * `internal`, which no connection can state, and names the one card: the row was queued by a connection this door had
 * accepted (`acceptUiResponseAtDoor` with `entersQueue`), and that is stamped on the row.
 */
function queuedCardPressOf(
  client: GatewayClient | null | undefined,
  uiResponse: unknown,
): { uiId: string; pressKey: string } | undefined {
  const press = client?.internal?.queuedCardPress;
  return press && press.uiId === (uiResponse as { uiId?: unknown } | null | undefined)?.uiId ? press : undefined;
}

/** An accepted answer has its row in the chat's queue now, and holds its card's lock while it waits there. */
export function noteCardPressQueued(press: UiResponseAcceptance, pressKey: string): void {
  if (press.final) {
    current?.queuedPresses.queued({ uiId: press.uiId, pressKey });
  }
}

/**
 * The canonical form of a session key as the doors resolve it; the key itself
 * when it cannot be resolved. Exported for the tools that check a card was
 * answered in their own chat (`import_apply`).
 */
export function canonicalSessionKey(sessionKey: string): string {
  try {
    return loadSessionEntry(sessionKey).canonicalKey;
  } catch {
    return sessionKey;
  }
}

/**
 * What the `agent` door and the `chat.send` steer call when a request carries
 * `uiResponse`. The press key is the request's own idempotency key, which the
 * runtime stamps on the user row as `clientMessageId`: that is how the row is
 * matched back to the card, so the composer's copy of the key is overridden
 * rather than trusted. A press the queue sends on keeps the key it was queued
 * with, which its row and its card's lock carry; the request's own key is that
 * of the run.
 */
export async function acceptUiResponseAtDoor(params: {
  uiResponse: unknown;
  sessionKey: string;
  client: GatewayClient | null | undefined;
  idempotencyKey: string;
  /** The press is about to wait in the chat's queue (`AcceptUiResponseInput.queue`). */
  entersQueue?: boolean;
}): Promise<AcceptUiResponseResult> {
  if (!current) {
    return {
      ok: false,
      reason: "unavailable",
      message: "UI cards are not installed on this runtime.",
      details: {},
    };
  }
  let canonicalKey = params.sessionKey;
  let transcriptPath: string | null = null;
  if (params.sessionKey) {
    try {
      canonicalKey = loadSessionEntry(params.sessionKey).canonicalKey;
    } catch {
      canonicalKey = params.sessionKey;
    }
    transcriptPath = locateSessionTranscript(params.sessionKey);
  }
  const queuedPress = queuedCardPressOf(params.client, params.uiResponse);
  const uiResponse =
    params.uiResponse && typeof params.uiResponse === "object" && !Array.isArray(params.uiResponse)
      ? {
          ...(params.uiResponse as Record<string, unknown>),
          idempotencyKey: queuedPress?.pressKey ?? params.idempotencyKey,
        }
      : params.uiResponse;
  const queue = queuedPress ? ("leaving" as const) : params.entersQueue ? ("entering" as const) : undefined;
  const { store } = current;
  const result = await current.acceptPress({
    uiResponse,
    sessionKey: canonicalKey,
    operatorConnection:
      isOperatorChatConnection(params.client) ||
      isCardChannelPressConnection(params.client, params.uiResponse) ||
      queuedPress !== undefined,
    transcriptPath,
    ...(queue ? { queue } : {}),
  });
  const response = !result.ok && queuedPress ? normalizeUiResponse(uiResponse) : undefined;
  if (!result.ok && response) {
    return { ...result, details: { ...result.details, undelivered: describeUndeliveredPress(store, response) } };
  }
  return result;
}

/** The refusal as the UI receives it: INVALID_REQUEST with the reason in `details.reason`. */
export function uiResponseRefusalError(refusal: UiResponseRefusal) {
  return errorShape(ErrorCodes.INVALID_REQUEST, refusal.message, {
    details: { reason: refusal.reason, ...refusal.details },
  });
}

/**
 * A session whose transcript was deleted, trashed or restored no longer
 * matches its rows: mark them stale so the next read rebuilds. The mutation
 * stream covers rewind, reset and truncation; delete and restore publish no
 * mutation, so their handlers call this. A no-op before the install.
 */
export function markUiCardsSessionStale(sessionKey: string): number {
  try {
    return current?.store.markStaleBySession(sessionKey) ?? 0;
  } catch {
    return 0;
  }
}

/**
 * What the core registrar binds `ui_show` and `ui_update` over
 * (`core-tools-install.ts`: `createUiShowTool(ctx, uiCardsTools)`): the
 * installed runtime's two tools, or null before the boot install. The tools
 * themselves exist before it, so the registrar's probe names them and
 * `tools_search` lists them; they refuse by name (`ui_unavailable`) until it.
 */
export function uiCardsTools(): UiCardsRuntime["tools"] | null {
  return current?.tools ?? null;
}

/** Read one stored card record from `ui_instances`, or null when unavailable or absent. */
export function getUiCardById(uiId: string): CardRecord | null {
  try {
    return current?.store.get(uiId) ?? null;
  } catch {
    return null;
  }
}

/**
 * Record an inbox entry press that matched a choice lifted from a body card
 * (`option.fromCard: { uiId, action }`). Moves the card `open -> answered`
 * in `ui_instances` (which publishes `ui.cards.changed` to any open UI).
 */
export function recordInboxCardResponse(params: {
  uiId: string;
  action: string;
  requestId: string;
  expectRevision?: number;
}): boolean {
  try {
    const store = current?.store;
    if (!store) {
      return false;
    }
    const card = store.get(params.uiId);
    if (!card || card.state !== "open") {
      return false;
    }
    if (params.expectRevision !== undefined && card.revision !== params.expectRevision) {
      return false;
    }
    if (!card.finalActions.includes(params.action)) {
      return false;
    }
    if (cardHasInteractiveInputs(card.spec, card.data, params.action)) {
      return false;
    }
    const moved = store.transition(card.uiId, "open", "answered", {
      expectRevision: params.expectRevision ?? card.revision,
      answeredEntryId: `inbox:${params.requestId}:${params.action}`,
      pressKey: null,
      pendingSince: null,
    });
    return moved !== null;
  } catch {
    return false;
  }
}

/**
 * A shown card into a tab beside its chat (private-repo/1p/plans/panels/ phase 3, ruling 45): a new card tab, or, given the id of a
 * card tab this chat has open, that tab showing the new card and brought forward (the next question of a quiz). An
 * id that is not one of this chat's card tabs opens a new tab rather than touching anything else.
 */
async function showInTab(args: {
  sessionKey: string;
  uiId: string;
  title: string;
  tabId?: string;
}): Promise<{ ok: true; tabId: string } | { ok: false; message: string }> {
  const panels = getPanelsService();
  const opener = { actor: "agent" as const, workspace: { sessionKey: args.sessionKey } };
  const title = fitPanelTitle(args.title, "Card");
  if (args.tabId) {
    const tab = panels.get(args.sessionKey).state.tabs.find((t) => t.id === args.tabId && t.kind === "card");
    if (tab) {
      const updated = await panels.update({
        sessionKey: args.sessionKey,
        tabId: tab.id,
        title,
        source: { uiId: args.uiId },
        opener,
      });
      if (updated.ok) {
        panels.focus({ sessionKey: args.sessionKey, tabId: tab.id, opener });
        return { ok: true, tabId: tab.id };
      }
    }
  }
  const opened = await panels.open({
    sessionKey: args.sessionKey,
    kind: "card",
    title,
    source: { uiId: args.uiId },
    opener,
  });
  return opened.ok ? { ok: true, tabId: opened.change.tab.id } : { ok: false, message: opened.message };
}
