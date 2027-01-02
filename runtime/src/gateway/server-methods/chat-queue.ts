import fs from "node:fs";
import { isA2aHostedChat } from "../../a2a/conversation/admission.js";
import {
  A2A_CAPTURE_CHAT_OWNER_REFUSAL,
  a2aHostedCrossing,
  isA2aHostedSessionKeyShape,
} from "../../a2a/conversation/hosted-turn.js";
import { asksForAutoRunOn } from "../../agents/agent-harness/session-target-decision.js";
import { emitComposerQueueChanged } from "../../agents/session-input/composer-queue-events.js";
import {
  createSessionInputQueueStore,
  findRecordedSessionInputOutcome,
  recordSessionInputReceiptIfAbsent,
} from "../../agents/session-input/store.js";
import {
  type ComposerRowEditor,
  type QueueSnapshot,
  requestsSessionModelOverride,
  requestsSessionPoolOverride,
  type SessionInputAttachmentReference,
  type SessionInputSteerMode,
} from "../../agents/session-input/types.js";
import { connectionCarriesOwnerAuthority, resolveSessionOwnerAuthority } from "../../agents/session-owner-authority.js";
import { appHostedChatRefusal, appIsTheOperator, appSenderFields } from "../../apps/permissions/index.js";
import { isControlCommandMessage } from "../../auto-reply/command-detection.js";
import { resolveTextCommand } from "../../auto-reply/commands-registry.js";
import { stampSteerProvenance } from "../../auto-reply/reply/steer-origin.js";
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { loadConfig } from "../../config/config.js";
import { ACCOUNT_PIN_SOURCE_NOT_STATED } from "../../config/sessions/account-pin-source.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { getSessionProjectIds, listProjects } from "../../projects/store.js";
import { parseAgentSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  appendAttachmentManifestToText,
  isVoiceRecording,
  mergeAttachmentManifestRefs,
} from "../../sessions/chat-attachment-manifest-codec.js";
import {
  extractAttachmentManifestFromText,
  requireChatAttachmentRefsAccess,
} from "../../sessions/chat-attachment-manifest.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { placeJailedChatWebUploads } from "../../sessions/jailed-chat-web-uploads.js";
import { pickedModelRefusedDetails, picksRefusedDetails } from "../../sessions/picked-model-refused.js";
import {
  findClientMessageInTranscriptTail,
  findIdempotentEntryInTranscriptTail,
} from "../../sessions/transcript-idempotency.js";
import { SCHEDULED_JOB_MAKERS_NOT_STATED } from "../../sessions/turn-scheduled-jobs.js";
import {
  isPrimaryOwnerClient,
  recordOperatorParticipation,
  shouldRecordQueuedPersonParticipation,
} from "../../sidebar/operator-participation.js";
import {
  acceptUiResponseAtDoor,
  noteCardPressQueued,
  type UiResponseAcceptance,
  uiResponseRefusalError,
} from "../../ui-cards/index.js";
import { isChatUiClient } from "../../utils/message-channel.js";
import { isChatStopCommandText } from "../chat-abort.js";
import {
  getGatewayComposerQueueService,
  listHeldFailedComposerQueuesForGateway,
  readComposerQueueSnapshotForSession,
  type GatewayComposerQueueService,
} from "../composer-queue-runtime.js";
import { damagedChatOf, damagedChatRefusal } from "../damaged-chat-refusal.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { isPlatformCallerClient, platformCallerSenderFields } from "../platform-caller.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateChatQueueClearParams,
  validateChatQueueEditParams,
  validateChatQueueEnqueueParams,
  validateChatQueueHeldParams,
  validateChatQueueListParams,
  validateChatQueuePauseParams,
  validateChatQueueRemoveParams,
  validateChatQueueReorderParams,
  validateChatQueueResumeParams,
  validateSessionsPatchParams,
} from "../protocol/index.js";
import { A2A_HOSTED_OWNER_PROVENANCE } from "../session-input-runtime.js";
import { loadSessionEntry } from "../session-utils.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import {
  extractInlineUserTextForLimit,
  formatInlineUserTurnRejection,
  getInlineUserTurnRejection,
  respondInlineUserTurnRejection,
} from "./chat-append/inline-user-turn.js";
import { parseChatSessionOverrides } from "./chat-append/session-overrides.js";
import { recordChatGeneration } from "./chat-generation.js";
import { startChatForQueuedMessage } from "./chat-queue-start.js";
import { resolveTranscriptPath } from "./chat-transcript-append.js";
import { abortSessionRunsForComposerStop } from "./chat.js";
import { firstModelCheck } from "./first-model-refusal.js";
import { isNonOwnerDeviceConnection, NON_OWNER_DEVICE_INPUT_PROVENANCE } from "./non-owner-device.js";
import { isOwnerConnectionForPoolPick } from "./pool-override-caller.js";
import { rejectReservedEngramSessionMutation } from "./reserved-engram-session.js";
import { rejectUnregisteredAgentSession, rejectWebchatSessionMutation } from "./sessions.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

export const COMPOSER_QUEUE_DUPLICATE_REASON = "duplicate_message_id";

function duplicateMessageIdError() {
  return errorShape(ErrorCodes.INVALID_REQUEST, "duplicate message id", {
    details: { reason: COMPOSER_QUEUE_DUPLICATE_REASON },
  });
}

function hasAdminScope(client: GatewayRequestHandlerOptions["client"]): boolean {
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE);
}

function canClientAuthorizeModelOverride(client: GatewayRequestHandlerOptions["client"]): boolean {
  return hasAdminScope(client) || client?.internal?.allowModelOverride === true;
}

/**
 * Fallback composer-queue adapter backed directly by SQLite when handlers are
 * invoked without a running `sessionInputService` (e.g. unit tests or minimal
 * test gateways).
 */
