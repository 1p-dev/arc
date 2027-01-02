import {
  clearSessionCooldownWaitOnStop,
  hasComposerQueueItemsOrPaused,
  listHeldFailedComposerQueues,
  readComposerQueueSnapshot,
  releaseSessionCooldownWait,
  type ClearCooldownWaitOnStopResult,
} from "../agents/session-input/store.js";
import type {
  ComposerQueueItemKind,
  ComposerQueuePauseReason,
  ComposerRowAuthor,
  ComposerRowEditor,
  DeliverSessionInputParams,
  HeldFailedComposerQueueRow,
  QueueSnapshot,
  ServerComposerQueueItem,
  SessionInputSteerMode,
} from "../agents/session-input/types.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import type { InputProvenance } from "../sessions/input-provenance.js";

/**
 * Gateway-internal handle to the live `session-input` composer queue service
 * (T-1214). Kept separate from `PluginRuntime` so composer queue controls stay
 * operator-only and never widen the plugin SDK surface.
 */
export type GatewayComposerQueueService = {
  getComposerQueueSnapshot(sessionKey: string): QueueSnapshot;
  enqueueComposerMessage(params: {
    delivery: DeliverSessionInputParams;
    displayText?: string;
    attachments?: unknown[];
    steerMode: SessionInputSteerMode;
    modelOverrideAuthorized?: true;
    poolOverrideAuthorized?: true;
    ownerTurnAuthorized?: true;
    steerProvenance?: InputProvenance;
    /** The operator's own connection wrote the text (`StoredSessionInputPayload.operatorConnection`). */
    operatorConnection?: true;
    primaryOperatorQueued?: true;
    gatewayClientScopes?: string[];
    gatewayClientDeviceId?: string;
    /** The card's door accepted the row's `uiResponse` (`StoredSessionInputPayload.cardPressAccepted`). */
    cardPressAccepted?: true;
    composerAuthor?: ComposerRowAuthor;
  }): {
    status: "queued" | "duplicate" | "processed" | "dropped";
    deliveryId: string;
    item?: ServerComposerQueueItem;
    queue: QueueSnapshot;
  };
  upsertComposerSessionSettings(params: {
    sessionKey: string;
    idempotencyKey: string;
    patch: Record<string, unknown>;
    unsetFields?: readonly string[];
    author: ComposerRowAuthor;
  }): {
    status: "queued" | "merged" | "removed" | "noop" | "duplicate" | "processed" | "dropped";
    deliveryId?: string;
    item?: ServerComposerQueueItem;
    queue: QueueSnapshot;
  };
  editComposerItem(params: {
    sessionKey: string;
    idempotencyKey: string;
    text: string;
    displayText?: string;
    steerProvenance?: InputProvenance;
    /** The operator's own connection wrote the text (`StoredSessionInputPayload.operatorConnection`). */
    operatorConnection?: true;
    primaryOperatorQueued?: true;
    gatewayClientScopes?: string[];
    gatewayClientDeviceId?: string;
    keepsPoolStamp?: true;
    keepsModelStamp?: true;
    editor: ComposerRowEditor;
  }):
    | { ok: true; item: ServerComposerQueueItem; queue: QueueSnapshot }
    | {
        ok: false;
        reason: "started" | "read" | "processed" | "dropped" | "missing" | "not_author" | "card_answer";
        queue: QueueSnapshot;
      };
  removeComposerItem(params: { sessionKey: string; idempotencyKey: string; editor: ComposerRowEditor }): Promise<
    | {
        cancelled: true;
        deliveryId: string;
        removedKind: ComposerQueueItemKind;
        removedPatch?: Record<string, unknown>;
        queue: QueueSnapshot;
      }
    | {
        cancelled: false;
        deliveryId?: string;
        reason: "read" | "stopping" | "started" | "processed" | "dropped" | "missing" | "not_author";
        queue: QueueSnapshot;
      }
  >;
  clearComposerQueue(params: { sessionKey: string; editor: ComposerRowEditor }): {
    removedCount: number;
    /** Waiting rows left because they are someone else's: above zero, the clear was partial. */
    keptNotAuthorCount: number;
    queue: QueueSnapshot;
  };
  pauseComposerQueue(params: {
    sessionKey: string;
    pauseReason?: ComposerQueuePauseReason;
    revertUnread?: boolean;
    /** The queue goes on in the same step: nobody is shown the pause. */
    unannounced?: boolean;
  }): {
    ok: true;
    queue: QueueSnapshot;
  };
  resumeComposerQueue(params: {
    sessionKey: string;
    /** A message that failed stays held: a Stop is no *Try again*. */
    keepFailed?: boolean;
    /** Only an operator Stop withdraws a waiting non-composer turn ahead of waiting operator messages. */
    withdrawWaitingTurn?: boolean;
    /** Retry this one failed message only, leaving any other failed rows held. */
    idempotencyKey?: string;
  }): { ok: true; queue: QueueSnapshot };
  reorderComposerQueue(params: { sessionKey: string; orderedIds: readonly string[]; editor: ComposerRowEditor }): {
    ok: true;
    queue: QueueSnapshot;
  };
  notifySessionTurnEnded(sessionKey: string): void;
  withdrawWaitingTurnForOperator?(sessionKey: string): boolean;
  releaseCooldownWait?(sessionKey: string): number;
  clearCooldownWaitOnStop?(sessionKey: string): ClearCooldownWaitOnStopResult;
};