function resolveComposerQueueService(): GatewayComposerQueueService {
  const live = getGatewayComposerQueueService();
  if (live) {
    return live;
  }
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const publish = (sessionKey: string): QueueSnapshot => {
    const snap = store.readComposerSnapshot(sessionKey);
    emitComposerQueueChanged(snap);
    return snap;
  };
  return {
    getComposerQueueSnapshot: (sessionKey) => store.readComposerSnapshot(sessionKey),
    enqueueComposerMessage: (params) => {
      const res = store.enqueueComposerMessage(params);
      const queue =
        res.status === "queued"
          ? publish(params.delivery.sessionKey)
          : store.readComposerSnapshot(params.delivery.sessionKey);
      const item = queue.items.find((entry) => entry.deliveryId === res.deliveryId);
      return { status: res.status, deliveryId: res.deliveryId, ...(item ? { item } : {}), queue };
    },
    upsertComposerSessionSettings: (params) => {
      const res = store.upsertComposerSessionSettings(params);
      const mutated = res.status === "queued" || res.status === "merged" || res.status === "removed";
      const queue = mutated ? publish(params.sessionKey) : store.readComposerSnapshot(params.sessionKey);
      const item = res.deliveryId ? queue.items.find((entry) => entry.deliveryId === res.deliveryId) : undefined;
      return {
        status: res.status,
        ...(res.deliveryId ? { deliveryId: res.deliveryId } : {}),
        ...(item ? { item } : {}),
        queue,
      };
    },
    editComposerItem: (params) => {
      const res = store.editComposerItem(params);
      if (!res.ok) {
        return { ok: false, reason: res.reason, queue: store.readComposerSnapshot(params.sessionKey) };
      }
      const queue = publish(params.sessionKey);
      const item = queue.items.find((entry) => entry.deliveryId === res.item.deliveryId)!;
      return { ok: true, item, queue };
    },
    removeComposerItem: async (params) => {
      const res = store.removeComposerItem(params);
      if (!res.cancelled) {
        return {
          cancelled: false,
          ...(res.deliveryId ? { deliveryId: res.deliveryId } : {}),
          reason: res.reason,
          queue: store.readComposerSnapshot(params.sessionKey),
        };
      }
      const queue = publish(params.sessionKey);
      return {
        cancelled: true,
        deliveryId: res.deliveryId,
        removedKind: res.removedKind,
        ...(res.removedPatch ? { removedPatch: res.removedPatch } : {}),
        queue,
      };
    },
    clearComposerQueue: (params) => {
      const res = store.clearComposerQueue(params);
      const queue = res.removedCount > 0 ? publish(params.sessionKey) : store.readComposerSnapshot(params.sessionKey);
      return { removedCount: res.removedCount, keptNotAuthorCount: res.keptNotAuthorCount, queue };
    },
    pauseComposerQueue: (params) => {
      if (params.revertUnread) {
        store.revertComposerRowsToPaused({
          sessionKey: params.sessionKey,
          deliveryIds: [],
          pauseReason: params.pauseReason ?? "user",
        });
      } else {
        store.setComposerQueuePaused({
          sessionKey: params.sessionKey,
          paused: true,
          pauseReason: params.pauseReason ?? "user",
        });
      }
      const queue = params.unannounced ? store.readComposerSnapshot(params.sessionKey) : publish(params.sessionKey);
      return { ok: true, queue };
    },
    resumeComposerQueue: (params) => {
      const now = Date.now();
      if (params.idempotencyKey !== undefined) {
        const { retried } = store.retryComposerItem({
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          now,
        });
        return {
          ok: true,
          queue: retried ? publish(params.sessionKey) : store.readComposerSnapshot(params.sessionKey),
        };
      }
      store.setComposerQueuePaused({
        sessionKey: params.sessionKey,
        paused: false,
        pauseReason: null,
        ...(params.keepFailed ? { keepFailed: true } : {}),
        now,
      });
      store.releaseCooldownWait(params.sessionKey, now);
      return { ok: true, queue: publish(params.sessionKey) };
    },
    reorderComposerQueue: (params) => {
      store.reorderComposerQueue(params);
      return { ok: true, queue: publish(params.sessionKey) };
    },
    notifySessionTurnEnded: () => {},
    withdrawWaitingTurnForOperator: () => false,
    releaseCooldownWait: (sessionKey) => store.releaseCooldownWait(sessionKey, Date.now()),
    clearCooldownWaitOnStop: (sessionKey) => store.clearCooldownWaitOnStop(sessionKey, Date.now()),
  };
}

async function isDuplicateComposerIdempotencyKey(params: {
  canonicalKey: string;
  rawSessionKey: string;
  idempotencyKey: string;
}): Promise<boolean> {
  const { canonicalKey, rawSessionKey, idempotencyKey } = params;
  try {
    const db = getPlayerOneDb();
    const keys = canonicalKey === rawSessionKey ? [canonicalKey] : [canonicalKey, rawSessionKey];
    for (const key of keys) {
      if (findRecordedSessionInputOutcome(db, key, idempotencyKey)) {
        return true;
      }
    }
  } catch {
    // Fall through to bounded transcript tail check.
  }
  const loaded = loadSessionEntry(canonicalKey);
  const sessionId = loaded.entry?.sessionId;
  if (!sessionId) {
    return false;
  }
  const transcriptPath = resolveTranscriptPath({
    sessionId,
    storePath: loaded.storePath,
    sessionFile: loaded.entry?.sessionFile,
  });
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return false;
  }
  const found =
    (await findClientMessageInTranscriptTail(transcriptPath, idempotencyKey)) ??
    (await findIdempotentEntryInTranscriptTail(transcriptPath, idempotencyKey));
  if (found) {
    try {
      recordSessionInputReceiptIfAbsent(getPlayerOneDb(), {
        sessionKey: canonicalKey,
        idempotencyKey,
        outcome: "processed",
      });
    } catch {
      // Best-effort backfill.
    }
    return true;
  }
  return false;
}

function extractWorkspaceAttachmentRefsFromAttachments(
  attachments: readonly unknown[] | undefined,
): SessionInputAttachmentReference[] {
  if (!attachments || attachments.length === 0) {
    return [];
  }
  const refs: SessionInputAttachmentReference[] = [];
  for (const entry of attachments) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const workspaceId = typeof rec.workspaceId === "string" ? rec.workspaceId.trim() : "";
    const path = typeof rec.path === "string" ? rec.path.trim() : "";
    const mimeType = typeof rec.mimeType === "string" ? rec.mimeType.trim() : "";
    if (!workspaceId || !path || !mimeType) {
      continue;
    }
    const fileName =
      typeof rec.fileName === "string" && rec.fileName.trim()
        ? rec.fileName.trim()
        : path.split("/").pop() || "attachment";
    const size = typeof rec.size === "number" && Number.isSafeInteger(rec.size) && rec.size > 0 ? rec.size : 1;
    refs.push({
      workspaceId,
      path,
      fileName,
      mimeType,
      size,
      ...(rec.origin === "voice-recorder" ? { origin: "voice-recorder" as const } : {}),
    });
  }
  return refs;
}

function hasInlineAttachmentBytes(attachments: readonly unknown[] | undefined): boolean {
  if (!attachments || attachments.length === 0) {
    return false;
  }
  return attachments.some((entry) =>
    Boolean(
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as { content?: unknown }).content === "string" &&
      (entry as { content: string }).content.length > 0,
    ),
  );
}

/**
 * The provenance a composer row's text carries if it steers into a running turn (`steerProvenance`): what `chat.send`
 * gives the same message steered live (`stampSteerProvenance`), for the connection's own owner authority only (the
 * resolver's connection arm, on the connection facts `chat.send` passes it). Never the session's owner stamp, never
 * anything the client sent, and none for a runtime-internal connection or one whose rows state their own provenance
 * (an app, a software caller). Read at enqueue and again at every edit, since edited text is the editor's word.
 *
 * The runtime-internal exclusion is wider than the runtime's own re-entries: it also leaves out the operator's phone on
 * a platform-token sign-in (`internal.platformToken`) and the loopback host-shell CLI (`internal.localHostOperator`),
 * which `chat.send` would steer as the owner. Kept as the safe default (Arc lead, 16 Dec 2026): their queued rows run
 * as their own turn, as before the stamp.
 */
function composerSteerProvenance(
  client: GatewayRequestHandlerOptions["client"],
  sessionKey: string,
): InputProvenance | undefined {
  const appSender = appSenderFields(client);
  const platformSender = platformCallerSenderFields(client);
  if (
    client?.internal !== undefined ||
    appSender.queuedInput.inputProvenance !== undefined ||
    platformSender.queuedInput.inputProvenance !== undefined
  ) {
    return undefined;
  }
  const authority = resolveSessionOwnerAuthority({
    connection: {
      scopes: client?.connect?.scopes,
      ...appSender.ownerConnection,
      ...platformSender.ownerConnection,
    },
  });
  if (authority.source !== "connection") {
    return undefined;
  }
  return stampSteerProvenance({
    inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
    senderIsOwner: authority.isOwner,
    ownerAuthoritySource: authority.source,
    sessionKey,
  });
}

/**
 * The provenance a composer row this connection queues states on its input, in the one place both the enqueue and the
 * edit's author check read it: a hosted chat's owner, an app (`appSenderFields`) or a software caller
 * (`platformCallerSenderFields`), the later winning as the enqueue's spreads always did; none for anyone else. In a
 * hosted chat an app that acts as the owner states the hosted owner's provenance, as the owner's own page does.
 */
function composerStatedProvenance(
  client: GatewayRequestHandlerOptions["client"],
  canonicalKey: string,
): InputProvenance | undefined {
  const platformStated = platformCallerSenderFields(client).queuedInput.inputProvenance;
  if (platformStated) {
    return platformStated;
  }
  const appSender = appSenderFields(client);
  const appStated = appSender.queuedInput.inputProvenance;
  if (appStated) {
    // In a chat another instance opened, an app that acts as the owner is the owner writing, as their UI is: its row
    // states the hosted owner's provenance, the one the owner-turn stamp is held to (`hasTrustedOwnerTurnAuthorization`).
    // Any other app keeps its own.
    return appSender.ownerConnection.ownerApp === true && isA2aHostedChat(canonicalKey)
      ? A2A_HOSTED_OWNER_PROVENANCE
      : appStated;
  }
  if (isNonOwnerDeviceConnection(client)) {
    return { ...NON_OWNER_DEVICE_INPUT_PROVENANCE };
  }
  if (isA2aHostedChat(canonicalKey)) {
    return A2A_HOSTED_OWNER_PROVENANCE;
  }
  return undefined;
}

/**
 * Who is editing, removing, reordering or clearing queued rows (`composerRowEditableBy`, `composerRowTouchableBy`),
 * and who queued a session-settings row (`settingsAuthor`): owner authority, and the provenance a row this connection
 * queued would state. Owner authority is the same connection arm that stamps a row's steer, plus this installation's own
 * apps that act as the owner (`appSenderFields(...).ownerConnection.ownerApp`): an install's own app is trusted (Frank;
 * Arc lead, 16 Dec 2026). So the operator's other tabs and devices on an admin connection and the operator's own apps
 * edit any row, and any other app or a write-only connection edits only rows of its own kind. Other runtime-internal
 * connections stay outside the owner arm here as in the stamp (`composerSteerProvenance`): that leaves out the operator's
 * phone on a platform-token sign-in and the loopback CLI, which keep editing only their own kind of row. In a hosted chat
 * the owner arm is the connection's owner flag (`hostedOwnerTurn`), the same check that gives a row the owner-turn stamp,
 * so every connection whose rows carry that stamp may touch them, and no other.
 */
export function composerRowEditor(
  client: GatewayRequestHandlerOptions["client"],
  canonicalKey: string,
): { editor: ComposerRowEditor; steerProvenance: InputProvenance | undefined; hostedOwnerTurn: boolean } {
  const steerProvenance = composerSteerProvenance(client, canonicalKey);
  const statedProvenance = composerStatedProvenance(client, canonicalKey);
  const appSender = appSenderFields(client);
  // The owner's authority for the turn a hosted-chat row starts follows the connection's owner flag, as at
  // `chat.appendMessage`'s door (`deliverA2aHostedOwnerSessionInput`), never "not a software caller".
  const hostedOwnerTurn =
    !isPlatformCallerClient(client) &&
    isA2aHostedChat(canonicalKey) &&
    connectionCarriesOwnerAuthority({ scopes: client?.connect?.scopes, ...appSender.ownerConnection });
  return {
    editor: {
      ownerAuthority: steerProvenance !== undefined || appSender.ownerConnection.ownerApp === true || hostedOwnerTurn,
      ...(statedProvenance ? { statedProvenance } : {}),
    },
    steerProvenance,
    hostedOwnerTurn,
  };
}

export const COMPOSER_QUEUE_NOT_AUTHOR_REASON = "not_author";

function notAuthorError(action: "edit" | "remove") {
  return errorShape(
    ErrorCodes.INVALID_REQUEST,
    `only the operator or the kind of connection that queued this ${action === "edit" ? "message" : "item"} may ${action} it`,
    { details: { reason: COMPOSER_QUEUE_NOT_AUTHOR_REASON } },
  );
}