let boundComposerQueueService: GatewayComposerQueueService | null = null;

export function setGatewayComposerQueueService(service: GatewayComposerQueueService): void {
  boundComposerQueueService = service;
}

export function clearGatewayComposerQueueService(): void {
  boundComposerQueueService = null;
}

export function getGatewayComposerQueueService(): GatewayComposerQueueService | null {
  return boundComposerQueueService;
}

export function emptyComposerQueueSnapshot(sessionKey: string): QueueSnapshot {
  return {
    sessionKey,
    paused: false,
    pauseReason: null,
    revision: 0,
    items: [],
  };
}

/**
 * Read the authoritative composer queue snapshot for a canonical session key.
 * Uses the live service when bound (including in-memory `preprocessing` /
 * `delivering` / `steered` / `read` / `applying` states), falling back to a
 * direct SQLite read in minimal test gateways.
 */
export function readComposerQueueSnapshotForSession(sessionKey: string): QueueSnapshot {
  if (boundComposerQueueService) {
    return boundComposerQueueService.getComposerQueueSnapshot(sessionKey);
  }
  try {
    return readComposerQueueSnapshot(getPlayerOneDb(), sessionKey);
  } catch {
    return emptyComposerQueueSnapshot(sessionKey);
  }
}

export function listHeldFailedComposerQueuesForGateway(): HeldFailedComposerQueueRow[] {
  try {
    return listHeldFailedComposerQueues(getPlayerOneDb());
  } catch {
    return [];
  }
}

export function hasPendingComposerQueueOrPaused(sessionKey: string): boolean {
  if (boundComposerQueueService) {
    const snap = boundComposerQueueService.getComposerQueueSnapshot(sessionKey);
    return snap.paused || snap.items.length > 0;
  }
  try {
    return hasComposerQueueItemsOrPaused(getPlayerOneDb(), sessionKey);
  } catch {
    return false;
  }
}

export function releaseCooldownWaitForSession(sessionKey: string): number {
  if (boundComposerQueueService?.releaseCooldownWait) {
    return boundComposerQueueService.releaseCooldownWait(sessionKey);
  }
  try {
    return releaseSessionCooldownWait(getPlayerOneDb(), sessionKey, Date.now());
  } catch {
    return 0;
  }
}

export function clearCooldownWaitOnStopForSession(sessionKey: string): ClearCooldownWaitOnStopResult {
  if (boundComposerQueueService?.clearCooldownWaitOnStop) {
    return boundComposerQueueService.clearCooldownWaitOnStop(sessionKey);
  }
  try {
    return clearSessionCooldownWaitOnStop(getPlayerOneDb(), sessionKey, Date.now());
  } catch {
    return { droppedCount: 0, unparkedNonComposerCount: 0, unparkedComposerCount: 0, cleared: false };
  }
}