type EnqueueComposerMessageParams = {
  sessionKey: string;
  idempotencyKey: string;
  text: string;
  displayText?: string;
  attachments?: unknown[];
  extraSystemPrompt?: string;
  sessionOverrides?: Record<string, unknown>;
  uiResponse?: unknown;
  /** The card's door has accepted `uiResponse` for the queue already (the `agent` method's own acceptance). */
  acceptedPress?: UiResponseAcceptance;
  steer?: boolean;
  client: GatewayRequestHandlerOptions["client"];
  loadGatewayModelCatalog?: GatewayRequestHandlerOptions["context"]["loadGatewayModelCatalog"];
};

type EnqueueComposerMessageResult =
  | { ok: true; item: QueueSnapshot["items"][number]; queue: QueueSnapshot }
  | {
      ok: false;
      error: ReturnType<typeof errorShape>;
      inlineRejection?: ReturnType<typeof getInlineUserTurnRejection>;
    };

/**
 * Shared composer message enqueue core used by both `chat.queue.enqueue` and
 * the `agent` RPC idle-send race fallback.
 *
 * A card's answer is judged by the card's door here, on the connection that sends it: who answers, the values, and that
 * the card is open. It holds the card's lock while it waits, and gives it back when it could not be queued.
 */
export async function enqueueComposerQueueMessage(
  params: EnqueueComposerMessageParams,
): Promise<EnqueueComposerMessageResult> {
  if (params.uiResponse === undefined) {
    return await enqueueComposerRow(params);
  }
  const rawSessionKey = params.sessionKey.trim();
  const idempotencyKey = params.idempotencyKey.trim();
  let press = params.acceptedPress;
  if (!press) {
    // A repeat of an answer that waits already is that same answer, not a second one.
    const canonicalKey = loadSessionEntry(rawSessionKey).canonicalKey;
    if (await isDuplicateComposerIdempotencyKey({ canonicalKey, rawSessionKey, idempotencyKey })) {
      return { ok: false, error: duplicateMessageIdError() };
    }
    const accepted = await acceptUiResponseAtDoor({
      uiResponse: params.uiResponse,
      sessionKey: rawSessionKey,
      client: params.client,
      idempotencyKey,
      entersQueue: true,
    });
    if (!accepted.ok) {
      return { ok: false, error: uiResponseRefusalError(accepted) };
    }
    press = accepted;
  }
  let queued = false;
  try {
    const result = await enqueueComposerRow(params);
    queued = result.ok;
    return result;
  } finally {
    if (queued) {
      noteCardPressQueued(press, idempotencyKey);
    } else {
      press.release();
    }
  }
}

async function enqueueComposerRow(params: EnqueueComposerMessageParams): Promise<EnqueueComposerMessageResult> {
  const rawSessionKey = params.sessionKey.trim();
  const loaded = loadSessionEntry(rawSessionKey);
  const canonicalKey = loaded.canonicalKey;
  const damagedChat = damagedChatOf(loaded);
  if (damagedChat) {
    return { ok: false, error: damagedChatRefusal(damagedChat) };
  }
  const idempotencyKey = params.idempotencyKey.trim();
  const cfg = loadConfig();

  if (
    await isDuplicateComposerIdempotencyKey({
      canonicalKey,
      rawSessionKey,
      idempotencyKey,
    })
  ) {
    return { ok: false, error: duplicateMessageIdError() };
  }

  let message = params.text;
  let displayText =
    typeof params.displayText === "string" && params.displayText.trim().length > 0
      ? params.displayText.trim()
      : undefined;
  const rawAttachments = params.attachments;

  if (!message.trim() && (!rawAttachments || rawAttachments.length === 0)) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "message text or attachments are required"),
    };
  }

  // A pool rides here as it rides the `agent` RPC (`agent.ts`): a new chat's first message carries the pick, a voice
  // note included. Accepted by the parser, then held to the owner-connection bar below.
  const parsedSessionOverrides = parseChatSessionOverrides(params.sessionOverrides, { composerQueue: true });
  if (!parsedSessionOverrides.ok) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, parsedSessionOverrides.message),
    };
  }

  if (isChatUiClient(params.client?.connect?.client) && message.trim()) {
    const placed = await placeJailedChatWebUploads({ cfg, sessionKey: canonicalKey, message });
    if (placed !== message) {
      if (displayText === message) {
        displayText = placed;
      }
      message = placed;
    }
  }

  const inlineUserText = extractInlineUserTextForLimit(message);
  const inlineRejection = inlineUserText ? getInlineUserTurnRejection(inlineUserText) : undefined;
  if (inlineRejection) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, formatInlineUserTurnRejection(inlineRejection)),
      inlineRejection,
    };
  }

  const isSoftwareCaller = isPlatformCallerClient(params.client);
  const nonOwnerDevice = isNonOwnerDeviceConnection(params.client);
  const hostedChat = isA2aHostedChat(canonicalKey);
  if (nonOwnerDevice && (hostedChat || isA2aHostedSessionKeyShape(canonicalKey))) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may queue a message in a hosted chat.", {
        details: { reason: "owner_only" },
      }),
    };
  }
  const hostedOwner = !isSoftwareCaller && !nonOwnerDevice && hostedChat;
  if (!isSoftwareCaller && hostedChat && a2aHostedCrossing(canonicalKey) === "capture") {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, A2A_CAPTURE_CHAT_OWNER_REFUSAL, {
        details: { reason: "no_return_channel" },
      }),
    };
  }

  const hasModelOverride =
    parsedSessionOverrides.value?.model !== undefined || parsedSessionOverrides.value?.autoModel === true;
  const pickedModel = parsedSessionOverrides.value?.model;
  if (hasModelOverride && !canClientAuthorizeModelOverride(params.client)) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        "model override is not authorized for this caller",
        pickedModel ? { details: pickedModelRefusedDetails(pickedModel) } : undefined,
      ),
    };
  }

  // The account pool a chat starts on is the operator's own choice (`poolAssignedBy: "operator"`), so it is stamped
  // only for the connection that carries owner authority by itself: the same bar as the owner steer stamp
  // (`composerSteerProvenance`), which no client the runtime marked meets (the queue's own dispatch, a harness's API key,
  // an app, a phone on a platform token), and no runtime backend client either (`isOwnerConnectionForPoolPick`: the
  // loopback tool client, a plugin route's). Anyone else's pool is refused here, and an unstamped pool is refused again
  // at dispatch.
  const requestsPool =
    parsedSessionOverrides.value !== undefined &&
    (parsedSessionOverrides.value.poolId !== undefined ||
      parsedSessionOverrides.value.poolCoversChildren !== undefined);
  const {
    editor: composerAuthor,
    steerProvenance: editorSteerProvenance,
    hostedOwnerTurn,
  } = composerRowEditor(params.client, canonicalKey);
  if (
    requestsPool &&
    (editorSteerProvenance === undefined || hostedOwner || !isOwnerConnectionForPoolPick(params.client))
  ) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "account pool overrides are not authorized for this caller", {
        details: picksRefusedDetails("poolId"),
      }),
    };
  }

  // The operator's own connection wrote this text: the row's `operatorConnection` stamp, and who may start the chat.
  // A row that already states its provenance (hosted owner, app, software caller, non-owner device) keeps exactly that,
  // and no stamp. A write-only connection's hosted-chat row carries non-owner device provenance, without the owner-turn
  // stamp, and edits only rows of its own kind.
  const steerProvenance = hostedOwner ? undefined : editorSteerProvenance;
  const operatorConnection = steerProvenance !== undefined && isOwnerConnectionForPoolPick(params.client);
  const namedPlace = parsedSessionOverrides.value?.runOn;
  if (namedPlace && !asksForAutoRunOn(namedPlace) && !operatorConnection) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "runOn overrides are not authorized for this caller.", {
        details: picksRefusedDetails("runOn"),
      }),
    };
  }
  const extractedFromText = extractAttachmentManifestFromText(message);
  const rawWorkspaceRefs = extractWorkspaceAttachmentRefsFromAttachments(rawAttachments);
  const targetAgentId = resolveAgentIdFromSessionKey(canonicalKey);
  let workspaceRefsFromAttachments = rawWorkspaceRefs;
  if (isChatUiClient(params.client?.connect?.client) && rawWorkspaceRefs.length > 0) {
    await requireChatAttachmentRefsAccess(rawWorkspaceRefs, {
      agentId: targetAgentId,
      sessionKey: canonicalKey,
    });
    workspaceRefsFromAttachments = extractAttachmentManifestFromText(
      await placeJailedChatWebUploads({
        cfg,
        sessionKey: canonicalKey,
        message: appendAttachmentManifestToText("", rawWorkspaceRefs),
      }),
    ).attachments;
  }
  const allWorkspaceRefs = mergeAttachmentManifestRefs(extractedFromText.attachments, workspaceRefsFromAttachments);
  // Match `webchatTranscribableAttachments`: only microphone voice notes
  // (`origin === "voice-recorder"`) are transcribed automatically. Paperclip
  // audio stays in `<chat-attachments>` as an ordinary workspace file.
  const audioWorkspaceRefs = allWorkspaceRefs
    .filter(isVoiceRecording)
    .map((ref) => ({ ...ref, size: ref.size > 0 ? ref.size : 1 }));
  if (allWorkspaceRefs.length > 0) {
    await requireChatAttachmentRefsAccess(allWorkspaceRefs, {
      agentId: targetAgentId,
      sessionKey: canonicalKey,
    });
  }
  const appSender = appSenderFields(params.client);
  const isSlashCommand =
    !params.uiResponse &&
    !isSoftwareCaller &&
    !nonOwnerDevice &&
    appSender.textMayCommand &&
    message.trimStart().startsWith("/") &&
    Boolean(resolveTextCommand(message, cfg));

  const newSessionMessageOrigin =
    nonOwnerDevice || appIsTheOperator(params.client) === false ? ("api" as const) : undefined;
  const {
    refusal,
    details,
    picks: queuedPicks,
  } = await startChatForQueuedMessage({
    cfg,
    sessionKey: canonicalKey,
    messageId: idempotencyKey,
    isCommand: isSlashCommand,
    byOperator: operatorConnection,
    ...(newSessionMessageOrigin ? { newSessionMessageOrigin } : {}),
    refuseStartOnArc: firstModelCheck({
      client: params.client,
      cfg,
      sessionKey: canonicalKey,
      picks: parsedSessionOverrides.value,
      readEntry: () => loadSessionEntry(canonicalKey).entry,
      loadGatewayModelCatalog: params.loadGatewayModelCatalog,
    }),
    ...(parsedSessionOverrides.value ? { sessionOverrides: parsedSessionOverrides.value } : {}),
    ...(params.loadGatewayModelCatalog ? { loadGatewayModelCatalog: params.loadGatewayModelCatalog } : {}),
    // A command is no request to choose a model for.
    ...(audioWorkspaceRefs.length === 0 && inlineUserText?.trim() && !isControlCommandMessage(message, cfg)
      ? { prompt: inlineUserText.trim() }
      : {}),
  });
  if (refusal) {
    return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, refusal, details ? { details } : undefined) };
  }

  // Each stamp speaks for a pick still on the row: the queue refuses a row stamped for one it doesn't hold.
  const stampedFor = { kind: "user", sessionOverrides: queuedPicks };

  const requiresDedicatedTurn =
    isSlashCommand ||
    params.steer === false ||
    parsedSessionOverrides.value !== undefined ||
    hasInlineAttachmentBytes(rawAttachments) ||
    params.uiResponse !== undefined;
  const steerMode: SessionInputSteerMode = requiresDedicatedTurn ? "defer" : "interrupt";

  const extraSystemPrompt =
    !nonOwnerDevice && typeof params.extraSystemPrompt === "string" && params.extraSystemPrompt.trim().length > 0
      ? params.extraSystemPrompt
      : undefined;

  const statedProvenance = composerStatedProvenance(params.client, canonicalKey);

  const service = resolveComposerQueueService();
  const enqueued = service.enqueueComposerMessage({
    delivery: {
      sessionKey: canonicalKey,
      idempotencyKey,
      input: {
        kind: "user",
        text: message,
        ...(displayText ? { displayText } : {}),
        inlineTextBytes: Buffer.byteLength(inlineUserText ?? message, "utf8"),
        ...(statedProvenance ? { inputProvenance: statedProvenance } : {}),
        ...(queuedPicks ? { sessionOverrides: queuedPicks } : {}),
        ...(audioWorkspaceRefs.length > 0 ? { attachments: audioWorkspaceRefs } : {}),
        ...(rawAttachments && rawAttachments.length > 0 ? { composerAttachments: rawAttachments } : {}),
        ...(params.uiResponse !== undefined ? { uiResponse: params.uiResponse } : {}),
        ...(isSlashCommand ? { isSlashCommand: true } : {}),
        ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
      },
      steerMode,
    },
    ...(displayText ? { displayText } : {}),
    ...(rawAttachments && rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
    steerMode,
    ...(requestsSessionModelOverride(stampedFor) ? { modelOverrideAuthorized: true as const } : {}),
    ...(requestsSessionPoolOverride(stampedFor) ? { poolOverrideAuthorized: true as const } : {}),
    ...(hostedOwnerTurn ? { ownerTurnAuthorized: true as const } : {}),
    ...(steerProvenance ? { steerProvenance } : {}),
    ...(operatorConnection ? { operatorConnection: true as const } : {}),
    ...(operatorConnection && !isA2aHostedSessionKeyShape(canonicalKey) && isPrimaryOwnerClient(params.client)
      ? { primaryOperatorQueued: true as const }
      : {}),
    ...(operatorConnection && Array.isArray(params.client?.connect?.scopes) && params.client.connect.scopes.length > 0
      ? { gatewayClientScopes: [...params.client.connect.scopes] }
      : {}),
    ...(operatorConnection && params.client?.connect?.device?.id?.trim()
      ? { gatewayClientDeviceId: params.client.connect.device.id.trim() }
      : {}),
    // Only `enqueueComposerQueueMessage` reaches here with a press, once the card's door has accepted it.
    ...(params.uiResponse !== undefined ? { cardPressAccepted: true as const } : {}),
    composerAuthor,
  });

  if (enqueued.status !== "queued" || !enqueued.item) {
    return { ok: false, error: duplicateMessageIdError() };
  }
  const appOwner = appIsTheOperator(params.client);
  const internal = params.client?.internal;
  if (!isSoftwareCaller && appOwner !== false && !internal?.apiKeyCaller && !internal?.localRuntimeCapability) {
    recordChatGeneration({ sessionKey: canonicalKey, agentId: targetAgentId, warn: () => {} });
    if (shouldRecordQueuedPersonParticipation({ client: params.client, appIsOwner: appOwner })) {
      await recordOperatorParticipation({
        sessionKey: canonicalKey,
        agentId: targetAgentId,
        client: params.client,
        onlyIfEmpty: true,
      }).catch(() => {});
    }
  }
  return { ok: true, item: enqueued.item, queue: enqueued.queue };
}

function resolveHeldChatTitle(
  sessionKey: string,
  indexed?: { title?: string | null; pinLabel?: string | null } | null,
): string | undefined {
  const candidates = [indexed?.pinLabel, indexed?.title];
  for (const raw of candidates) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed && trimmed.toLowerCase() !== "new chat") {
      return trimmed;
    }
  }
  const entry = loadSessionEntry(sessionKey).entry;
  for (const raw of [entry?.title, entry?.displayName, entry?.label]) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed && trimmed.toLowerCase() !== "new chat") {
      return trimmed;
    }
  }
  return undefined;
}

export const chatQueueHandlers: GatewayRequestHandlers = {
  "chat.queue.held": ({ params, respond }) => {
    const candidate = params === undefined ? {} : params;
    if (!validateChatQueueHeldParams(candidate)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.held params: ${formatValidationErrors(validateChatQueueHeldParams.errors)}`,
        ),
      );
      return;
    }
    const filterProjectId = candidate.projectId?.trim() || undefined;
    const heldRows = listHeldFailedComposerQueuesForGateway();
    if (heldRows.length === 0) {
      respond(true, { items: [] }, undefined);
      return;
    }
    let projectIdsByKey = new Map<string, string>();
    let projectNamesById = new Map<string, string>();
    try {
      projectIdsByKey = getSessionProjectIds(heldRows.map((row) => row.sessionKey));
      projectNamesById = new Map(listProjects().map((project) => [project.id, project.name]));
    } catch {
      // Isolated tests without project store keep held rows without project metadata.
    }
    const items = [];
    for (const row of heldRows) {
      let indexed: {
        title?: string | null;
        pinLabel?: string | null;
        projectId?: string | null;
        agentId?: string | null;
      } | null = null;
      try {
        indexed = sessionIndexGet(row.sessionKey);
      } catch {
        indexed = null;
      }
      const projectId = projectIdsByKey.get(row.sessionKey) ?? indexed?.projectId ?? undefined;
      if (filterProjectId && projectId !== filterProjectId) {
        continue;
      }
      const projectName = projectId ? projectNamesById.get(projectId) : undefined;
      const agentId = indexed?.agentId?.trim() || parseAgentSessionKey(row.sessionKey)?.agentId || undefined;
      const chatTitle = resolveHeldChatTitle(row.sessionKey, indexed);
      items.push({
        sessionKey: row.sessionKey,
        ...(agentId ? { agentId } : {}),
        ...(chatTitle ? { chatTitle } : {}),
        ...(projectId ? { projectId } : {}),
        ...(projectName ? { projectName } : {}),
        heldCount: row.heldCount,
        deliveryIssue: row.deliveryIssue,
        hasAttachments: row.hasAttachments,
        updatedAt: row.updatedAt,
      });
    }
    respond(true, { items }, undefined);
  },

  "chat.queue.list": ({ params, respond }) => {
    if (!validateChatQueueListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.list params: ${formatValidationErrors(validateChatQueueListParams.errors)}`,
        ),
      );
      return;
    }
    const { sessionKey } = params;
    const canonicalKey = loadSessionEntry(sessionKey).canonicalKey;
    respond(true, readComposerQueueSnapshotForSession(canonicalKey), undefined);
  },

  "chat.queue.enqueue": async ({ params, respond, context, client, isWebchatConnect }) => {
    if (!validateChatQueueEnqueueParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.enqueue params: ${formatValidationErrors(validateChatQueueEnqueueParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    const cfg = loadConfig();
    if (rejectReservedEngramSessionMutation({ sessionKey: p.sessionKey, config: cfg, respond })) {
      return;
    }
    const loadedSession = loadSessionEntry(p.sessionKey);
    const canonicalKey = loadedSession.canonicalKey;
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalKey) || isA2aHostedChat(canonicalKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }

    // Stop still reaches a turn that is running in a damaged chat: the page sends it here while one runs.
    const stops = p.kind !== "session-settings" && !p.attachments?.length && isChatStopCommandText(p.text ?? "");
    const damagedChat = stops ? undefined : damagedChatOf(loadedSession);
    if (damagedChat) {
      respond(false, undefined, damagedChatRefusal(damagedChat));
      return;
    }

    if (p.kind === "session-settings") {
      if (!hasAdminScope(client)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `missing scope: ${ADMIN_SCOPE}`));
        return;
      }
      if (
        rejectWebchatSessionMutation({
          action: "patch",
          client,
          isWebchatConnect,
          respond,
        })
      ) {
        return;
      }
      const patch = p.patch ?? {};
      const unsetFields = p.unsetFields ?? [];
      if (Object.hasOwn(patch, "scheduledJobMakers") || unsetFields.includes("scheduledJobMakers")) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, SCHEDULED_JOB_MAKERS_NOT_STATED));
        return;
      }
      // A queued settings patch is a client's: who chose a pinned account is the spawn's to say alone.
      if (Object.hasOwn(patch, "accountPinSource") || unsetFields.includes("accountPinSource")) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, ACCOUNT_PIN_SOURCE_NOT_STATED));
        return;
      }
      if (Object.hasOwn(patch, "scheduledJobs") || unsetFields.includes("scheduledJobs")) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "chat.queue.enqueue cannot patch scheduledJobs"),
        );
        return;
      }
      const validationCandidate: Record<string, unknown> = {
        key: p.sessionKey,
        ...patch,
      };
      for (const field of unsetFields) {
        validationCandidate[field] = null;
      }
      if (!validateSessionsPatchParams(validationCandidate)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid session-settings patch: ${formatValidationErrors(validateSessionsPatchParams.errors)}`,
          ),
        );
        return;
      }
      if (
        rejectUnregisteredAgentSession({
          cfg,
          sessionKey: canonicalKey,
          action: "patch",
          respond,
          entry: loadedSession.entry,
          allowAcpSessionCreate: client?.internal?.allowAcpSessionCreate === true,
          rawSessionKey: p.sessionKey,
        })
      ) {
        return;
      }
      if (
        await isDuplicateComposerIdempotencyKey({
          canonicalKey,
          rawSessionKey: p.sessionKey,
          idempotencyKey: p.idempotencyKey,
        })
      ) {
        respond(false, undefined, duplicateMessageIdError());
        return;
      }
      const service = resolveComposerQueueService();
      const res = service.upsertComposerSessionSettings({
        sessionKey: canonicalKey,
        idempotencyKey: p.idempotencyKey,
        patch,
        unsetFields,
        // A settings row has no text or provenance of its own: record who queued it, as an editor is judged.
        author: composerRowEditor(client, canonicalKey).editor,
      });
      if (res.status === "duplicate" || res.status === "processed" || res.status === "dropped") {
        respond(false, undefined, duplicateMessageIdError());
        return;
      }
      respond(true, { ok: true, ...(res.item ? { item: res.item } : {}), queue: res.queue }, undefined);
      return;
    }

    const text = p.text ?? "";
    const attachments = p.attachments;
    if ((!attachments || attachments.length === 0) && isChatStopCommandText(text)) {
      const stopResult = abortSessionRunsForComposerStop({
        context,
        client,
        sessionKey: p.sessionKey,
        canonicalKey,
      });
      if (!stopResult.ok) {
        respond(false, undefined, stopResult.error);
        return;
      }
      respond(
        true,
        {
          ok: true,
          stopped: true,
          aborted: stopResult.aborted,
          runIds: stopResult.runIds,
          queue: stopResult.queue,
        },
        undefined,
      );
      return;
    }

    try {
      const result = await enqueueComposerQueueMessage({
        sessionKey: p.sessionKey,
        idempotencyKey: p.idempotencyKey,
        text,
        ...(p.displayText !== undefined ? { displayText: p.displayText } : {}),
        ...(attachments !== undefined ? { attachments } : {}),
        ...(p.extraSystemPrompt !== undefined ? { extraSystemPrompt: p.extraSystemPrompt } : {}),
        ...(p.sessionOverrides !== undefined ? { sessionOverrides: p.sessionOverrides } : {}),
        ...(p.uiResponse !== undefined ? { uiResponse: p.uiResponse } : {}),
        ...(p.steer !== undefined ? { steer: p.steer } : {}),
        client,
        loadGatewayModelCatalog: context.loadGatewayModelCatalog,
      });
      if (!result.ok) {
        if (result.inlineRejection) {
          respondInlineUserTurnRejection(respond, result.inlineRejection);
          return;
        }
        respond(false, undefined, result.error);
        return;
      }
      respond(true, { ok: true, item: result.item, queue: result.queue }, undefined);
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, error instanceof Error ? error.message : "Could not enqueue message"),
      );
    }
  },

  "chat.queue.edit": ({ params, respond, client }) => {
    if (!validateChatQueueEditParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.edit params: ${formatValidationErrors(validateChatQueueEditParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    if (rejectReservedEngramSessionMutation({ sessionKey: p.sessionKey, config: loadConfig(), respond })) {
      return;
    }
    const canonicalKey = loadSessionEntry(p.sessionKey).canonicalKey;
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalKey) || isA2aHostedChat(canonicalKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }
    const inlineUserText = extractInlineUserTextForLimit(p.text);
    const inlineRejection = inlineUserText ? getInlineUserTurnRejection(inlineUserText) : undefined;
    if (inlineRejection) {
      respondInlineUserTurnRejection(respond, inlineRejection);
      return;
    }
    const service = resolveComposerQueueService();
    const { editor, steerProvenance } = composerRowEditor(client, canonicalKey);
    const res = service.editComposerItem({
      sessionKey: canonicalKey,
      idempotencyKey: p.idempotencyKey,
      text: p.text,
      ...(p.displayText !== undefined ? { displayText: p.displayText } : {}),
      ...(steerProvenance ? { steerProvenance } : {}),
      ...(steerProvenance && isOwnerConnectionForPoolPick(client) ? { operatorConnection: true as const } : {}),
      ...(steerProvenance &&
      isOwnerConnectionForPoolPick(client) &&
      !isA2aHostedSessionKeyShape(canonicalKey) &&
      isPrimaryOwnerClient(client)
        ? { primaryOperatorQueued: true as const }
        : {}),
      ...(steerProvenance &&
      isOwnerConnectionForPoolPick(client) &&
      Array.isArray(client?.connect?.scopes) &&
      client.connect.scopes.length > 0
        ? { gatewayClientScopes: [...client.connect.scopes] }
        : {}),
      ...(steerProvenance && isOwnerConnectionForPoolPick(client) && client?.connect?.device?.id?.trim()
        ? { gatewayClientDeviceId: client.connect.device.id.trim() }
        : {}),
      // The keep rule is the mint rule (`enqueueComposerQueueMessage`): the owner's steer stamp and the owner's own
      // connection, never a runtime backend client that happens to meet the steer bar.
      ...(steerProvenance && isOwnerConnectionForPoolPick(client) ? { keepsPoolStamp: true as const } : {}),
      // So is the model stamp's (`enqueueComposerQueueMessage`): an editor that could not queue the override itself
      // leaves it unstamped.
      ...(canClientAuthorizeModelOverride(client) ? { keepsModelStamp: true as const } : {}),
      editor,
    });
    if (!res.ok && res.reason === COMPOSER_QUEUE_NOT_AUTHOR_REASON) {
      respond(false, undefined, notAuthorError("edit"));
      return;
    }
    respond(true, res, undefined);
  },

  "chat.queue.remove": async ({ params, respond, client }) => {
    if (!validateChatQueueRemoveParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.remove params: ${formatValidationErrors(validateChatQueueRemoveParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    if (rejectReservedEngramSessionMutation({ sessionKey: p.sessionKey, config: loadConfig(), respond })) {
      return;
    }
    const canonicalKey = loadSessionEntry(p.sessionKey).canonicalKey;
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalKey) || isA2aHostedChat(canonicalKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }
    const service = resolveComposerQueueService();
    const res = await service.removeComposerItem({
      sessionKey: canonicalKey,
      idempotencyKey: p.idempotencyKey,
      editor: composerRowEditor(client, canonicalKey).editor,
    });
    if (res.cancelled) {
      respond(
        true,
        {
          cancelled: true,
          removedKind: res.removedKind,
          ...(res.removedPatch ? { removedPatch: res.removedPatch } : {}),
          queue: res.queue,
        },
        undefined,
      );
      return;
    }
    if (res.reason === COMPOSER_QUEUE_NOT_AUTHOR_REASON) {
      respond(false, undefined, notAuthorError("remove"));
      return;
    }
    respond(true, { cancelled: false, reason: res.reason, queue: res.queue }, undefined);
  },

  "chat.queue.clear": ({ params, respond, client }) => {
    if (!validateChatQueueClearParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.clear params: ${formatValidationErrors(validateChatQueueClearParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    if (rejectReservedEngramSessionMutation({ sessionKey: p.sessionKey, config: loadConfig(), respond })) {
      return;
    }
    const canonicalKey = loadSessionEntry(p.sessionKey).canonicalKey;
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalKey) || isA2aHostedChat(canonicalKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }
    const service = resolveComposerQueueService();
    // Only the rows this connection may touch; `keptNotAuthorCount` says how many waiting rows were someone else's.
    const res = service.clearComposerQueue({
      sessionKey: canonicalKey,
      editor: composerRowEditor(client, canonicalKey).editor,
    });
    respond(true, res, undefined);
  },

  "chat.queue.pause": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may pause the composer queue.", {
          details: { code: "owner_only" },
        }),
      );
      return;
    }
    if (!validateChatQueuePauseParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.pause params: ${formatValidationErrors(validateChatQueuePauseParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    if (rejectReservedEngramSessionMutation({ sessionKey: p.sessionKey, config: loadConfig(), respond })) {
      return;
    }
    const canonicalKey = loadSessionEntry(p.sessionKey).canonicalKey;
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalKey) || isA2aHostedChat(canonicalKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }
    const service = resolveComposerQueueService();
    const res = service.pauseComposerQueue({
      sessionKey: canonicalKey,
      pauseReason: "user",
      revertUnread: false,
    });
    respond(true, res, undefined);
  },

  "chat.queue.resume": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may resume the composer queue.", {
          details: { code: "owner_only" },
        }),
      );
      return;
    }
    if (!validateChatQueueResumeParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.resume params: ${formatValidationErrors(validateChatQueueResumeParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    if (rejectReservedEngramSessionMutation({ sessionKey: p.sessionKey, config: loadConfig(), respond })) {
      return;
    }
    const canonicalKey = loadSessionEntry(p.sessionKey).canonicalKey;
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalKey) || isA2aHostedChat(canonicalKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }
    const service = resolveComposerQueueService();
    if (p.idempotencyKey !== undefined) {
      const res = service.resumeComposerQueue({
        sessionKey: canonicalKey,
        idempotencyKey: p.idempotencyKey,
      });
      respond(true, res, undefined);
      return;
    }
    const clearedWait = await import("../session-cooldown-wake.runtime.js")
      .then(({ clearSessionCooldownWait }) => clearSessionCooldownWait(canonicalKey))
      .catch(() => false);
    const res = service.resumeComposerQueue({ sessionKey: canonicalKey });
    if (clearedWait) {
      const connIds = context?.getSessionEventSubscriberConnIds?.();
      if (connIds && connIds.size > 0) {
        context?.broadcastToConnIds?.(
          "sessions.changed",
          { sessionKey: canonicalKey, phase: "patch", ts: Date.now() },
          connIds,
          { dropIfSlow: true },
        );
      }
    }
    respond(true, res, undefined);
  },

  "chat.queue.reorder": ({ params, respond, client }) => {
    if (!validateChatQueueReorderParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.queue.reorder params: ${formatValidationErrors(validateChatQueueReorderParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    if (rejectReservedEngramSessionMutation({ sessionKey: p.sessionKey, config: loadConfig(), respond })) {
      return;
    }
    const canonicalKey = loadSessionEntry(p.sessionKey).canonicalKey;
    const appRefusal = appHostedChatRefusal(
      client,
      () => isA2aHostedSessionKeyShape(canonicalKey) || isA2aHostedChat(canonicalKey),
    );
    if (appRefusal) {
      respond(false, appRefusal.payload, appRefusal.error);
      return;
    }
    const service = resolveComposerQueueService();
    const res = service.reorderComposerQueue({
      sessionKey: canonicalKey,
      orderedIds: p.orderedIds,
      // Rows this connection may not touch stay where they are, as barriers: no error, as for in-flight rows.
      editor: composerRowEditor(client, canonicalKey).editor,
    });
    respond(true, res, undefined);
  },
};
