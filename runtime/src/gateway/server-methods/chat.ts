import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { isA2aHostedChat } from "../../a2a/conversation/admission.js";
import { cancelA2aDirectChatTurns } from "../../a2a/conversation/cancel.js";
import { resetA2aChainsForLocalTurn } from "../../a2a/conversation/local-actor.js";
import { sendA2aConversationMessage } from "../../a2a/conversation/outbound.js";
import { describeA2aExecutionRefusal, resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import { prepareA2aOutgoingFiles } from "../../a2a/files/conversation-files-offer.js";
import { type AbortReason, makeAbortReason } from "../../agents/abort-reason.js";
import { keepStartAuto, startRowOf } from "../../agents/agent-harness/auto-before-start.js";
import { openHarnessAgentChat } from "../../agents/agent-harness/open-chat.js";
import { noticePassedOverHarness } from "../../agents/agent-harness/passed-over-harness-notice.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { stampSessionOwnerAuthority } from "../../agents/command/session-store.js";
import { harnessTurnModel } from "../../agents/harness-chat-model/chat-models.js";
import { isModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import {
  discardPendingChatAbortPersistence,
  queuePendingChatAbortPersistence,
} from "../../agents/pi-embedded-runner/chat-abort-persistence.js";
import { resolveSessionLane } from "../../agents/pi-embedded-runner/lanes.js";
import { isSessionRunQueued } from "../../agents/pi-embedded-runner/queued-runs.js";
import {
  abortEmbeddedPiRunFor,
  findActiveEmbeddedRunForChat,
  isEmbeddedPiRunActive,
} from "../../agents/pi-embedded-runner/runs.js";
import { rewriteTranscriptEntriesInSessionFile } from "../../agents/pi-embedded-runner/transcript-rewrite.js";
import { aliasGatewayEntry, dropGatewayEntry, markGatewayEntry } from "../../agents/pi-embedded-runner/turn-timing.js";
import { chatRoutingContext } from "../../agents/routing/chat-context.js";
import { sessionModelChosenBy } from "../../agents/routing/chosen-by.js";
import { buildSessionRouteDecision, resolveSessionTemporaryFallback } from "../../agents/routing/route-decision.js";
import { resolveRoute } from "../../agents/routing/router.js";
import { resolvedPoolOfRoute } from "../../agents/routing/session-pool-rule.js";
import { isAuthorizedSessionAgent } from "../../agents/session-agent-authority.js";
import { isSessionWaitingForComputer } from "../../agents/session-input/computer-wait.js";
import {
  countSessionInputQueueRows,
  hasActiveQueuedSessionInput,
  readSessionCooldownWait,
} from "../../agents/session-input/store.js";
import {
  connectionCarriesOwnerAuthority,
  resolveSessionOwnerAuthority,
  shouldStampSessionOwnerAuthority,
} from "../../agents/session-owner-authority.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { storedOwnerMarkCounts } from "../../agents/tools/policy/inside-session.js";
import { resolveRunWorkspaceDir } from "../../agents/workspace-run.js";
import { appCascadeFilter, appIsTheOperator, appSenderFields } from "../../apps/permissions/index.js";
import { isControlCommandMessage } from "../../auto-reply/command-detection.js";
import { resolveTextCommand } from "../../auto-reply/commands-registry.js";
import { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { stopSubagentsForRequesterYielding } from "../../auto-reply/reply/abort.js";
import { acpSessionStopAdminRefusal } from "../../auto-reply/reply/commands-acp/gate.js";
import { cancelPendingFollowupRuns, isQueuedFollowupCancelledError } from "../../auto-reply/reply/queue.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { recordExternalUserActivity } from "../../chat-catalog/store.js";
import { loadConfig } from "../../config/config.js";
import { mergeSessionEntry, updateSessionStoreKeys } from "../../config/sessions.js";
import { shownChatFastMode } from "../../config/sessions/chat-fast-mode.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { attachChatUiConnToSessionRuns, registerAgentRunContext } from "../../infra/agent-events.js";
import { notePersonActivity } from "../../infra/person-activity.js";
import { traceChat } from "../../logging/chat-trace.js";
import { getStuckTurnNotice } from "../../logging/diagnostic.js";
import { RECORDING_TRANSCRIPTION_FAILED } from "../../media-understanding/recording-transcription-messages.js";
import { type SavedMedia, saveMediaBuffer } from "../../media/store.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createChannelReplyPipeline } from "../../plugin-sdk/channel-reply-pipeline.js";
import {
  CommandLaneClearedError,
  CommandLaneWithdrawnError,
  getQueuedCommandCount,
} from "../../process/command-queue.js";
import { getTurnHoldForSession, isSessionWaitingInTurnBudget } from "../../process/turn-budget.js";
import { isAcpSessionKey } from "../../routing/session-key.js";
import { extractAttachmentManifestFromText } from "../../sessions/chat-attachment-manifest-codec.js";
import { chatRowHasStarted } from "../../sessions/chat-started.js";
import { resolveGonePlanPinFallback } from "../../sessions/gone-plan-pin.js";
import { HARNESS_REFUSAL_FIELD } from "../../sessions/harness-refusal-row.js";
import { harnessSubagentSendRefusal } from "../../sessions/harness-subagent.js";
import {
  HARNESS_DRIVER_NOT_STATED,
  inputProvenanceAllowsCommands,
  INTER_SESSION_NOT_STATED,
  normalizeInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { placeJailedChatWebUploads } from "../../sessions/jailed-chat-web-uploads.js";
import { upgradeLegacySessionVersion } from "../../sessions/legacy-session-version.js";
import { splitExplicitModelRef } from "../../sessions/model-overrides.js";
import { hasModelWalkErrorText } from "../../sessions/owner-failure-redaction.js";
import { picksRefusedDetails } from "../../sessions/picked-model-refused.js";
import { reconcileSessionModelPin } from "../../sessions/reconcile-model-pin.js";
import { visibleRepinNotice } from "../../sessions/repin-notice-delivery.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { isA2aSessionKeyShape, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { openTranscriptSync, refuseTranscriptLink } from "../../sessions/transcript-file.js";
import { SCHEDULED_JOB_MAKERS_NOT_STATED } from "../../sessions/turn-scheduled-jobs.js";
import { resolveVerifiedWebUploadAttachmentPaths } from "../../sessions/web-upload-attachment-paths.js";
import {
  isPrimaryOwnerClient,
  recordOperatorParticipation,
  shouldRecordChatSendParticipation,
} from "../../sidebar/operator-participation.js";
import { acceptUiResponseAtDoor, type UiResponseAcceptance, uiResponseRefusalError } from "../../ui-cards/index.js";
import { stripInlineDirectiveTagsFromMessageForDisplay } from "../../utils/directive-tags.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isChatUiClient,
  isGatewayCliClient,
  isWebchatClient,
  normalizeGatewayClientName,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { peekAcceptPending } from "../accept-pending.js";
import { markRunEnded, prepareGatewayRestartRecoveryForOperatorTurn } from "../active-runs.js";
import { resolveCallerIdentity } from "../api-key-caller.js";
import { appProjectLookup } from "../app-project-lookup.js";
import { peekAutoContinuationPending } from "../auto-continuation.js";
import {
  abortChatRunById,
  broadcastChatAborted,
  type ChatAbortControllerEntry,
  type ChatAbortOps,
  isChatStopCommandText,
  resolveChatRunExpiresAtMs,
} from "../chat-abort.js";
import { type ChatImageContent, parseMessageWithAttachments } from "../chat-attachments.js";
import { readHistoryPageAsync } from "../chat-history-index.js";
import { buildChatRequestFailureMessage, persistChatRequestFailureInSessionLane } from "../chat-request-failure.js";
import { stripEnvelopeFromMessage } from "../chat-sanitize.js";
import { chatStartRefusedError } from "../chat-start-refusal.js";
import {
  clearCooldownWaitOnStopForSession,
  getGatewayComposerQueueService,
  readComposerQueueSnapshotForSession,
} from "../composer-queue-runtime.js";
import { findDamagedChatTranscript } from "../damaged-chat-history.js";
import { damagedChatOf, damagedChatRefusal } from "../damaged-chat-refusal.js";
import { holdingChatStart } from "../first-message-order.js";
import {
  appendInlineUserTurnRejectionSystemEntry,
  buildInlineUserTurnRejectionDetails,
  extractInlineUserTextForLimit,
  formatInlineUserTurnRejection,
  getInlineUserTurnRejection,
} from "../inline-user-turn-limit.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import {
  filterMessagesForClient,
  isOwnerVisibilityClient,
  markOwnerFailureChatErrorPayload,
  redactDedupeEntryForClient,
} from "../owner-failure-visibility.js";
import { ensurePlatformCallerNewSessionEntry } from "../platform-caller-session.js";
import {
  checkPlatformCallerSessionAccess,
  consumePlatformCallerAgentTurnBudget,
  isPlatformCallerClient,
  peekPlatformCallerAgentTurnBudget,
  platformCallerManageWsError,
  platformCallerRateLimitWsError,
  platformCallerSenderFields,
  platformCallerSessionStarter,
} from "../platform-caller.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
  hasGatewayClientCap,
} from "../protocol/client-info.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateChatAbortParams,
  validateChatActivityParams,
  validateChatHistoryParams,
  validateChatInjectParams,
  validateChatSendParams,
} from "../protocol/index.js";
import type { SessionOverrides } from "../protocol/schema/agent.js";
import { CHAT_SEND_SESSION_KEY_MAX_LENGTH } from "../protocol/schema/primitives.js";
import { resolveSessionActivity } from "../session-activity.js";
import { resolveCooldownAccountDisplayName } from "../session-cooldown-release.js";
import { liftSessionHalt } from "../session-lifecycle-state.js";
import {
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
  resolveSessionThinkingState,
  resolveSessionTranscriptCandidates,
} from "../session-utils.js";
import { formatForLog } from "../ws-log.js";
import { transcribeAudioAttachments, webchatTranscribableAttachments } from "./agent-audio-transcription.js";
import { isDirectOwnerOperatorCaller } from "./agent-config-writer.js";
import { ensureAgentRunTracking, readAgentRunTerminalOutcome } from "./agent-job.js";
import { injectTimestamp, timestampOptsFromConfig } from "./agent-timestamp.js";
import { setGatewayDedupeEntry } from "./agent-wait-dedupe.js";
import { normalizeRpcAttachmentsToChatAttachments } from "./attachment-normalize.js";
import { acpBridgeProvenanceRefusal } from "./chat-acp-bridge.js";
import { recordChatGeneration } from "./chat-generation.js";
import { sendHarnessChatMessage } from "./chat-send-harness.js";
import { chatReplyIsHarnessRefusal, chatSendReplyIsHarnessTurn, chatSendReplyText } from "./chat-send-reply-text.js";
import { sanitizeChatSendMessageInput } from "./chat-send-sanitize.js";
import { chatAccountBilling } from "./chat-served-billing.js";
import {
  appendAssistantTranscriptMessage,
  appendUserTranscriptMessage,
  resolveChatSendTranscriptMediaFields,
  resolveTranscriptPath,
} from "./chat-transcript-append.js";
import {
  duplicateMessageIdErrorShape,
  findDuplicateClientMessageId,
  recordAcceptedClientMessageIds,
  resolveIdempotencyTranscriptPath,
} from "./client-message-idempotency.js";
import { isCustomOperatorChatKeyEligibleForOriginStamp } from "./custom-chat-origin.js";
import { firstModelCheck } from "./first-model-refusal.js";
import { resolvePickedPoolId } from "./new-chat-pool.js";
import {
  hasRuntimeInternalCallerMark,
  isNonOwnerDeviceConnection,
  nonOwnerDeviceTurnProvenance,
} from "./non-owner-device.js";
import { rejectReservedEngramSessionMutation } from "./reserved-engram-session.js";
import { announceStartPicks, type StartPicksAnswer, startPicksAnswer, storeStartPicks } from "./start-picks-store.js";
import { openingPicks, picksChangeRow, readChatSendPicks, requestNamesPicks, startPickRights } from "./start-picks.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { resolveDictationTurnUseContext } from "./voice-dictation.js";

type AbortOrigin = "rpc" | "stop-command";

/** Map the gateway-level origin to a structured, user-facing abort reason. */
function abortReasonFromOrigin(origin: AbortOrigin): AbortReason {
  return origin === "stop-command" ? "stop_command" : "user_stop";
}

export type ChatAbortRequester = {
  connId?: string;
  deviceId?: string;
  isAdmin: boolean;
  isSoftware?: boolean;
  softwareActor?: string;
};

const CHANNEL_AGNOSTIC_SESSION_SCOPES = new Set([
  "main",
  "direct",
  "dm",
  "group",
  "channel",
  "cron",
  "run",
  "subagent",
  "acp",
  "thread",
  "topic",
]);
const CHANNEL_SCOPED_SESSION_SHAPES = new Set(["direct", "dm", "group", "channel"]);

type ChatSendDeliveryEntry = {
  deliveryContext?: {
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  };
  lastChannel?: string;
  lastTo?: string;
  lastAccountId?: string;
  lastThreadId?: string | number;
};

type ChatSendOriginatingRoute = {
  originatingChannel: string;
  originatingTo?: string;
  accountId?: string;
  messageThreadId?: string | number;
  explicitDeliverRoute: boolean;
};

type SideResultPayload = {
  kind: "btw";
  runId: string;
  sessionKey: string;
  question: string;
  text: string;
  isError?: boolean;
  ts: number;
};

function resolveChatSendOriginatingRoute(params: {
  client?: { mode?: string | null; id?: string | null } | null;
  deliver?: boolean;
  entry?: ChatSendDeliveryEntry;
  hasConnectedClient?: boolean;
  mainKey?: string;
  sessionKey: string;
}): ChatSendOriginatingRoute {
  const shouldDeliverExternally = params.deliver === true;
  if (!shouldDeliverExternally) {
    return {
      originatingChannel: INTERNAL_MESSAGE_CHANNEL,
      explicitDeliverRoute: false,
    };
  }

  const routeChannelCandidate = normalizeMessageChannel(
    params.entry?.deliveryContext?.channel ?? params.entry?.lastChannel,
  );
  const routeToCandidate = params.entry?.deliveryContext?.to ?? params.entry?.lastTo;
  const routeAccountIdCandidate = params.entry?.deliveryContext?.accountId ?? params.entry?.lastAccountId ?? undefined;
  const routeThreadIdCandidate = params.entry?.deliveryContext?.threadId ?? params.entry?.lastThreadId;
  if (params.sessionKey.length > CHAT_SEND_SESSION_KEY_MAX_LENGTH) {
    return {
      originatingChannel: INTERNAL_MESSAGE_CHANNEL,
      explicitDeliverRoute: false,
    };
  }

  const parsedSessionKey = parseAgentSessionKey(params.sessionKey);
  const sessionScopeParts = (parsedSessionKey?.rest ?? params.sessionKey).split(":", 3).filter(Boolean);
  const sessionScopeHead = sessionScopeParts[0];
  const sessionChannelHint = normalizeMessageChannel(sessionScopeHead);
  const normalizedSessionScopeHead = (sessionScopeHead ?? "").trim().toLowerCase();
  const sessionPeerShapeCandidates = [sessionScopeParts[1], sessionScopeParts[2]]
    .map((part) => (part ?? "").trim().toLowerCase())
    .filter(Boolean);
  const isChannelAgnosticSessionScope = CHANNEL_AGNOSTIC_SESSION_SCOPES.has(normalizedSessionScopeHead);
  const isChannelScopedSession = sessionPeerShapeCandidates.some((part) => CHANNEL_SCOPED_SESSION_SHAPES.has(part));
  const hasLegacyChannelPeerShape =
    !isChannelScopedSession && typeof sessionScopeParts[1] === "string" && sessionChannelHint === routeChannelCandidate;
  const isFromWebchatClient = isWebchatClient(params.client);
  const isFromGatewayCliClient = isGatewayCliClient(params.client);
  const hasClientMetadata =
    (typeof params.client?.mode === "string" && params.client.mode.trim().length > 0) ||
    (typeof params.client?.id === "string" && params.client.id.trim().length > 0);
  const configuredMainKey = (params.mainKey ?? "main").trim().toLowerCase();
  const isConfiguredMainSessionScope =
    normalizedSessionScopeHead.length > 0 && normalizedSessionScopeHead === configuredMainKey;
  const canInheritConfiguredMainRoute =
    isConfiguredMainSessionScope && params.hasConnectedClient && (isFromGatewayCliClient || !hasClientMetadata);

  // Webchat clients never inherit external delivery routes. Configured-main
  // sessions are stricter than channel-scoped sessions: only CLI callers, or
  // legacy callers with no client metadata, may inherit the last external route.
  const canInheritDeliverableRoute = Boolean(
    !isFromWebchatClient &&
    sessionChannelHint &&
    sessionChannelHint !== INTERNAL_MESSAGE_CHANNEL &&
    ((!isChannelAgnosticSessionScope && (isChannelScopedSession || hasLegacyChannelPeerShape)) ||
      canInheritConfiguredMainRoute),
  );
  const hasDeliverableRoute =
    canInheritDeliverableRoute &&
    routeChannelCandidate &&
    routeChannelCandidate !== INTERNAL_MESSAGE_CHANNEL &&
    typeof routeToCandidate === "string" &&
    routeToCandidate.trim().length > 0;

  if (!hasDeliverableRoute) {
    return {
      originatingChannel: INTERNAL_MESSAGE_CHANNEL,
      explicitDeliverRoute: false,
    };
  }

  return {
    originatingChannel: routeChannelCandidate,
    originatingTo: routeToCandidate,
    accountId: routeAccountIdCandidate,
    messageThreadId: routeThreadIdCandidate,
    explicitDeliverRoute: true,
  };
}

function normalizeOptionalChatSystemReceipt(
  value: unknown,
): { ok: true; receipt?: string } | { ok: false; error: string } {
  if (value == null) {
    return { ok: true };
  }
  if (typeof value !== "string") {
    return { ok: false, error: "systemProvenanceReceipt must be a string" };
  }
  const sanitized = sanitizeChatSendMessageInput(value);
  if (!sanitized.ok) {
    return sanitized;
  }
  const receipt = sanitized.message.trim();
  return { ok: true, receipt: receipt || undefined };
}

/**
 * The ACP bridge, BY ITS OWN CONNECT FRAME: a client id, mode, display name and version any connection can send, so
 * it vouches for nothing. What the claim buys is therefore held to what any caller could have anyway
 * (`acpBridgeProvenanceRefusal`): an external user's turn on the bridge's channel, which only narrows a turn (it
 * suppresses the session's owner stamp) and never makes one inside, and images it keeps itself. An Arc app cannot
 * claim it at all (`apps/permissions/param-rules.ts`).
 */
function isAcpBridgeClient(client: GatewayRequestHandlerOptions["client"]): boolean {
  const info = client?.connect?.client;
  return (
    info?.id === GATEWAY_CLIENT_NAMES.CLI &&
    info?.mode === GATEWAY_CLIENT_MODES.CLI &&
    info?.displayName === "ACP" &&
    info?.version === "acp"
  );
}

async function persistChatSendImages(params: {
  images: ChatImageContent[];
  client: GatewayRequestHandlerOptions["client"];
  logGateway: GatewayRequestContext["logGateway"];
}): Promise<SavedMedia[]> {
  if (params.images.length === 0 || isAcpBridgeClient(params.client)) {
    return [];
  }
  const saved: SavedMedia[] = [];
  for (const img of params.images) {
    try {
      saved.push(await saveMediaBuffer(Buffer.from(img.data, "base64"), img.mimeType, "inbound"));
    } catch (err) {
      params.logGateway.warn(`chat.send: failed to persist inbound image (${img.mimeType}): ${formatForLog(err)}`);
    }
  }
  return saved;
}

/**
 * Remove the trailing optimistic-dedup marker emitted by older webchat builds.
 * New clients use structured clientMessageId metadata, but the command parser
 * must remain compatible with cached clients during rollout.
 */
function stripWebchatClientIdMarker(text: string): string {
  return text.replace(/\s*<!--\s*clientId:[A-Za-z0-9_-]+\s*-->\s*$/i, "");
}

function extractTranscriptUserText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const textBlocks = content
    .map((block) => (block && typeof block === "object" && "text" in block ? block.text : undefined))
    .filter((text): text is string => typeof text === "string");
  return textBlocks.length > 0 ? textBlocks.join("") : undefined;
}

async function rewriteChatSendUserTurnMediaPaths(params: {
  transcriptPath: string;
  sessionKey: string;
  message: string;
  savedImages: SavedMedia[];
}) {
  const mediaFields = resolveChatSendTranscriptMediaFields(params.savedImages);
  if (!("MediaPath" in mediaFields)) {
    return;
  }
  refuseTranscriptLink(params.transcriptPath);
  const sessionManager = SessionManager.open(params.transcriptPath);
  const branch = sessionManager.getBranch();
  const target = [...branch].toReversed().find((entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") {
      return false;
    }
    const existingPaths = Array.isArray((entry.message as { MediaPaths?: unknown }).MediaPaths)
      ? (entry.message as { MediaPaths?: unknown[] }).MediaPaths
      : undefined;
    if (
      (typeof (entry.message as { MediaPath?: unknown }).MediaPath === "string" &&
        (entry.message as { MediaPath?: string }).MediaPath) ||
      (existingPaths && existingPaths.length > 0)
    ) {
      return false;
    }
    return extractTranscriptUserText((entry.message as { content?: unknown }).content) === params.message;
  });
  if (!target || target.type !== "message") {
    return;
  }
  const rewrittenMessage = {
    ...target.message,
    ...mediaFields,
  };
  await rewriteTranscriptEntriesInSessionFile({
    sessionFile: params.transcriptPath,
    sessionKey: params.sessionKey,
    request: {
      replacements: [
        {
          entryId: target.id,
          message: rewrittenMessage,
        },
      ],
    },
  });
}

function createChatAbortOps(context: GatewayRequestContext): ChatAbortOps {
  return {
    chatAbortControllers: context.chatAbortControllers,
    chatRunBuffers: context.chatRunBuffers,
    chatDeltaSentAt: context.chatDeltaSentAt,
    chatDeltaLastBroadcastLen: context.chatDeltaLastBroadcastLen,
    chatAbortedRuns: context.chatAbortedRuns,
    removeChatRun: context.removeChatRun,
    agentRunSeq: context.agentRunSeq,
    broadcast: context.broadcast,
    nodeSendToSession: context.nodeSendToSession,
  };
}

function normalizeOptionalText(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

/**
 * Whether a gateway stop on a coding harness's turn comes from the operator (`commands-acp/gate.ts`,
 * `acpSessionStopAdminRefusal`): a connection with operator.admin, or one of this installation's apps that acts as the
 * owner, whose messages the inside rule already lets drive the harness. The app half is `appSenderFields`' owner
 * connection, which `apps/permissions` derives from `appActsAsOwner`, the one owner of that answer.
 */
function connectionStopsAsOperator(
  client: GatewayRequestHandlerOptions["client"],
  requester: ChatAbortRequester,
): boolean {
  return requester.isAdmin || appSenderFields(client).ownerConnection.ownerApp === true;
}

export function resolveChatAbortRequester(client: GatewayRequestHandlerOptions["client"]): ChatAbortRequester {
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  const isSoftware = isPlatformCallerClient(client);
  const softwareActor = normalizeOptionalText(client?.internal?.platformCaller?.actor);
  return {
    connId: normalizeOptionalText(client?.connId),
    deviceId: normalizeOptionalText(client?.connect?.device?.id),
    isAdmin: !isSoftware && scopes.includes(ADMIN_SCOPE),
    ...(isSoftware ? { isSoftware: true, ...(softwareActor ? { softwareActor } : {}) } : {}),
  };
}

export function canRequesterAbortChatRun(entry: ChatAbortControllerEntry, requester: ChatAbortRequester): boolean {
  if (requester.isSoftware) {
    const ownerSoftwareActor = normalizeOptionalText(entry.ownerSoftwareActor);
    if (!ownerSoftwareActor) {
      return false;
    }
    if (requester.softwareActor && ownerSoftwareActor === requester.softwareActor) {
      return true;
    }
    const ownerConnId = normalizeOptionalText(entry.ownerConnId);
    return Boolean(ownerConnId && requester.connId && ownerConnId === requester.connId);
  }
  if (requester.isAdmin) {
    return true;
  }
  const ownerDeviceId = normalizeOptionalText(entry.ownerDeviceId);
  const ownerConnId = normalizeOptionalText(entry.ownerConnId);
  if (!ownerDeviceId && !ownerConnId) {
    return true;
  }
  if (ownerDeviceId && requester.deviceId && ownerDeviceId === requester.deviceId) {
    return true;
  }
  if (ownerConnId && requester.connId && ownerConnId === requester.connId) {
    return true;
  }
  return false;
}

/**
 * Stop the run going in this chat that no client started (T-c205449d02e8): a scheduled task's run, or any other turn
 * that is not in `chatAbortControllers`, which Stop could not reach (mai, 27 Nov 2026 00:27:30: `aborted: false,
 * runIds: []`). Only the operator's connection may (`connectionStopsAsOperator`): such a run has no starter to
 * compare the requester against. It ends as Stop ends any run: its interrupted line is queued first, it is stopped
 * with the reason the runner reads (#446), and the page is told as after any Stop. With `runId`, only that run.
 * Returns the stopped run's id.
 */
function stopChatRunNoClientStarted(params: {
  context: GatewayRequestContext;
  ops: ChatAbortOps;
  client: GatewayRequestHandlerOptions["client"];
  requester: ChatAbortRequester;
  sessionKey: string;
  canonicalKey: string;
  runId?: string;
  /** Runs this Stop already stopped through their client's controller, which leaves the map as it stops them. */
  alreadyStopped?: readonly string[];
}): string | undefined {
  if (!connectionStopsAsOperator(params.client, params.requester)) {
    return undefined;
  }
  const run = findActiveEmbeddedRunForChat([params.sessionKey, params.canonicalKey], {
    orWaiting: true,
  });
  if (!run?.runId || params.context.chatAbortControllers.has(run.runId) || params.alreadyStopped?.includes(run.runId)) {
    return undefined;
  }
  if (params.runId && params.runId !== run.runId) {
    return undefined;
  }
  const stoppedRunId = run.runId;
  const stopped = abortEmbeddedPiRunFor(run.sessionId, makeAbortReason("user_stop"), () => {
    queuePendingChatAbortPersistence({
      runId: stoppedRunId,
      sessionId: run.sessionId,
      sessionKey: run.sessionKey,
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });
  });
  if (!stopped) {
    discardPendingChatAbortPersistence(stoppedRunId);
    return undefined;
  }
  broadcastChatAborted(params.ops, {
    runId: stoppedRunId,
    sessionKey: params.sessionKey,
    stopReason: "rpc",
    abortReason: "user_stop",
  });
  return stoppedRunId;
}

function resolveAuthorizedRunIdsForSession(params: {
  chatAbortControllers: Map<string, ChatAbortControllerEntry>;
  sessionKey: string;
  requester: ChatAbortRequester;
}) {
  const authorizedRunIds: string[] = [];
  let matchedSessionRuns = 0;
  for (const [runId, active] of params.chatAbortControllers) {
    if (active.sessionKey !== params.sessionKey) {
      continue;
    }
    matchedSessionRuns += 1;
    if (canRequesterAbortChatRun(active, params.requester)) {
      authorizedRunIds.push(runId);
    }
  }
  return {
    matchedSessionRuns,
    authorizedRunIds,
  };
}

export function cancelAuthorizedPendingChatFollowups(params: {
  context: GatewayRequestContext;
  queueKey: string;
  sessionKey: string;
  runIds: ReadonlySet<string>;
  disposition: "cancelled" | "paused";
}): string[] {
  const cancelledRunIds = cancelPendingFollowupRuns({
    key: params.queueKey,
    runIds: params.runIds,
    disposition: params.disposition,
  });
  for (const runId of cancelledRunIds) {
    params.context.chatAbortControllers.delete(runId);
    params.context.chatRunBuffers.delete(runId);
    params.context.chatDeltaSentAt.delete(runId);
    params.context.chatDeltaLastBroadcastLen.delete(runId);
    params.context.removeChatRun(runId, runId, params.sessionKey);
    params.context.agentRunSeq.delete(runId);
  }
  return cancelledRunIds;
}

function deferAbortedRunCleanup(params: {
  context: Pick<GatewayRequestContext, "logGateway">;
  sessionKey: string;
  runIds: string[];
  cascadeSubagents: boolean;
  /** The child chats the cascade may stop: an app's call is held to its project (`appCascadeFilter`). */
  mayReach?: (childSessionKey: string) => boolean;
}): void {
  if (params.runIds.length === 0) {
    return;
  }
  setImmediate(() => {
    for (const runId of params.runIds) {
      markRunEnded({ runId });
    }
    if (!params.cascadeSubagents) {
      return;
    }
    try {
      void stopSubagentsForRequesterYielding({
        cfg: loadConfig(),
        requesterSessionKey: params.sessionKey,
        ...(params.mayReach ? { mayReach: params.mayReach } : {}),
      }).catch((error) => {
        params.context.logGateway.warn(
          `chat.abort subagent cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    } catch (error) {
      params.context.logGateway.warn(
        `chat.abort subagent cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
}

function abortChatRunsForSessionKeyWithPartials(params: {
  context: GatewayRequestContext;
  ops: ChatAbortOps;
  sessionKey: string;
  queueKey: string;
  abortOrigin: AbortOrigin;
  stopReason?: string;
  requester: ChatAbortRequester;
  operatorStop?: boolean;
}) {
  const { matchedSessionRuns, authorizedRunIds } = resolveAuthorizedRunIdsForSession({
    chatAbortControllers: params.context.chatAbortControllers,
    sessionKey: params.sessionKey,
    requester: params.requester,
  });
  if (authorizedRunIds.length === 0) {
    return {
      aborted: false,
      runIds: [],
      pausedRunIds: [],
      unauthorized: matchedSessionRuns > 0,
    };
  }
  withdrawWaitingTurnForOperatorOnAbort(params.queueKey, params.operatorStop === true);
  const pausedRunIds = cancelAuthorizedPendingChatFollowups({
    context: params.context,
    queueKey: params.queueKey,
    sessionKey: params.sessionKey,
    runIds: new Set(authorizedRunIds),
    disposition: "paused",
  });
  const pausedRunIdSet = new Set(pausedRunIds);
  const activeRunIds = authorizedRunIds.filter((runId) => !pausedRunIdSet.has(runId));
  const abortReason = abortReasonFromOrigin(params.abortOrigin);
  const runIds: string[] = [];
  for (const runId of activeRunIds) {
    const active = params.context.chatAbortControllers.get(runId);
    queuePendingChatAbortPersistence({
      runId,
      sessionId: active?.sessionId ?? runId,
      sessionKey: params.sessionKey,
      partialText: params.context.chatRunBuffers.get(runId),
      abortOrigin: params.abortOrigin,
      abortReason,
    });
    const res = abortChatRunById(params.ops, {
      runId,
      sessionKey: params.sessionKey,
      stopReason: params.stopReason,
      abortReason,
    });
    if (res.aborted) {
      runIds.push(runId);
    } else {
      discardPendingChatAbortPersistence(runId);
    }
  }
  return {
    aborted: runIds.length > 0,
    runIds,
    pausedRunIds,
    unauthorized: false,
  };
}

function nextChatSeq(context: { agentRunSeq: Map<string, number> }, runId: string) {
  const next = (context.agentRunSeq.get(runId) ?? 0) + 1;
  context.agentRunSeq.set(runId, next);
  return next;
}

function broadcastChatFinal(params: {
  context: Pick<GatewayRequestContext, "broadcast" | "nodeSendToSession" | "agentRunSeq">;
  runId: string;
  sessionKey: string;
  message?: Record<string, unknown>;
}) {
  const seq = nextChatSeq({ agentRunSeq: params.context.agentRunSeq }, params.runId);
  const strippedEnvelopeMessage = stripEnvelopeFromMessage(params.message) as Record<string, unknown> | undefined;
  const payload = {
    runId: params.runId,
    sessionKey: params.sessionKey,
    seq,
    state: "final" as const,
    message: stripInlineDirectiveTagsFromMessageForDisplay(strippedEnvelopeMessage),
  };
  params.context.broadcast("chat", payload);
  params.context.nodeSendToSession(params.sessionKey, "chat", payload);
  params.context.agentRunSeq.delete(params.runId);
}

function isBtwReplyPayload(payload: ReplyPayload | undefined): payload is ReplyPayload & {
  btw: { question: string };
  text: string;
} {
  return (
    typeof payload?.btw?.question === "string" &&
    payload.btw.question.trim().length > 0 &&
    typeof payload.text === "string" &&
    payload.text.trim().length > 0
  );
}

function broadcastSideResult(params: {
  context: Pick<GatewayRequestContext, "broadcast" | "nodeSendToSession" | "agentRunSeq">;
  payload: SideResultPayload;
}) {
  const seq = nextChatSeq({ agentRunSeq: params.context.agentRunSeq }, params.payload.runId);
  params.context.broadcast("chat.side_result", {
    ...params.payload,
    seq,
  });
  params.context.nodeSendToSession(params.payload.sessionKey, "chat.side_result", {
    ...params.payload,
    seq,
  });
}

function broadcastChatError(params: {
  context: Pick<GatewayRequestContext, "broadcast" | "nodeSendToSession" | "agentRunSeq">;
  runId: string;
  sessionKey: string;
  errorMessage?: string;
  ownerFailure?: boolean;
}) {
  const seq = nextChatSeq({ agentRunSeq: params.context.agentRunSeq }, params.runId);
  const payload = {
    runId: params.runId,
    sessionKey: params.sessionKey,
    seq,
    state: "error" as const,
    errorMessage: params.errorMessage,
  };
  if (params.ownerFailure) {
    markOwnerFailureChatErrorPayload(payload);
  }
  params.context.broadcast("chat", payload);
  params.context.nodeSendToSession(
    params.sessionKey,
    "chat",
    params.ownerFailure ? { ...payload, errorMessage: CONTACT_FAILURE_TEXT } : payload,
  );
  params.context.agentRunSeq.delete(params.runId);
}

function findActiveChatRunId(context: GatewayRequestContext, sessionKey: string): string | null {
  for (const [runId, active] of context.chatAbortControllers) {
    if (active.sessionKey === sessionKey) {
      return runId;
    }
  }
  return null;
}

function resolveQueuedRunPending(sessionKey: string, canonicalKey?: string, sessionId?: string): boolean {
  const keys = new Set([sessionKey, canonicalKey].filter((key): key is string => Boolean(key)));
  const now = Date.now();
  // Behind the session's own turn, waiting on a busy global lane (the run's own
  // record, queued-runs.ts, by either key or the session id), or actively ready
  // in the durable input queue (excluding rows parked on a future cooldown wait
  // or paused after Stop).
  return (
    [...keys].some(
      (key) =>
        getQueuedCommandCount(resolveSessionLane(key)) > 0 ||
        isSessionRunQueued({ sessionKey: key }) ||
        isSessionWaitingInTurnBudget(key) ||
        // A queue that stands still until its paired computer connects runs nothing, for up to a day.
        (!isSessionWaitingForComputer(key) && hasActiveQueuedSessionInput(getPlayerOneDb(), key, now)),
    ) || isSessionRunQueued({ sessionId })
  );
}

const SESSION_ACTIVITY_TAIL_BYTES = 256 * 1024;

function readSessionActivityTailMessages(
  sessionId: string | undefined,
  storePath: string | undefined,
  sessionFile: string | undefined,
): unknown[] {
  if (!sessionId || !storePath) {
    return [];
  }
  const transcriptPath = resolveSessionTranscriptCandidates(sessionId, storePath, sessionFile).find((candidate) =>
    fs.existsSync(candidate),
  );
  if (!transcriptPath) {
    return [];
  }

  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) {
      return [];
    }
    const start = Math.max(0, stat.size - SESSION_ACTIVITY_TAIL_BYTES);
    const length = stat.size - start;
    const fd = openTranscriptSync(transcriptPath);
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, start);
      let text = buffer.toString("utf8");
      if (start > 0) {
        const firstNewline = text.indexOf("\n");
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
      }

      const messages: unknown[] = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const parsed = JSON.parse(trimmed) as { message?: unknown };
          if (parsed && typeof parsed === "object" && "message" in parsed) {
            messages.push(parsed.message);
          }
        } catch {
          // Ignore partial or corrupt tail lines. Activity is advisory recovery state.
        }
      }
      return messages;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/**
 * Is this session mid-turn -- a run active, a run queued, or a turn accepted
 * whose run has not registered yet?
 *
 * This is the ONE place that answers "is work in flight for this session", and
 * it exists to discriminate a transient missing transcript from a real one. A
 * brand-new chat's transcript file is not on disk until its first turn
 * flushes, so a reload during that turn reads as `transcript_not_found` --
 * indistinguishable, by reason code alone, from a transcript that is genuinely
 * gone or unresolvable (the k8s vs bare-metal path hazard). Callers must gate
 * any "be lenient about a missing transcript" behaviour on this, so leniency
 * applies only while a turn could still be writing the file, and a missing
 * transcript on an idle session stays a loud error.
 *
 * Deliberately derived from resolveChatActivitySnapshot rather than a private
 * check, so it inherits the accept -> lifecycle:start spin-up window and stays
 * correct if that authority changes. Callers must FAIL CLOSED (treat a throw
 * as "not running"): the snapshot reads the session store and can throw, and
 * the safe answer is always the loud one.
 */
export async function isSessionWorkInFlight(sessionKey: string, context: GatewayRequestContext): Promise<boolean> {
  const activity = await resolveChatActivitySnapshot(sessionKey, context);
  return Boolean(activity.activeRunId || activity.queuedRunPending || activity.acceptPending);
}

function resolveWireModelOverride(entry?: { providerOverride?: string; modelOverride?: string }): {
  providerOverride: string | null;
  modelOverride: string | null;
} {
  const rawModel = entry?.modelOverride?.trim();
  const rawProvider = entry?.providerOverride?.trim();
  if (!rawModel) {
    return { providerOverride: rawProvider || null, modelOverride: null };
  }
  if (rawProvider) {
    return { providerOverride: rawProvider, modelOverride: rawModel };
  }
  const split = splitExplicitModelRef(rawModel);
  if (split) {
    return { providerOverride: split.provider, modelOverride: split.model };
  }
  return { providerOverride: null, modelOverride: rawModel };
}

export async function resolveChatActivitySnapshot(
  sessionKey: string,
  context: GatewayRequestContext,
  opts?: { ownerVisibility?: boolean },
) {
  const ownerVisibility = opts?.ownerVisibility === true;
  const loaded = loadSessionEntry(sessionKey);
  const { cfg, storePath, entry, canonicalKey } = loaded;
  const settingsDamaged = damagedChatOf(loaded);
  const agentId = resolveSessionAgentId({ sessionKey, config: cfg });
  const resolvedRoute = resolveRoute({
    cfg,
    context: chatRoutingContext({
      sessionKey: canonicalKey ?? sessionKey,
      agentId,
      entry,
    }),
  });
  // A legacy chat opened here is upgraded to the current Player One session version
  // (sessions/legacy-session-version.ts), so its history gets the usage ledger.
  upgradeLegacySessionVersion({ entry, storePath, sessionKey: canonicalKey ?? sessionKey });
  // The page opening a chat reads its pin here (chat.activity, and the atomic
  // sessions.messages.open), so the pin is brought up to date on the row in
  // hand before it is reported against the chat's active pool. A read never
  // persists a lazy repin back to disk (only a turn may re-pin).
  reconcileSessionModelPin({
    entry,
    cfg,
    storePath,
    sessionKey: canonicalKey ?? sessionKey,
    ...(resolvedRoute.poolId ? { poolId: resolvedRoute.poolId } : {}),
    resolvedPool: resolvedPoolOfRoute(resolvedRoute),
    persistRepin: false,
  });
  const sessionId = entry?.sessionId;
  const rawMessages = readSessionActivityTailMessages(sessionId, storePath, entry?.sessionFile);
  const activeRunId = findActiveChatRunId(context, sessionKey);
  const queuedRunPending = resolveQueuedRunPending(sessionKey, canonicalKey, sessionId);
  // A turn accepted but not yet registered (accept->lifecycle:start spin-up).
  // Peek on the canonical key -- the key the marker is set under -- so it is
  // found regardless of which alias the client queried with. Only consult it
  // when no real run is active/queued.
  const acceptPending =
    activeRunId || queuedRunPending ? null : (peekAcceptPending(canonicalKey ?? sessionKey)?.runId ?? null);
  const persistedStatus = entry?.status ?? null;
  const status =
    activeRunId || queuedRunPending || acceptPending
      ? "running"
      : persistedStatus === "running"
        ? null
        : persistedStatus;
  const now = Date.now();
  const autoContinuationPending =
    activeRunId || queuedRunPending || acceptPending ? null : peekAutoContinuationPending(sessionKey);

  // Effort/fast state for the composer chip: the effective level plus its
  // provenance, so a model switch can distinguish an inherited default from
  // an explicit chat override.
  const catalog = await context.loadGatewayModelCatalog();
  const activityThinking = resolveSessionThinkingState({
    cfg,
    entry,
    agentId,
    catalog,
    sessionKey,
  });
  const wireOverride = resolveWireModelOverride(entry);
  const cooldownWait = (() => {
    if (activeRunId || queuedRunPending || acceptPending || autoContinuationPending) {
      return null;
    }
    const lookupKey = canonicalKey ?? sessionKey;
    const entryUntil =
      entry?.waiting && typeof entry.waiting.until === "number" && entry.waiting.until > now
        ? entry.waiting.until
        : null;
    let queueWait: ReturnType<typeof readSessionCooldownWait> = null;
    let queuedCount = 0;
    try {
      const db = getPlayerOneDb();
      queueWait = readSessionCooldownWait(db, lookupKey, now);
      queuedCount = queueWait ? queueWait.queuedCount : countSessionInputQueueRows(db, lookupKey);
    } catch {
      queueWait = null;
      queuedCount = 0;
    }
    const untilMs = entryUntil ?? queueWait?.until ?? null;
    if (untilMs === null) {
      return null;
    }
    const account = ownerVisibility
      ? resolveCooldownAccountDisplayName({
          entry,
          provider:
            wireOverride.providerOverride ??
            (resolvedRoute.source !== "none" ? resolvedRoute.primary.provider : undefined),
        })
      : undefined;
    return {
      until: new Date(untilMs).toISOString(),
      ...(entryUntil === null && queueWait?.outage ? { outage: true as const } : account ? { account } : {}),
      queuedCount,
    };
  })();
  const sessionActivity = resolveSessionActivity({
    sessionKey,
    activeRunId,
    queuedRunPending,
    acceptPending,
    autoContinuationPending,
    status,
    messages: rawMessages.slice(-100),
    hold: getTurnHoldForSession(canonicalKey) ?? getTurnHoldForSession(sessionKey) ?? null,
    // The stuck-turn notice (#778), under the key the run registered with.
    stuck: activeRunId ? (getStuckTurnNotice(canonicalKey ?? sessionKey) ?? getStuckTurnNotice(sessionKey)) : null,
    cooldownWait,
    now,
  });
  const resolveModelLabel = (provider: string, model: string): string | undefined =>
    catalog.find((item) => item.provider === provider && item.id === model)?.name;
  const routeDecision = buildSessionRouteDecision({
    entry,
    route: resolvedRoute,
    resolveModelLabel,
    effort: activityThinking.level ?? undefined,
  });
  const temporaryFallback =
    resolveGonePlanPinFallback({ entry, route: resolvedRoute }) ?? resolveSessionTemporaryFallback(entry);
  const repinNotice = visibleRepinNotice(entry?.repinNotice);

  return {
    sessionKey,
    // The chat's stored settings can't be read: it doesn't run, and every setting below is a default, not the chat's.
    ...(settingsDamaged ? { settingsDamaged } : {}),
    activity: sessionActivity,
    sessionActivity,
    status,
    activeRunId,
    queuedRunPending,
    acceptPending,
    autoContinuationPending,
    // Carried so the webchat can source the session model override from the
    // cheap chat.activity tail read instead of the whole-transcript
    // chat.history (the open/poll path now fetches messages via the paged
    // chat.history.page and run-state + overrides from here).
    providerOverride: wireOverride.providerOverride,
    modelOverride: wireOverride.modelOverride,
    // Who pinned it when it was not the operator, for the composer's chip.
    modelInitiatedBy: entry?.modelInitiatedBy ?? null,
    // What chose the chat's model, from its own records (agents/routing/chosen-by.ts):
    // null when it follows routing, which routing.test then answers.
    modelChosenBy: sessionModelChosenBy(entry) ?? null,
    // Shared wire contract (D-1203): transparent route decision, per-turn temporary fallback, and one-shot repin notice.
    ...(routeDecision ? { routeDecision } : {}),
    ...(temporaryFallback ? { temporaryFallback } : {}),
    ...(repinNotice ? { repinNotice } : {}),
    thinkingLevel: activityThinking.level,
    thinkingLevelIsOverride: activityThinking.isOverride,
    // Which tier of the ladder answered, and the route's per-entry levels, so
    // the chip can say "route" and the picker can show what each model would
    // land on (private-repo/1p/plans/models/sections/08-thinking-level-on-routes.md, P2).
    thinkingLevelSource: activityThinking.source,
    thinkingLevelRuleId: activityThinking.ruleId ?? null,
    routeThinking: activityThinking.routeThinking ?? null,
    fastMode: shownChatFastMode(entry) ?? null,
    // Until when this chat still expects a reply from another instance, so the
    // chat can say it is waiting and stop saying so. Stop leaves nothing in the
    // transcript and nothing fires when the window passes, so this timestamp is
    // the only statement of it (`a2a/conversation/reply-window.ts`).
    a2aRepliesAllowedUntil: entry?.a2aRepliesAllowedUntil ?? null,
    // Transient fallback in effect: the SELECTED model could not answer and
    // runs are landing on another one (fallback-state.ts notice fields —
    // present only while selected ≠ active; cleared on recovery, manual
    // switch, or sticky promotion). Lets the chip say "selected X, ran on Y"
    // instead of silently showing a model that is not actually answering.
    modelFallback:
      entry?.fallbackNoticeSelectedModel &&
      entry?.fallbackNoticeActiveModel &&
      entry.fallbackNoticeSelectedModel !== entry.fallbackNoticeActiveModel
        ? {
            selected: entry.fallbackNoticeSelectedModel,
            active: entry.fallbackNoticeActiveModel,
            reason: entry.fallbackNoticeReason ?? null,
          }
        : null,
    // How the chat's own accounts bill, per provider (chat-served-billing.ts): the chip's "Pay per use" note follows
    // the account that serves the turn, not the provider's best account (T-cbf778d4a8f4).
    accountBilling: chatAccountBilling(entry),
  };
}

/**
 * What a person's Stop does to the queue: messages the reply has not read come back, and the queue goes on at once,
 * ahead of what other sessions, timers and the system have waiting in the chat. A queue that was paused before the
 * Stop, by the person or by an error, stays as it was.
 */
function settleComposerQueueOnStop(
  canonicalKey: string,
  opts?: { withdrawWaitingTurn?: boolean },
): ReturnType<typeof readComposerQueueSnapshotForSession> | undefined {
  const service = getGatewayComposerQueueService();
  if (!service) {
    return undefined;
  }
  const before = service.getComposerQueueSnapshot(canonicalKey);
  // Otherwise paused only while the unread messages are taken back, so none starts before its place in line is set.
  const { queue } = service.pauseComposerQueue({
    sessionKey: canonicalKey,
    pauseReason: before.pauseReason ?? "user",
    revertUnread: true,
    ...(before.paused ? {} : { unannounced: true }),
  });
  return before.paused
    ? queue
    : service.resumeComposerQueue({
        sessionKey: canonicalKey,
        keepFailed: true,
        ...(opts?.withdrawWaitingTurn ? { withdrawWaitingTurn: true } : {}),
      }).queue;
}

function withdrawWaitingTurnForOperatorOnAbort(canonicalKey: string, operatorStop: boolean): void {
  if (!operatorStop) {
    return;
  }
  try {
    getGatewayComposerQueueService()?.withdrawWaitingTurnForOperator?.(canonicalKey);
  } catch {
    // Best-effort withdrawal via the central helper so abort never fails.
  }
}

function settleComposerQueueOnAbort(
  canonicalKey: string,
  isSoftware: boolean | undefined,
  operatorStop?: boolean,
): void {
  if (isSoftware) {
    return;
  }
  try {
    settleComposerQueueOnStop(canonicalKey, { withdrawWaitingTurn: operatorStop === true });
  } catch {
    // Settling the composer queue on Stop is best-effort so abort never fails.
  }
}

export function abortSessionRunsForComposerStop(params: {
  context: GatewayRequestContext;
  client: GatewayRequestHandlerOptions["client"];
  sessionKey: string;
  canonicalKey: string;
}):
  | { ok: false; error: ReturnType<typeof errorShape> }
  | {
      ok: true;
      aborted: boolean;
      runIds: string[];
      queue: ReturnType<typeof readComposerQueueSnapshotForSession>;
    } {
  const { context, client, sessionKey: rawSessionKey, canonicalKey } = params;
  const requester = resolveChatAbortRequester(client);
  const operatorStop = connectionStopsAsOperator(client, requester);
  const harnessRefusal = acpSessionStopAdminRefusal(loadConfig(), rawSessionKey, operatorStop);
  if (harnessRefusal) {
    return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, harnessRefusal) };
  }
  if (!requester.isSoftware) {
    void cancelA2aDirectChatTurns({ sessionKey: rawSessionKey, requester }).catch(() => {
      // Best-effort remote turn cancel, matching chat.abort and chat.send stop.
    });
  }
  const ops = createChatAbortOps(context);
  const res = abortChatRunsForSessionKeyWithPartials({
    context,
    ops,
    sessionKey: rawSessionKey,
    queueKey: canonicalKey,
    abortOrigin: "stop-command",
    stopReason: "stop",
    requester,
    operatorStop,
  });
  if (res.unauthorized) {
    return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, "unauthorized") };
  }
  withdrawWaitingTurnForOperatorOnAbort(canonicalKey, operatorStop);
  void import("../session-cooldown-wake.runtime.js")
    .then(({ clearSessionCooldownWait }) => clearSessionCooldownWait(canonicalKey))
    .catch(() => undefined);
  const clearedQueue = !requester.isSoftware
    ? clearCooldownWaitOnStopForSession(canonicalKey)
    : { droppedCount: 0, unparkedNonComposerCount: 0, unparkedComposerCount: 0, cleared: false };
  const stoppedRunId = stopChatRunNoClientStarted({
    context,
    ops,
    client,
    requester,
    sessionKey: rawSessionKey,
    canonicalKey,
    alreadyStopped: res.runIds,
  });
  const queue =
    (requester.isSoftware
      ? undefined
      : settleComposerQueueOnStop(canonicalKey, { withdrawWaitingTurn: operatorStop })) ??
    readComposerQueueSnapshotForSession(canonicalKey);
  const runIds = stoppedRunId ? [...res.runIds, stoppedRunId] : res.runIds;
  deferAbortedRunCleanup(
    requester.isSoftware
      ? {
          context,
          sessionKey: rawSessionKey,
          runIds: res.runIds,
          cascadeSubagents: false,
        }
      : {
          context,
          sessionKey: rawSessionKey,
          runIds: res.runIds,
          cascadeSubagents: true,
          mayReach: appCascadeFilter(client, appProjectLookup),
        },
  );
  return {
    ok: true,
    aborted: res.aborted || stoppedRunId !== undefined || clearedQueue.cleared,
    runIds,
    queue,
  };
}

export const chatHandlers: GatewayRequestHandlers = {
  "chat.activity": async ({ params, respond, context, client }) => {
    if (!validateChatActivityParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.activity params: ${formatValidationErrors(validateChatActivityParams.errors)}`,
        ),
      );
      return;
    }
    const { sessionKey } = params as { sessionKey: string };
    respond(
      true,
      await resolveChatActivitySnapshot(sessionKey, context, {
        ownerVisibility: isOwnerVisibilityClient(client),
      }),
    );
  },
  "chat.history": async ({ params, respond, context, client }) => {
    if (!validateChatHistoryParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.history params: ${formatValidationErrors(validateChatHistoryParams.errors)}`,
        ),
      );
      return;
    }
    const { sessionKey, limit } = params as {
      sessionKey: string;
      limit?: number;
    };
    const perfLog = process.env.PLAYER_ONE_CHAT_HISTORY_PERF === "1";
    const perfStart = perfLog ? Date.now() : 0;
    const loaded = loadSessionEntry(sessionKey);
    const { cfg, storePath, entry, canonicalKey } = loaded;
    const settingsDamaged = damagedChatOf(loaded);
    const damagedTranscript = settingsDamaged ? findDamagedChatTranscript(storePath, canonicalKey) : undefined;
    const agentId = resolveSessionAgentId({ sessionKey, config: cfg });
    const historyRoute = resolveRoute({
      cfg,
      context: chatRoutingContext({
        sessionKey: canonicalKey ?? sessionKey,
        agentId,
        entry,
      }),
    });
    // The same pin reconciliation as the activity read, for the clients that
    // still open a chat through chat.history. Never persists a lazy repin.
    reconcileSessionModelPin({
      entry,
      cfg,
      storePath,
      sessionKey: canonicalKey ?? sessionKey,
      ...(historyRoute.poolId ? { poolId: historyRoute.poolId } : {}),
      resolvedPool: resolvedPoolOfRoute(historyRoute),
      persistRepin: false,
    });
    upgradeLegacySessionVersion({ entry, storePath, sessionKey: canonicalKey ?? sessionKey });
    const sessionId = settingsDamaged ? damagedTranscript?.sessionId : entry?.sessionId;
    const hardMax = 1000;
    const defaultLimit = 200;
    const requested = typeof limit === "number" ? limit : defaultLimit;
    const max = Math.min(hardMax, requested);
    const readStart = perfLog ? Date.now() : 0;
    const transcriptPath =
      damagedTranscript?.filePath ??
      (sessionId
        ? resolveSessionTranscriptCandidates(sessionId, storePath, entry?.sessionFile).find((candidate) =>
            fs.existsSync(candidate),
          )
        : undefined);
    const playerOneSessionVersion = settingsDamaged
      ? damagedTranscript?.playerOneSessionVersion
      : entry?.playerOneSessionVersion;
    const historyPage =
      sessionId && transcriptPath
        ? await readHistoryPageAsync(sessionId, transcriptPath, {
            limit: max,
            // The entry is the version's authority, not the transcript header.
            ...(playerOneSessionVersion !== undefined ? { playerOneSessionVersion } : {}),
          })
        : undefined;
    const rawMessages = historyPage?.messages ?? [];
    const readMs = perfLog ? Date.now() - readStart : 0;
    // Opt-in diagnostics now measure the indexed bounded read. `raw` remains
    // the full transcript item count for comparison with the returned page.
    if (perfLog) {
      const totalMs = Date.now() - perfStart;
      let outBytes = 0;
      try {
        outBytes = JSON.stringify(rawMessages).length;
      } catch {
        /* ignore */
      }
      context.logGateway.warn(
        `[chat.history perf] session=${sessionKey} raw=${historyPage?.totalCount ?? 0} returned=${rawMessages.length} readMs=${readMs} totalMs=${totalMs} outKB=${Math.round(outBytes / 1024)}`,
      );
    }
    const catalog = await context.loadGatewayModelCatalog();
    const thinking = resolveSessionThinkingState({
      cfg,
      entry,
      agentId,
      catalog,
      sessionKey,
    });
    const verboseLevel = entry?.verboseLevel ?? cfg.agents?.defaults?.verboseDefault;

    // Scan chatAbortControllers for active runs on this session so clients
    // know immediately whether the session is mid-run (activity detection).
    const activeRunId = findActiveChatRunId(context, sessionKey);
    const queuedRunPending = resolveQueuedRunPending(sessionKey, canonicalKey, entry?.sessionId);
    // A turn accepted but not yet registered (accept->lifecycle:start spin-up).
    // Peeked on the canonical key (the key the marker is set under) and only
    // when no real run is active/queued.
    const acceptPending =
      activeRunId || queuedRunPending ? null : (peekAcceptPending(canonicalKey ?? sessionKey)?.runId ?? null);
    // "running" is only valid from in-memory runtime state. The persisted
    // entry.status can be stale after a runtime restart, but queued same-session
    // work -- and a just-accepted turn still spinning up -- is still active
    // user-visible work even before its next run starts.
    const persistedStatus = entry?.status ?? null;
    const status =
      activeRunId || queuedRunPending || acceptPending
        ? "running"
        : persistedStatus === "running"
          ? null
          : persistedStatus;
    const autoContinuationPending =
      activeRunId || queuedRunPending || acceptPending ? null : peekAutoContinuationPending(sessionKey);
    const sessionActivity = resolveSessionActivity({
      sessionKey,
      activeRunId,
      queuedRunPending,
      acceptPending,
      autoContinuationPending,
      status,
      messages: rawMessages.slice(-100),
      hold: getTurnHoldForSession(canonicalKey) ?? getTurnHoldForSession(sessionKey) ?? null,
    });

    const wireOverride = resolveWireModelOverride(entry);
    const resolveHistoryModelLabel = (provider: string, model: string): string | undefined =>
      catalog.find((item) => item.provider === provider && item.id === model)?.name;
    const historyDecision = buildSessionRouteDecision({
      entry,
      route: historyRoute,
      resolveModelLabel: resolveHistoryModelLabel,
      effort: thinking.level ?? undefined,
    });
    const historyTempFb =
      resolveGonePlanPinFallback({ entry, route: historyRoute }) ?? resolveSessionTemporaryFallback(entry);
    const historyRepinNotice = visibleRepinNotice(entry?.repinNotice);

    respond(true, {
      sessionKey,
      sessionId,
      // Distinguishes "no such session" from "session exists with an empty
      // transcript" -- messages is [] either way, which previously made a
      // typo'd or stale key indistinguishable from a genuinely empty chat.
      found: Boolean(entry) || damagedTranscript !== undefined,
      ...(settingsDamaged ? { settingsDamaged } : {}),
      messages: filterMessagesForClient(rawMessages, client),
      thinkingLevel: thinking.level,
      thinkingLevelIsOverride: thinking.isOverride,
      thinkingLevelSource: thinking.source,
      thinkingLevelRuleId: thinking.ruleId ?? null,
      routeThinking: thinking.routeThinking ?? null,
      fastMode: shownChatFastMode(entry),
      a2aRepliesAllowedUntil: entry?.a2aRepliesAllowedUntil ?? null,
      verboseLevel,
      status,
      activeRunId,
      queuedRunPending,
      acceptPending,
      autoContinuationPending,
      sessionActivity,
      providerOverride: wireOverride.providerOverride,
      modelOverride: wireOverride.modelOverride,
      modelInitiatedBy: entry?.modelInitiatedBy ?? null,
      modelChosenBy: sessionModelChosenBy(entry) ?? null,
      ...(historyDecision ? { routeDecision: historyDecision } : {}),
      ...(historyTempFb ? { temporaryFallback: historyTempFb } : {}),
      ...(historyRepinNotice ? { repinNotice: historyRepinNotice } : {}),
    });
  },
  "chat.abort": async ({ params, respond, context, client }) => {
    if (!validateChatAbortParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.abort params: ${formatValidationErrors(validateChatAbortParams.errors)}`,
        ),
      );
      return;
    }
    const { sessionKey: rawSessionKey, runId } = params as {
      sessionKey: string;
      runId?: string;
    };

    if (
      rejectReservedEngramSessionMutation({
        sessionKey: rawSessionKey,
        config: loadConfig(),
        respond,
      })
    ) {
      return;
    }

    const ops = createChatAbortOps(context);
    const requester = resolveChatAbortRequester(client);
    // A coding harness's turn is stopped only by the operator's connection (`commands-acp/gate.ts`): nothing here or on
    // another instance is stopped, and the refusal says where to.
    const harnessRefusal = acpSessionStopAdminRefusal(
      loadConfig(),
      rawSessionKey,
      connectionStopsAsOperator(client, requester),
    );
    if (harnessRefusal) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, harnessRefusal));
      return;
    }
    const abortQueueKey = loadSessionEntry(rawSessionKey).canonicalKey;

    // A REMOTE TURN HAS NOTHING LOCAL TO ABORT. In a chat with an imported
    // agent the work is a model call on the other instance, so neither branch
    // below can reach it and Stop silently did nothing. One call, before the
    // branch because it is about the session rather than about a run, and not
    // awaited because the person's Stop must not wait on another machine.
    // `cancelA2aDirectChatTurns` reads one indexed row and returns for every
    // ordinary chat.
    //
    // AND IT IS GIVEN THE SAME REQUESTER THE LOCAL RULE BELOW COMPARES. Without
    // it this call ran before `canRequesterAbortChatRun` and asked nobody, so a
    // second device on this instance -- refused the local abort by design --
    // stopped every remote turn in the chat, and one RPC disagreed with itself
    // about who owns a run. The comparison is against the device stamped on the
    // task row at send time (K8).
    if (!requester.isSoftware) {
      void cancelA2aDirectChatTurns({ sessionKey: rawSessionKey, requester }).catch(() => {
        // Its own log carries the cause; a person's Stop never fails on this.
      });
    }

    const operatorStop = connectionStopsAsOperator(client, requester);
    if (!runId) {
      const res = abortChatRunsForSessionKeyWithPartials({
        context,
        ops,
        sessionKey: rawSessionKey,
        queueKey: abortQueueKey,
        abortOrigin: "rpc",
        stopReason: "rpc",
        requester,
        operatorStop,
      });
      if (res.unauthorized) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unauthorized"));
        return;
      }
      withdrawWaitingTurnForOperatorOnAbort(abortQueueKey, operatorStop);
      // A session waiting for an account reset has no run to stop: Stop clears
      // the waiting state (without marking the session killed), drops only
      // regenerable advisory nudges, unparks surviving non-composer deliveries,
      // lets the person's own composer items go on, and broadcasts the change so
      // the UI leaves waiting immediately.
      // Run abort, cooldown-queue unpark, and composer settlement synchronously before any await so a lane release
      // cannot race between aborting the active run and settling/withdrawing the queue.
      const clearedQueue = !requester.isSoftware
        ? clearCooldownWaitOnStopForSession(abortQueueKey)
        : { droppedCount: 0, unparkedNonComposerCount: 0, unparkedComposerCount: 0, cleared: false };
      const stoppedRunId = stopChatRunNoClientStarted({
        context,
        ops,
        client,
        requester,
        sessionKey: rawSessionKey,
        canonicalKey: abortQueueKey,
        alreadyStopped: res.runIds,
      });
      settleComposerQueueOnAbort(abortQueueKey, requester.isSoftware, operatorStop);
      const endedWait = await import("../session-cooldown-wake.runtime.js")
        .then(({ clearSessionCooldownWait }) => clearSessionCooldownWait(abortQueueKey))
        .catch(() => false);
      const clearedCooldownWait = Boolean(endedWait || clearedQueue.cleared);
      if (clearedCooldownWait) {
        const connIds = context.getSessionEventSubscriberConnIds?.();
        if (connIds && connIds.size > 0) {
          context.broadcastToConnIds?.(
            "sessions.changed",
            { sessionKey: abortQueueKey, phase: "abort", ts: Date.now() },
            connIds,
            { dropIfSlow: true },
          );
        }
      }
      respond(true, {
        ok: true,
        aborted: res.aborted || stoppedRunId !== undefined || clearedCooldownWait,
        ...(clearedCooldownWait ? { clearedCooldownWait: true } : {}),
        cancelled: false,
        pausedRunIds: res.pausedRunIds,
        runIds: stoppedRunId ? [...res.runIds, stoppedRunId] : res.runIds,
      });
      deferAbortedRunCleanup(
        requester.isSoftware
          ? {
              context,
              sessionKey: rawSessionKey,
              runIds: res.runIds,
              cascadeSubagents: false,
            }
          : {
              context,
              sessionKey: rawSessionKey,
              runIds: res.runIds,
              cascadeSubagents: true,
              mayReach: appCascadeFilter(client, appProjectLookup),
            },
      );
      return;
    }

    const active = context.chatAbortControllers.get(runId);
    if (!active) {
      withdrawWaitingTurnForOperatorOnAbort(abortQueueKey, operatorStop);
      // The page names the run it shows going, which may be one no client started,
      // or the session may be parked in a cooldown wait with no active run.
      const clearedQueue = !requester.isSoftware
        ? clearCooldownWaitOnStopForSession(abortQueueKey)
        : { droppedCount: 0, unparkedNonComposerCount: 0, unparkedComposerCount: 0, cleared: false };
      const stoppedRunId = stopChatRunNoClientStarted({
        context,
        ops,
        client,
        requester,
        sessionKey: rawSessionKey,
        canonicalKey: abortQueueKey,
        runId,
      });
      settleComposerQueueOnAbort(abortQueueKey, requester.isSoftware, operatorStop);
      const endedWait = await import("../session-cooldown-wake.runtime.js")
        .then(({ clearSessionCooldownWait }) => clearSessionCooldownWait(abortQueueKey))
        .catch(() => false);
      const clearedCooldownWait = Boolean(endedWait || clearedQueue.cleared);
      if (clearedCooldownWait) {
        const connIds = context.getSessionEventSubscriberConnIds?.();
        if (connIds && connIds.size > 0) {
          context.broadcastToConnIds?.(
            "sessions.changed",
            { sessionKey: abortQueueKey, phase: "abort", ts: Date.now() },
            connIds,
            { dropIfSlow: true },
          );
        }
      }
      respond(true, {
        ok: true,
        aborted: stoppedRunId !== undefined || clearedCooldownWait,
        ...(clearedCooldownWait ? { clearedCooldownWait: true } : {}),
        runIds: stoppedRunId ? [stoppedRunId] : [],
      });
      return;
    }
    if (active.sessionKey !== rawSessionKey) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "runId does not match sessionKey"));
      return;
    }
    if (!canRequesterAbortChatRun(active, requester)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unauthorized"));
      return;
    }

    const cancelledRunIds = cancelAuthorizedPendingChatFollowups({
      context,
      queueKey: abortQueueKey,
      sessionKey: rawSessionKey,
      runIds: new Set([runId]),
      disposition: "cancelled",
    });
    if (cancelledRunIds.length > 0) {
      respond(true, {
        ok: true,
        aborted: false,
        cancelled: true,
        runIds: [],
      });
      return;
    }

    const authorizedSessionRuns = resolveAuthorizedRunIdsForSession({
      chatAbortControllers: context.chatAbortControllers,
      sessionKey: rawSessionKey,
      requester,
    });
    const pausedRunIds = cancelAuthorizedPendingChatFollowups({
      context,
      queueKey: abortQueueKey,
      sessionKey: rawSessionKey,
      runIds: new Set(authorizedSessionRuns.authorizedRunIds),
      disposition: "paused",
    });
    queuePendingChatAbortPersistence({
      runId,
      sessionId: active.sessionId,
      sessionKey: rawSessionKey,
      partialText: context.chatRunBuffers.get(runId),
      abortOrigin: "rpc",
      abortReason: "user_stop",
    });
    const res = abortChatRunById(ops, {
      runId,
      sessionKey: rawSessionKey,
      stopReason: "rpc",
      abortReason: "user_stop",
    });
    if (!res.aborted) {
      discardPendingChatAbortPersistence(runId);
    }
    settleComposerQueueOnAbort(abortQueueKey, requester.isSoftware, operatorStop);
    respond(true, {
      ok: true,
      aborted: res.aborted,
      cancelled: false,
      pausedRunIds,
      runIds: res.aborted ? [runId] : [],
    });
    if (res.aborted) {
      deferAbortedRunCleanup(
        requester.isSoftware
          ? {
              context,
              sessionKey: rawSessionKey,
              runIds: [runId],
              cascadeSubagents: false,
            }
          : {
              context,
              sessionKey: rawSessionKey,
              runIds: [runId],
              cascadeSubagents: true,
              mayReach: appCascadeFilter(client, appProjectLookup),
            },
      );
    }
  },
  "chat.send": holdingChatStart(async (opts, chatStart) => {
    const { params, respond: respondToClient, context, client } = opts;
    // A CARD PRESS holds the card's answer lock from the moment it is accepted
    // (private-repo/1p/plans/ui-cards/, seam S5). A refusal answered after that point gives
    // the lock back through this wrapper; the paths that drop the turn after
    // the acknowledgement call `dropPress` themselves.
    let uiPress: UiResponseAcceptance | null = null;
    const respond: typeof respondToClient = (...args) => {
      if (!args[0]) {
        uiPress?.release();
      }
      respondToClient(...args);
    };
    const dropPress = () => {
      uiPress?.release();
    };
    // G1 patch (turn-timing): anchor the turn before any handler work so the
    // runtime-side prep (validation, attachments, session load) is measurable.
    markGatewayEntry((params as { sessionKey?: string })?.sessionKey);
    if (!validateChatSendParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.send params: ${formatValidationErrors(validateChatSendParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      sessionKey: string;
      message: string;
      thinking?: string;
      deliver?: boolean;
      attachments?: Array<{
        type?: string;
        mimeType?: string;
        fileName?: string;
        content?: unknown;
        // A recording steered mid-turn carries a workspace reference and no
        // bytes. The params schema passes attachments through untouched, so
        // these survive the wire even though the chat attachment shape drops
        // them.
        workspaceId?: unknown;
        path?: unknown;
        size?: unknown;
      }>;
      timeoutMs?: number;
      systemInputProvenance?: InputProvenance;
      systemProvenanceReceipt?: string;
      idempotencyKey: string;
      /** A card press (private-repo/1p/plans/ui-cards/, seam S5): the normal parameters plus this. */
      uiResponse?: unknown;
      /** The page's own context for the message (`ChatSendParamsSchema`): model-only, never shown. */
      extraSystemPrompt?: string;
      /** Start-time-only harness selection for a new chat (`ChatSendParamsSchema`). */
      runOn?: string;
      /** The message's picks for its chat (`ChatSendParamsSchema`). */
      sessionOverrides?: SessionOverrides;
    };
    if ((p.systemInputProvenance || p.systemProvenanceReceipt) && !isAcpBridgeClient(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "system provenance fields are reserved for the ACP bridge"),
      );
      return;
    }
    // Where a message came from is the runtime's to stamp
    // (`sessions/message-origin.ts`), never a caller's, the bridge's included.
    if (p.systemInputProvenance?.origin !== undefined) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "message origin is stamped by the runtime, not by this caller."),
      );
      return;
    }
    // And so is who made the scheduled jobs it carries (`sessions/turn-scheduled-jobs.ts`).
    if (p.systemInputProvenance?.scheduledJobMakers !== undefined) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, SCHEDULED_JOB_MAKERS_NOT_STATED));
      return;
    }
    // And so is a message from another session: the bridge's own is the editor's (`external_user`).
    if (p.systemInputProvenance?.kind === "inter_session") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, INTER_SESSION_NOT_STATED));
      return;
    }
    // And so is the session that drove it into a coding harness (`agents/harness-permissions/drive.ts`).
    if (p.systemInputProvenance?.driverSessionKey !== undefined) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, HARNESS_DRIVER_NOT_STATED));
      return;
    }
    // And so is everything else but the bridge's own shape: the bridge is known only by what its connect frame says
    // (`isAcpBridgeClient`), so claiming it may state nothing a turn could be widened by.
    const bridgeRefusal = acpBridgeProvenanceRefusal(p.systemInputProvenance);
    if (bridgeRefusal) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, bridgeRefusal));
      return;
    }
    // A CODING HARNESS, calling through `/mcp` with its API key. Its words are
    // never the operator's, so it never takes the direct run below: it goes
    // through the attributed-peer door onto the durable queue, named as itself
    // (`chat-send-harness.ts`). Before anything else here, because every
    // branch below builds a turn as the operator.
    const callerIdentity = resolveCallerIdentity(client);
    if (callerIdentity.kind === "api-key") {
      if (requestNamesPicks(p)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "A coding harness can't pick the account pool, the model or anything else for the chat it writes to. Nothing was sent. Send the message without picks.",
          ),
        );
        return;
      }
      const outcome = await sendHarnessChatMessage(
        {
          caller: callerIdentity.caller,
          sessionKey: p.sessionKey,
          message: p.message,
          idempotencyKey: p.idempotencyKey,
          ...(p.attachments ? { attachments: p.attachments } : {}),
        },
        {
          sanitize: sanitizeChatSendMessageInput,
          isChatBusy: (key) => Boolean(findActiveChatRunId(context, key)) || resolveQueuedRunPending(key),
          loadModelCatalog: () => context.loadGatewayModelCatalog(),
          log: context.logGateway,
        },
      );
      if (outcome.ok) {
        respond(true, outcome.payload);
      } else {
        respond(false, undefined, outcome.error);
      }
      return;
    }
    const rawSessionKey = p.sessionKey;
    const loadedSession = loadSessionEntry(rawSessionKey);
    const { cfg, storePath, canonicalKey: sessionKey } = loadedSession;
    let { entry } = loadedSession;
    // Only a plain typed stop (no card response and no attachments) bypasses the damaged-chat refusal.
    const stopRequest = !p.uiResponse && !p.attachments?.length && isChatStopCommandText(p.message);
    const damagedChat = stopRequest ? undefined : damagedChatOf(loadedSession);
    if (damagedChat) {
      respond(false, undefined, damagedChatRefusal(damagedChat));
      return;
    }
    const isSoftwareCaller = isPlatformCallerClient(client);
    const softwareActor = client?.internal?.platformCaller?.actor;
    let softwareNewSession = false;
    if (isSoftwareCaller) {
      const sessionAccess = checkPlatformCallerSessionAccess({
        cfg,
        actor: softwareActor,
        sessionKey: rawSessionKey,
        canonicalKey: sessionKey,
        entry,
      });
      if (!sessionAccess.ok) {
        respond(false, undefined, platformCallerManageWsError(sessionAccess.message));
        return;
      }
      softwareNewSession = sessionAccess.isNewSession;
    }
    const authorityCfg = loadConfig();
    const sessionAgentId = resolveSessionAgentId({
      sessionKey,
      config: authorityCfg,
    });
    if (isEngramAgentId(sessionAgentId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "engram_coordinator_admission_required"));
      return;
    }
    // A HARNESS'S OWN SUBAGENT runs only under the harness chat that started it
    // (`gateway/harness-subagent-session.ts`): its session takes no message.
    const subagentRefusal = harnessSubagentSendRefusal(entry);
    if (subagentRefusal) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, subagentRefusal));
      return;
    }
    // A HARNESS AGENT'S NEW CHAT (agents/agent-harness/open-chat.ts): a person
    // writing into it gives it its ACP metadata and stamps `messageOrigin: "operator"`
    // before anything below reads the entry, so it runs on its harness like any
    // harness chat. Only a send with no declared provenance, on an operator-
    // authenticated connection that is not the runtime's own, is a person's own.
    const platformSender = platformCallerSenderFields(client);
    const operatorDashboardConnection =
      client?.internal === undefined &&
      connectionCarriesOwnerAuthority({
        scopes: client?.connect?.scopes,
        ...appSenderFields(client).ownerConnection,
        ...platformSender.ownerConnection,
      });
    if (requestNamesPicks(p) && resolveA2aExecution(sessionAgentId).kind === "remote") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "This agent runs on another installation, which chooses its account pool and model. Nothing was sent. Clear the picks and send the message again.",
        ),
      );
      return;
    }
    const readPicks = readChatSendPicks(p, {
      ...startPickRights(client),
      runOn: operatorDashboardConnection,
    });
    if (!readPicks.ok) {
      respond(false, undefined, readPicks.error);
      return;
    }
    const { picks } = readPicks;
    // A message sent while a reply runs joins that turn, which its own account pool pays for: picks can't ride with it.
    const picksMeetRunningReply = () =>
      picksChangeRow(picks) &&
      !isChatStopCommandText(p.message) &&
      !context.dedupe.get(`chat:${p.idempotencyKey}`) &&
      !context.chatAbortControllers.get(p.idempotencyKey) &&
      (Boolean(findActiveChatRunId(context, sessionKey) ?? findActiveChatRunId(context, rawSessionKey)) ||
        Boolean(peekAcceptPending(sessionKey)) ||
        resolveQueuedRunPending(rawSessionKey, sessionKey, entry?.sessionId) ||
        // The messages that wait for the chat's computer run on the picks they were sent with.
        isSessionWaitingForComputer(sessionKey) ||
        Boolean(entry?.sessionId && isEmbeddedPiRunActive(entry.sessionId)));
    const runningReplyRefusal = () =>
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "Another message in this chat is still running or waiting, so the picks sent with this one can't be used yet. Nothing was sent. Queue the message, or send it again when that one is done.",
        { details: picksRefusedDetails() },
      );
    if (picksMeetRunningReply()) {
      respond(false, undefined, runningReplyRefusal());
      return;
    }
    const harnessChat = stopRequest
      ? ({ kind: "not_applicable" } as const)
      : await openHarnessAgentChat({
          cfg: authorityCfg,
          sessionKey,
          readEntry: () => entry,
          byPerson: p.systemInputProvenance === undefined && operatorDashboardConnection,
          ...openingPicks(picks),
          startedOnAuto: picks.onAuto,
          // A command is no request to choose a model for.
          ...(isControlCommandMessage(p.message, authorityCfg)
            ? {}
            : { prompt: extractInlineUserTextForLimit(p.message ?? "").trim() }),
          refuseStartOnArc: firstModelCheck({
            client,
            cfg: authorityCfg,
            sessionKey,
            picks: picks.patch,
            readEntry: () => entry,
            loadGatewayModelCatalog: context.loadGatewayModelCatalog,
          }),
        });
    if (harnessChat.kind === "refused") {
      respond(false, undefined, chatStartRefusedError(harnessChat.message, harnessChat.details));
      return;
    }
    if (harnessChat.kind === "opened") {
      entry = loadSessionEntry(rawSessionKey).entry;
    }
    // THE REMOTE BRANCH, and it is here rather than lower down on purpose: an
    // imported agent executes on the instance that published it, so the decision
    // has to be taken before this handler builds any local turn state -- before
    // the reply pipeline picks a model, before attachments are prepared and
    // before a workspace is touched (`docs/architecture.md`). It also sits above
    // `isAuthorizedSessionAgent`, which refuses every imported id centrally and
    // would otherwise answer "unknown agent" for an agent that plainly exists.
    //
    // A refusal never falls back to main and never runs the registration here.
    const a2aExecution = resolveA2aExecution(sessionAgentId);
    if (a2aExecution.kind === "refused") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, describeA2aExecutionRefusal(a2aExecution.reason, sessionAgentId), {
          details: { reason: a2aExecution.reason },
        }),
      );
      return;
    }
    if (a2aExecution.kind === "remote") {
      // The send itself is `a2a/conversation/outbound.ts`: everything about
      // grants, conversations, the causal chain and the projection lives there,
      // and this file gets the branch and one call. It answers as soon as the
      // exchange has STARTED, because the host agent's turn takes as long as a
      // turn takes and its answer arrives in this chat afterwards, exactly as a
      // local reply does.
      const remoteText = sanitizeChatSendMessageInput(p.message);
      if (!remoteText.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, remoteText.error));
        return;
      }
      // THE STOP COMMAND, HERE, because this branch returns on every path and
      // the stop door further down is never reached from a chat whose agent
      // runs elsewhere: typed stop crossed to the other instance as a sentence
      // and stopped nothing. The same call and the same requester as that door
      // and as `chat.abort`, not awaited for the same reason, and the same
      // answer shape. Nothing is written and nothing is sent to the peer.
      if (isChatStopCommandText(remoteText.message)) {
        const remoteStopRequester = resolveChatAbortRequester(client);
        if (!remoteStopRequester.isSoftware) {
          void cancelA2aDirectChatTurns({
            sessionKey: rawSessionKey,
            requester: remoteStopRequester,
          }).catch(() => {
            // Its own log carries the cause; a person's Stop never fails on this.
          });
        }
        respond(true, { ok: true, aborted: false, runIds: [] });
        return;
      }
      if (isSoftwareCaller) {
        const turnBudget = consumePlatformCallerAgentTurnBudget(softwareActor);
        if (!turnBudget.allowed) {
          respond(false, undefined, platformCallerRateLimitWsError(turnBudget));
          return;
        }
        if (softwareNewSession) {
          const ensured = await ensurePlatformCallerNewSessionEntry({
            cfg,
            storePath,
            rawSessionKey,
            actor: softwareActor,
          });
          if (!ensured.ok) {
            respond(false, undefined, platformCallerManageWsError(ensured.message));
            return;
          }
          if (ensured.entry) {
            entry = ensured.entry;
          }
        }
      }
      // FILES, BY STRUCTURE. A message's attachments are the `<chat-attachments>`
      // manifest of workspace references the browser put in it, exactly as in a
      // local chat, and its ONE codec lifts them out here. The manifest never
      // crosses to the other instance: what crosses is the person's own words
      // and one offered set, made under this instance's own authority once the
      // conversation is known (`a2a/files/conversation-files-offer.ts`). The
      // person's own chat keeps the whole message, manifest and all, which is
      // what draws their attachments in their own bubble.
      const duplicateRemote = await findDuplicateClientMessageId({
        sessionKey,
        aliasSessionKeys: [rawSessionKey],
        candidateIds: [p.idempotencyKey],
        transcriptPath: resolveIdempotencyTranscriptPath({
          sessionId: entry?.sessionId,
          storePath,
          sessionFile: entry?.sessionFile,
          agentId: sessionAgentId,
        }),
      });
      if (duplicateRemote) {
        respond(false, undefined, duplicateMessageIdErrorShape());
        return;
      }
      const lifted = extractAttachmentManifestFromText(remoteText.message);
      const sent = await sendA2aConversationMessage({
        sessionKey,
        target: a2aExecution.target,
        transport: a2aExecution.transport,
        text: lifted.text,
        localText: remoteText.message,
        prepareFiles: (conversation, crossingText) =>
          prepareA2aOutgoingFiles({
            contextKey: conversation.contextKey,
            sessionKey,
            text: crossingText,
            attachments: lifted.attachments,
          }),
        idempotencyKey: p.idempotencyKey,
        // The browser keeps its own copy of a message until a transcript row
        // carries the same client id, and retires it on nothing else. The same
        // rule as the local turn below, so the person's row is acknowledged
        // here the way it is there.
        ...(isChatUiClient(client?.connect?.client) ? { clientMessageId: p.idempotencyKey } : {}),
        provenance: platformSender.turnProvenance ??
          appSenderFields(client).turnProvenance ??
          normalizeInputProvenance(p.systemInputProvenance) ?? {
            kind: "external_user",
            sourceChannel: "webchat",
          },
        // WHO IS STARTING THIS, stamped on the task so Stop can ask the same
        // question the local abort asks. Resolved by the SAME helper the local
        // rule uses, so a device is spelled one way on both halves of this RPC.
        requester: resolveChatAbortRequester(client),
      });
      if (sent.status === "refused") {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, describeA2aExecutionRefusal(sent.reason, sessionAgentId), {
            details: { reason: sent.reason },
          }),
        );
        return;
      }
      recordAcceptedClientMessageIds({
        sessionKey,
        candidateIds: [p.idempotencyKey],
      });
      respond(true, {
        status: "started" as const,
        sessionKey,
        contextKey: sent.context.contextKey,
      });
      return;
    }
    // THE OTHER SIDE OF THE SAME CHAT, and it is refused rather than run. This
    // chat belongs to a conversation ANOTHER instance started with an agent
    // this one published, and this instance has no way to begin a message into
    // it: that needs the requester's return origin, which travels in the signed
    // pairing request and is recorded on the grant. Running the local turn
    // instead is the worst of the three answers available -- the person would
    // watch a reply that the peer never sees, and if a task stream happens to
    // be open their words reach the peer inside the AGENT's next projected
    // reply, attributed to the agent. So they are told, in the chat they are
    // looking at, that it does not go anywhere yet.
    if (isA2aHostedChat(sessionKey)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, describeA2aExecutionRefusal("no_return_channel", sessionAgentId), {
          details: { reason: "no_return_channel" },
        }),
      );
      return;
    }
    const authoritySessionKey = rawSessionKey.toLowerCase().startsWith("agent:") ? rawSessionKey : sessionKey;
    const stopDamagedChat = stopRequest ? damagedChatOf(loadedSession) : undefined;
    if (
      !stopDamagedChat &&
      !isAuthorizedSessionAgent({
        cfg: authorityCfg,
        sessionKey: authoritySessionKey,
        entry,
      })
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          isAcpSessionKey(sessionKey)
            ? "chat.send unavailable ACP session"
            : `chat.send unknown agent id "${sessionAgentId}"`,
        ),
      );
      return;
    }
    aliasGatewayEntry(rawSessionKey, sessionKey);
    const sendPolicy = resolveSendPolicy({
      cfg,
      entry,
      sessionKey,
      channel: entry?.channel,
      chatType: entry?.chatType,
    });
    if (sendPolicy === "deny") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "send blocked by session policy"));
      return;
    }
    const handleStopCommand = () => {
      const stopRequester = resolveChatAbortRequester(client);
      const operatorStop = connectionStopsAsOperator(client, stopRequester);
      // The same check as `chat.abort` above, for a stop typed into a harness's chat.
      const harnessRefusal = acpSessionStopAdminRefusal(cfg, rawSessionKey, operatorStop);
      if (harnessRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, harnessRefusal));
        return;
      }
      if (!stopRequester.isSoftware) {
        void cancelA2aDirectChatTurns({
          sessionKey: rawSessionKey,
          requester: stopRequester,
        }).catch(() => {
          // Its own log carries the cause; a person's Stop never fails on this.
        });
      }
      const res = abortChatRunsForSessionKeyWithPartials({
        context,
        ops: createChatAbortOps(context),
        sessionKey: rawSessionKey,
        queueKey: sessionKey,
        abortOrigin: "stop-command",
        stopReason: "stop",
        requester: stopRequester,
        operatorStop,
      });
      if (res.unauthorized) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unauthorized"));
        return;
      }
      withdrawWaitingTurnForOperatorOnAbort(sessionKey, operatorStop);
      settleComposerQueueOnAbort(sessionKey, stopRequester.isSoftware, operatorStop);
      respond(true, { ok: true, aborted: res.aborted, runIds: res.runIds });
      deferAbortedRunCleanup({
        context,
        sessionKey: rawSessionKey,
        runIds: res.runIds,
        cascadeSubagents: false,
      });
    };
    if (stopRequest) {
      const sanitizedStop = sanitizeChatSendMessageInput(p.message);
      if (!sanitizedStop.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, sanitizedStop.error));
        return;
      }
      if (isChatStopCommandText(sanitizedStop.message)) {
        handleStopCommand();
        return;
      }
      if (stopDamagedChat) {
        respond(false, undefined, damagedChatRefusal(stopDamagedChat));
        return;
      }
    }
    if (p.uiResponse !== undefined) {
      // The press is the operator speaking, so it takes this door like typed
      // text and steers or queues exactly as typed text does. The text is the
      // server's, and the turn runs with command authority off so nothing in
      // a value is read as a directive (`CommandAuthorized` below).
      const accepted = await acceptUiResponseAtDoor({
        uiResponse: p.uiResponse,
        sessionKey: rawSessionKey,
        client,
        idempotencyKey: p.idempotencyKey,
      });
      if (!accepted.ok) {
        respond(false, undefined, uiResponseRefusalError(accepted));
        return;
      }
      uiPress = accepted;
    }
    const typedMessage = uiPress ? uiPress.message : p.message;
    const inlineUserTurnRejection = getInlineUserTurnRejection(typedMessage);
    if (inlineUserTurnRejection) {
      let rejectionSessionEntry = entry;
      if (!rejectionSessionEntry?.sessionId && storePath) {
        // Bounded, not whole-map (#735). MULTI-key: the migrate-and-prune moves
        // the survivor onto the canonical key and deletes the other spellings.
        const rejectionTarget = resolveGatewaySessionStoreTarget({
          cfg,
          key: rawSessionKey,
        });
        rejectionSessionEntry = await updateSessionStoreKeys({
          storePath,
          caller: "gateway:chat",
          sessionKeys: rejectionTarget.storeKeys,
          mutate: async (store) => {
            const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
              cfg,
              key: rawSessionKey,
              store,
            });
            const existing = store[primaryKey];
            const softwareStarter = isSoftwareCaller ? platformCallerSessionStarter(softwareActor) : "";
            const nonOwnerNewSession =
              !existing && (appIsTheOperator(client) === false || isNonOwnerDeviceConnection(client));
            const merged = mergeSessionEntry(existing, {
              sessionId: existing?.sessionId ?? randomUUID(),
              updatedAt: Date.now(),
              // Nothing runs: a row made here only keeps the refusal, and the chat has still to start.
              ...(chatRowHasStarted(existing) ? {} : { startRefused: true as const }),
              ...(isSoftwareCaller && !existing && softwareStarter
                ? { messageOrigin: "api" as const, startedBy: softwareStarter }
                : nonOwnerNewSession
                  ? { messageOrigin: "api" as const }
                  : {}),
            });
            store[primaryKey] = merged;
            return merged;
          },
        });
      }
      try {
        const result = await appendInlineUserTurnRejectionSystemEntry({
          sessionKey,
          rejection: inlineUserTurnRejection,
          idempotencyKey: `${p.idempotencyKey}:inline-user-turn-rejected`,
          ...(rejectionSessionEntry ? { sessionEntry: rejectionSessionEntry } : {}),
          ...(storePath ? { storePath } : {}),
          agentId: sessionAgentId,
        });
        if (!result.ok) {
          context.logGateway.warn(`inline user-turn rejection persistence failed: ${result.error ?? "unknown error"}`);
        }
      } catch (error) {
        context.logGateway.warn(`inline user-turn rejection persistence failed: ${formatForLog(error)}`);
      }
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, formatInlineUserTurnRejection(inlineUserTurnRejection), {
          details: buildInlineUserTurnRejectionDetails(inlineUserTurnRejection),
        }),
      );
      return;
    }
    const sanitizedMessageResult = sanitizeChatSendMessageInput(typedMessage);
    if (!sanitizedMessageResult.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, sanitizedMessageResult.error));
      return;
    }
    const systemReceiptResult = normalizeOptionalChatSystemReceipt(p.systemProvenanceReceipt);
    if (!systemReceiptResult.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, systemReceiptResult.error));
      return;
    }
    const chatUiClient = isChatUiClient(client?.connect?.client);
    // A jailed agent's chat: the operator's web uploads move into the chat's
    // own folder, where its run can read them. Only the chat UI's own send: a
    // card press never carries an upload.
    const uploadCfg = loadConfig();
    const inboundMessage =
      chatUiClient && !uiPress
        ? await placeJailedChatWebUploads({
            cfg: uploadCfg,
            sessionKey: rawSessionKey,
            message: sanitizedMessageResult.message,
          })
        : sanitizedMessageResult.message;
    // Web-upload `read` grants belong ONLY to an owner-authenticated chat UI
    // send (`operatorDashboardConnection` checks `connectionCarriesOwnerAuthority`
    // + no `client.internal`) and ONLY for real existing files resolved strictly
    // inside the chat workspace's uploads folder. A non-owner `operator.write`
    // connection or app declaring a UI client id never gets a grant.
    const webUploadAttachmentPaths =
      chatUiClient && !uiPress && p.systemInputProvenance === undefined && operatorDashboardConnection
        ? await resolveVerifiedWebUploadAttachmentPaths({
            cfg: uploadCfg,
            sessionKey,
            message: inboundMessage,
            ownerConnection: operatorDashboardConnection,
          })
        : [];
    // What the CALLER declared, kept apart from the default below. chat.send
    // tags every turn `external_user` unless the ACP bridge says otherwise, so
    // the default says nothing about who sent this turn -- only the declaration
    // does, and only the declaration suppresses the session's owner-authority
    // stamp (planning/oc-cron-owner-only-flip.md, mechanism B).
    const nonOwnerDevice = isNonOwnerDeviceConnection(client);
    const declaredInputProvenance = normalizeInputProvenance(p.systemInputProvenance);
    // An Arc app's, software caller's, or non-owner device's turn is stamped from its connection.
    const inputProvenance =
      platformSender.turnProvenance ??
      appSenderFields(client).turnProvenance ??
      (nonOwnerDevice ? nonOwnerDeviceTurnProvenance(declaredInputProvenance) : undefined) ??
      declaredInputProvenance ??
      ({
        kind: "external_user" as const,
        sourceChannel: "webchat",
      } satisfies InputProvenance);
    // A person pressing send in the web chat or the Sidekick app (a card press too): a chat client, with the provenance
    // defaulted above, on a connection that is no Arc app, software caller, other person's device or the runtime's own.
    // Any other operator.write client may be a script. Noted once the send is known not to be a repeat (below).
    const personSend =
      chatUiClient &&
      declaredInputProvenance === undefined &&
      platformSender.turnProvenance === undefined &&
      appSenderFields(client).turnProvenance === undefined &&
      !nonOwnerDevice &&
      !hasRuntimeInternalCallerMark(client?.internal);
    const systemProvenanceReceipt = systemReceiptResult.receipt;
    // A person speaking into this chat breaks any A2A causal chain it carries.
    // The chain's durable home is the conversation row, so nothing resets it on
    // its own, and a teammate conversation with a peer would otherwise walk to
    // the bound over a long-running chat and refuse for ever. The direct-chat
    // case is broken on the send itself (`conversation/local-actor.ts`); this is
    // the one where the operator types to a LOCAL agent that answers outward.
    // Best-effort: a chat that resets nothing is every chat on an instance that
    // has never paired, and a failure here must not cost the operator a turn.
    void resetA2aChainsForLocalTurn({
      sessionKey: rawSessionKey,
      provenance: inputProvenance,
    }).catch((err) => {
      context.logGateway?.warn(
        `a2a chain reset failed for ${rawSessionKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    const stopCommand = isChatStopCommandText(inboundMessage);
    if (
      !stopCommand &&
      !context.dedupe.get(`chat:${p.idempotencyKey}`) &&
      !context.chatAbortControllers.get(p.idempotencyKey)
    ) {
      const duplicate = await findDuplicateClientMessageId({
        sessionKey,
        aliasSessionKeys: [rawSessionKey],
        candidateIds: [p.idempotencyKey],
        transcriptPath: resolveIdempotencyTranscriptPath({
          sessionId: entry?.sessionId,
          storePath,
          sessionFile: entry?.sessionFile,
          agentId: sessionAgentId,
        }),
      });
      if (duplicate) {
        respond(false, undefined, duplicateMessageIdErrorShape());
        return;
      }
    }
    const normalizedAttachments = normalizeRpcAttachmentsToChatAttachments(p.attachments);
    // A steered voice note arrives as a workspace reference carrying no bytes.
    // Decode it here so everything downstream sees an ordinary text message,
    // which is what lets a recording steer a running turn on the same terms as
    // typing: by the time it lands, nothing about it is still audio.
    //
    // Read the RAW attachments, not the normalised ones: normalisation keeps
    // only `content` and drops every reference field, then filters out whatever
    // has no content -- so a reference recording disappears there entirely and
    // arrives as a silent file.
    let transcribedMessage = inboundMessage;
    const hasAudioAttachment = (p.attachments ?? []).some(
      (att) => typeof att?.mimeType === "string" && att.mimeType.startsWith("audio/"),
    );
    // Check software turn budget (without consuming a slot) before paid audio transcription,
    // leaving `/stop` commands unaffected.
    if (hasAudioAttachment && isSoftwareCaller && !stopCommand) {
      const preflightBudget = peekPlatformCallerAgentTurnBudget(softwareActor);
      if (!preflightBudget.allowed) {
        respond(false, undefined, platformCallerRateLimitWsError(preflightBudget));
        return;
      }
    }
    if (hasAudioAttachment) {
      let voiceWorkspaceRoot: string | undefined;
      try {
        voiceWorkspaceRoot = resolveRunWorkspaceDir({
          workspaceDir: undefined,
          sessionKey,
          config: cfg,
        }).workspaceDir;
      } catch {
        // No resolvable workspace: reference audio passes through untouched.
      }
      const audioResult = await transcribeAudioAttachments({
        message: transcribedMessage,
        attachments: webchatTranscribableAttachments(p.attachments ?? []),
        cfg,
        agentId: sessionAgentId,
        sessionKey,
        workspaceRoot: voiceWorkspaceRoot,
        log: context.logGateway,
        // The recording's turn, by the dictation door's rule: the connection's owner authority and the chat (T-1207).
        turnContext: resolveDictationTurnUseContext({
          client,
          sessionKey,
          agentId: sessionAgentId,
          newChatPoolId: resolvePickedPoolId({
            picked: picks.patch?.poolId,
            sessionKey,
            agentId: sessionAgentId,
            config: cfg,
          }),
        }),
      });
      // A recording's transcript IS the message, so there is nothing useful to
      // deliver without it. Keeping the untranscribed text delivered a silent
      // .webm and reported success, which is indistinguishable from a working
      // send: the agent answers the wrong thing, or spends a turn working out
      // that it cannot hear. Say so instead, on the same terms as the idle
      // send path, and let the operator retry.
      if (audioResult.voiceTranscriptionFailed) {
        // A chat whose pool holds no transcriber's account says so (its own pool only), else the generic failure.
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, audioResult.refusal ?? RECORDING_TRANSCRIPTION_FAILED),
        );
        return;
      }
      // Only the message is taken back. Reference audio never reached
      // `normalizedAttachments` in the first place, so there is nothing there
      // to replace, and inline audio is already handled by the same call.
      transcribedMessage = audioResult.message;
    }
    const rawMessage = transcribedMessage.trim();
    if (!rawMessage && normalizedAttachments.length === 0) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "message or attachment required"));
      return;
    }
    // Start from the transcribed text, not the inbound text. A voice note whose
    // audio is a workspace reference leaves `normalizedAttachments` empty, so
    // the parse below is skipped entirely and this value is what reaches the
    // model. Seeding it from `inboundMessage` threw the transcript away and
    // delivered an empty turn.
    let parsedMessage = transcribedMessage;
    let parsedImages: ChatImageContent[] = [];
    if (normalizedAttachments.length > 0) {
      try {
        const parsed = await parseMessageWithAttachments(transcribedMessage, normalizedAttachments, {
          maxBytes: 5_000_000,
          log: context.logGateway,
        });
        parsedMessage = parsed.message;
        parsedImages = parsed.images;
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
        return;
      }
    }
    // Surface a restart-interrupted previous run BEFORE this run is dispatched:
    // the embedded runner snapshots the transcript when it starts, so the
    // gateway-restart notice must be appended now to land on the leaf path the
    // run will build its model context from (appended any later, the transcript
    // forks and the model never sees it). Skipped for Stop presses -- they abort
    // rather than start a turn.
    if (!stopCommand) {
      prepareGatewayRestartRecoveryForOperatorTurn({
        sessionKey,
        chatAbortControllers: context.chatAbortControllers,
      });
    }
    const timeoutMs = resolveAgentTimeoutMs({
      cfg,
      overrideMs: p.timeoutMs,
    });
    const now = Date.now();
    const clientRunId = p.idempotencyKey;
    const clientMessageId = chatUiClient ? clientRunId : undefined;
    traceChat("chat.send.received", {
      sessionKey,
      requestedSessionKey: rawSessionKey,
      clientId: clientRunId,
      messageChars: inboundMessage.length,
      attachmentCount: normalizedAttachments.length,
    });

    if (stopCommand) {
      handleStopCommand();
      return;
    }

    const cached = context.dedupe.get(`chat:${clientRunId}`);
    if (cached) {
      const visible = redactDedupeEntryForClient(cached, client);
      respond(visible.ok, visible.payload, visible.error, {
        cached: true,
      });
      return;
    }

    const activeExisting = context.chatAbortControllers.get(clientRunId);
    if (activeExisting) {
      respond(true, { runId: clientRunId, status: "in_flight" as const }, undefined, {
        cached: true,
        runId: clientRunId,
      });
      return;
    }

    if (personSend) {
      notePersonActivity();
    }

    if (isSoftwareCaller) {
      const turnBudget = consumePlatformCallerAgentTurnBudget(softwareActor);
      if (!turnBudget.allowed) {
        respond(false, undefined, platformCallerRateLimitWsError(turnBudget));
        return;
      }
      if (softwareNewSession) {
        const ensured = await ensurePlatformCallerNewSessionEntry({
          cfg,
          storePath,
          rawSessionKey,
          actor: softwareActor,
        });
        if (!ensured.ok) {
          respond(false, undefined, platformCallerManageWsError(ensured.message));
          return;
        }
        if (ensured.entry) {
          entry = ensured.entry;
        }
      }
    } else if ((appIsTheOperator(client) === false || nonOwnerDevice) && !entry && storePath) {
      // Match `sessions.create` and `agent`: a brand-new row created by a non-owner app starts with
      // `messageOrigin: "api"` so an unrecorded `dashboard:*`/`aa:*` key cannot read as the operator's.
      const newAppTarget = resolveGatewaySessionStoreTarget({
        cfg,
        key: rawSessionKey,
      });
      entry = await updateSessionStoreKeys({
        storePath,
        caller: "gateway:chat-app-session",
        sessionKeys: newAppTarget.storeKeys,
        mutate: (store) => {
          const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
            cfg,
            key: rawSessionKey,
            store,
          });
          const existing = store[primaryKey];
          if (existing) {
            return existing;
          }
          const created = mergeSessionEntry(undefined, {
            sessionId: randomUUID(),
            updatedAt: Date.now(),
            messageOrigin: "api" as const,
          });
          store[primaryKey] = created;
          return created;
        },
      });
    }

    const shouldStampCustomOperatorOrigin =
      !uiPress &&
      !nonOwnerDevice &&
      p.systemInputProvenance === undefined &&
      operatorDashboardConnection &&
      client?.connect?.role === "operator" &&
      chatUiClient &&
      !isGatewayCliClient(client?.connect?.client) &&
      normalizeGatewayClientName(client?.connect?.client?.id) !== GATEWAY_CLIENT_NAMES.CLI &&
      !entry &&
      Boolean(storePath) &&
      isCustomOperatorChatKeyEligibleForOriginStamp(sessionKey, authorityCfg);

    // The picks are on the chat's row before the message is accepted, so one that can't be used still refuses it.
    let picksAnswer: Partial<StartPicksAnswer> = p.sessionOverrides ? { appliedOverrides: picks.named } : {};
    if (picksChangeRow(picks)) {
      if (picksMeetRunningReply()) {
        respond(false, undefined, runningReplyRefusal());
        return;
      }
      const stored = await storeStartPicks({
        cfg,
        sessionKey: rawSessionKey,
        picks,
        ...(shouldStampCustomOperatorOrigin ? { newSessionMessageOrigin: "operator" as const } : {}),
        autoAnswered: "auto" in harnessChat,
        loadGatewayModelCatalog: context.loadGatewayModelCatalog,
      });
      if (!stored.ok) {
        respond(false, undefined, stored.error);
        return;
      }
      const { applied } = stored;
      entry = applied.entry;
      picksAnswer = startPicksAnswer(applied);
      recordChatGeneration({
        sessionKey,
        agentId: sessionAgentId,
        sessionId: applied.entry.sessionId,
        playerOneSessionVersion: applied.entry.playerOneSessionVersion,
        warn: (message) => context.logGateway.warn(message),
      });
      const announced = await announceStartPicks({
        sessionKey,
        storePath: stored.storePath,
        agentId: sessionAgentId,
        messageId: clientRunId,
        applied,
      });
      if (!announced.ok) {
        respond(false, undefined, announced.error);
        return;
      }
      if (context.chatAbortControllers.get(clientRunId)) {
        // The same message, sent again, started while this one stored its picks.
        respond(true, { runId: clientRunId, status: "in_flight" as const }, undefined, {
          cached: true,
          runId: clientRunId,
        });
        return;
      }
    } else if (shouldStampCustomOperatorOrigin && storePath) {
      // A brand-new custom non-dashboard chat started directly by the operator's own
      // connection records `messageOrigin: "operator"` so later runtime notices and
      // follow-up turns inherit the operator ceiling without widening unrecorded keys.
      const customOriginTarget = resolveGatewaySessionStoreTarget({
        cfg,
        key: rawSessionKey,
      });
      entry = await updateSessionStoreKeys({
        storePath,
        caller: "gateway:chat-custom-operator-session",
        sessionKeys: customOriginTarget.storeKeys,
        mutate: (store) => {
          const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
            cfg,
            key: rawSessionKey,
            store,
          });
          const existing = store[primaryKey];
          if (existing) {
            return existing;
          }
          const created = mergeSessionEntry(undefined, {
            sessionId: randomUUID(),
            updatedAt: Date.now(),
            messageOrigin: "operator" as const,
            // Only the origin is settled: the chat starts when the dispatch saves its row, and a queued message waits.
            startRefused: true as const,
          });
          store[primaryKey] = created;
          return created;
        },
      });
    }

    const persistServerOwnedFailure = async (failure: unknown): Promise<boolean> => {
      try {
        const failureMessage = failure instanceof Error ? failure.message : String(failure);
        const persisted = await persistChatRequestFailureInSessionLane({
          sessionKey,
          message: buildChatRequestFailureMessage(inboundMessage, p.attachments),
          idempotencyKey: clientRunId,
          ...(clientMessageId ? { clientMessageId } : {}),
          ...(inputProvenance
            ? { provenance: inputProvenance }
            : clientMessageId
              ? {
                  provenance: {
                    kind: "external_user",
                    sourceChannel: "webchat",
                  },
                }
              : {}),
          rawError: failureMessage,
          failure,
        });
        if (!persisted.ok) {
          context.logGateway.warn(`webchat server failure persistence failed: ${persisted.error ?? "unknown error"}`);
        }
        return persisted.ok;
      } catch (persistError) {
        context.logGateway.warn(`webchat server failure persistence failed: ${formatForLog(persistError)}`);
        return false;
      }
    };

    // Settles when the operator's message that lifted a halt has been dispatched, so what others wrote while the
    // session was halted is queued after it, never before (A-1125-49, the Arc lead).
    let releaseHeldInputs: () => void = () => {};
    try {
      // Record this run's terminal lifecycle outcome from the start. The
      // completion below reads it, and a run that fails can fail before anyone
      // waits on it -- which is when the listener would otherwise be installed.
      ensureAgentRunTracking();
      const abortController = new AbortController();
      const ownerSoftwareActor = normalizeOptionalText(client?.internal?.platformCaller?.actor);
      context.chatAbortControllers.set(clientRunId, {
        controller: abortController,
        sessionId: entry?.sessionId ?? clientRunId,
        sessionKey: rawSessionKey,
        startedAtMs: now,
        expiresAtMs: resolveChatRunExpiresAtMs({ now, timeoutMs }),
        ownerConnId: normalizeOptionalText(client?.connId),
        ownerDeviceId: normalizeOptionalText(client?.connect?.device?.id),
        ...(ownerSoftwareActor ? { ownerSoftwareActor } : {}),
      });
      // The answer names the chat by the key it is filed under, as the remote
      // and harness answers do: a client that sent a bare key (`main`,
      // `acp-bridge:<uuid>`) learns the key this run's events will carry.
      const ackPayload = {
        runId: clientRunId,
        status: "started" as const,
        sessionKey,
        ...picksAnswer,
      };
      traceChat("chat.send.acknowledged", {
        sessionKey,
        requestedSessionKey: rawSessionKey,
        clientId: clientRunId,
        runId: clientRunId,
      });
      respond(true, ackPayload, undefined, { runId: clientRunId });
      const persistedImagesPromise = persistChatSendImages({
        images: parsedImages,
        client,
        logGateway: context.logGateway,
      });

      const trimmedMessage = parsedMessage.trim();
      const injectThinking = Boolean(p.thinking && trimmedMessage && !trimmedMessage.startsWith("/"));
      // Older webchat builds append an optimistic-dedup marker on a trailing
      // line (`\n<!-- clientId:UUID -->`). New clients use structured metadata,
      // but the legacy marker still has to be stripped from the command body:
      // stripStructuralPrefixes collapses the newline into a space, folding the
      // marker onto the command's argument line and breaking strict-arg parsing
      // (e.g. `/fast on` -> "Usage", `/compact` compacting with the marker as
      // bogus instructions). Legacy Body / RawBody keep it; commands see it clean.
      const commandReadyMessage = stripWebchatClientIdMarker(parsedMessage);
      const commandBody = injectThinking ? `/think ${p.thinking} ${commandReadyMessage}` : commandReadyMessage;
      const messageForAgent = systemProvenanceReceipt
        ? [systemProvenanceReceipt, parsedMessage].filter(Boolean).join("\n\n")
        : parsedMessage;
      const clientInfo = client?.connect?.client;
      const { originatingChannel, originatingTo, accountId, messageThreadId, explicitDeliverRoute } =
        resolveChatSendOriginatingRoute({
          client: clientInfo,
          deliver: p.deliver,
          entry,
          hasConnectedClient: client?.connect !== undefined,
          mainKey: cfg.session?.mainKey,
          sessionKey,
        });
      // Inject timestamp so agents know the current date/time.
      // Only BodyForAgent gets the timestamp — Body stays raw for UI display.
      const stampedMessage = injectTimestamp(messageForAgent, timestampOptsFromConfig(cfg));

      const hostedChat = isA2aHostedChat(sessionKey) || isA2aSessionKeyShape(sessionKey);
      const sessionOwnerAuthorityStamp =
        !nonOwnerDevice && !hostedChat && storedOwnerMarkCounts(sessionKey, entry) ? true : undefined;
      const senderIsExternalUser =
        nonOwnerDevice || declaredInputProvenance?.kind === "external_user" ? true : undefined;
      // ...and chat.send MINTS it too. Reading the stamp was only half the fix:
      // the store write that creates one lives on the agent-RPC path
      // (`commands/agent.ts` -> `updateSessionStoreAfterAgentRun`), and
      // chat.send runs the auto-reply reply pipeline instead, so a tenant
      // owner's own dashboard chat never carried a stamp for a platform
      // re-entry to inherit and the 0.3.208 flip reproduced on the build that
      // shipped its fix (`.local/next-stage/mai-probe-int7.md`, FAIL 1).
      //
      // The same resolver decides, on the same terms: only its CONNECTION arm
      // may mint, and the only fact this ingress can put in that arm is the
      // scopes the gateway granted at connect. `operator.write` is not one of
      // them, so the write-scoped connection every internal re-entry and every
      // backend caller shares can neither claim owner authority here nor create
      // an owner session to come back to.
      // An Arc app's message is never the owner's: one answer for this resolver and the message context below
      // (`apps/permissions/`).
      const appSender = appSenderFields(client);
      const turnOwnerAuthority = resolveSessionOwnerAuthority({
        sessionKey,
        hostedChat,
        sessionOwnerAuthority: sessionOwnerAuthorityStamp,
        senderIsExternalUser,
        connection: {
          scopes: client?.connect?.scopes,
          ...appSender.ownerConnection,
          ...platformSender.ownerConnection,
        },
        // A peer on another instance is never the owner. This ingress cannot
        // carry one today -- a hosted chat is refused above -- but the rule
        // belongs to the resolver, not to whichever door happens to be shut.
        ...(declaredInputProvenance ? { senderProvenanceKind: declaredInputProvenance.kind } : {}),
      });
      const mintsSessionOwnerAuthority = !hostedChat && shouldStampSessionOwnerAuthority(turnOwnerAuthority);
      // The operator's own message lifts a halt on this session, whoever
      // stopped it (arc lane F review, re-check 2). Taken at this door because
      // only here is the sender known to be the operator: the connection arm
      // of the owner-authority rule, which a write-scoped internal caller
      // never reaches. A message steered into a running turn is covered too.
      if (turnOwnerAuthority.source === "connection" && typeof entry?.haltedAt === "number") {
        const operatorTurnDispatched = new Promise<void>((resolve) => {
          releaseHeldInputs = resolve;
        });
        void liftSessionHalt({
          sessionKey,
          from: { operator: true },
          deliverHeldAfter: operatorTurnDispatched,
        }).catch((error: unknown) => {
          context.logGateway.warn(`halt lift failed for ${sessionKey}: ${formatForLog(error)}`);
        });
      }
      // Stamped after the turn, which is where the agent RPC's own post-run
      // write puts it, and only for a turn that actually RAN: a command-only
      // send (`/model`, `/compact`) starts no agent run and the stamp records
      // that the session has run one under its owner's authority. The row is
      // read fresh because a brand-new chat's row is created by the run itself.
      const stampOwnerAuthorityForTurn = async () => {
        if (!mintsSessionOwnerAuthority) {
          return;
        }
        try {
          const { storePath: latestStorePath } = loadSessionEntry(sessionKey);
          if (!latestStorePath) {
            return;
          }
          await stampSessionOwnerAuthority({
            storePath: latestStorePath,
            sessionKey,
          });
        } catch (error) {
          context.logGateway.warn(`webchat owner-authority stamp failed: ${formatForLog(error)}`);
        }
      };
      const ctx: MsgContext = {
        Body: messageForAgent,
        BodyForAgent: stampedMessage,
        BodyForCommands: commandBody,
        RawBody: parsedMessage,
        CommandBody: commandBody,
        InputProvenance: inputProvenance,
        SessionKey: sessionKey,
        Provider: INTERNAL_MESSAGE_CHANNEL,
        Surface: INTERNAL_MESSAGE_CHANNEL,
        ...(webUploadAttachmentPaths.length > 0 ? { InboundAttachmentPaths: webUploadAttachmentPaths } : {}),
        OriginatingChannel: originatingChannel,
        OriginatingTo: originatingTo,
        ExplicitDeliverRoute: explicitDeliverRoute,
        AccountId: accountId,
        MessageThreadId: messageThreadId,
        ChatType: "direct",
        // A card press carries the operator's answer, never a command or an
        // inline directive: a `/model x` typed into a field is words.
        // Nor non-external_user turns or non-owner Arc apps (`appSender.messageContext` below).
        CommandAuthorized:
          !uiPress &&
          !nonOwnerDevice &&
          inputProvenanceAllowsCommands(inputProvenance) &&
          appSender.textMayCommand &&
          platformSender.textMayCommand,
        MessageSid: clientRunId,
        ClientMessageId: clientMessageId,
        // The press, as the user entry records it (`__playerOne.uiResponse`).
        ...(uiPress ? { UiResponse: uiPress.stamp } : {}),
        SenderId: clientInfo?.id,
        SenderName: clientInfo?.displayName,
        SenderUsername: clientInfo?.displayName,
        GatewayClientScopes: client?.connect?.scopes,
        ...(client?.connect?.device?.id?.trim() ? { GatewayClientDeviceId: client.connect.device.id.trim() } : {}),
        ...(appSender.turnProvenance ? { GatewayClientIsApp: true } : {}),
        ...(isDirectOwnerOperatorCaller(client) ? { GatewayClientIsDirectOwnerOperator: true } : {}),
        // Owner authority is a property of the SESSION, resolved through the one
        // resolver every ingress shares (`agents/session-owner-authority.ts`).
        // Before 0.3.209 chat.send never read the stamp at all, so an owner's
        // own dashboard chat lost `oc_cron` the moment a turn arrived on a
        // connection without the admin scope.
        SessionOwnerAuthority: sessionOwnerAuthorityStamp,
        SenderIsExternalUser: senderIsExternalUser,
        // The page's own context for the words, model-only (`ChatSendParamsSchema`, T-9d2b4e6a1f37): taken only from
        // the operator's own connection (the owner rule's connection arm), never from a card press, and dropped
        // from anyone else's send.
        ...(!uiPress && turnOwnerAuthority.source === "connection" && p.extraSystemPrompt?.trim()
          ? { RequestSystemPrompt: p.extraSystemPrompt.trim() }
          : {}),
        // Last, so it overrides: an Arc app's or software caller's message never inherits the stamp, is never a
        // command, and carries `SenderIsApp` / `SenderIsSoftware`, because the reply pipeline's command check
        // resolves owner authority again from these fields and the runner never steers it into a running turn.
        ...appSender.messageContext,
        ...platformSender.messageContext,
      };

      const agentId = resolveSessionAgentId({
        sessionKey,
        config: cfg,
      });
      if (inputProvenance.kind === "external_user") {
        try {
          await recordExternalUserActivity({
            sessionKey,
            agentId,
            activityAtMs: now,
          });
        } catch (error) {
          context.logGateway.warn(
            `external-user activity index failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (
          shouldRecordChatSendParticipation({
            inputProvenanceKind: inputProvenance.kind,
            turnOwnerAuthoritySource: turnOwnerAuthority.source,
          })
        ) {
          try {
            await recordOperatorParticipation({
              sessionKey,
              agentId,
              client,
              activityAtMs: now,
            });
            if (!ctx.SenderIsSoftware && isPrimaryOwnerClient(client)) {
              ctx.PrimaryOperatorTurn = true;
            }
          } catch (error) {
            context.logGateway.warn(
              `operator participation index failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      const { onModelSelected, ...replyPipeline } = createChannelReplyPipeline({
        cfg,
        agentId,
        channel: INTERNAL_MESSAGE_CHANNEL,
      });
      const deliveredReplies: Array<{
        payload: ReplyPayload;
        kind: "block" | "final";
      }> = [];
      // Persist the inbound message as a real user turn. The command path runs
      // without starting an agent run, so the embedded runner never writes it.
      // Called BEFORE dispatch for recognised commands so the turn lands ahead
      // of any entry the command writes mid-run (the /compact compaction entry
      // was landing above the command bubble); the post-dispatch
      // !agentRunStarted branch is the fallback for commands the registry does
      // not model. Dedup is by client run id (handled in appendUserTranscriptMessage).
      let commandTurnPersisted = false;
      const persistInboundUserTurn = async () => {
        if (commandTurnPersisted) {
          return;
        }
        const { storePath: latestStorePath, entry: latestEntry } = loadSessionEntry(sessionKey);
        const resolvedSessionId = latestEntry?.sessionId ?? entry?.sessionId;
        if (!resolvedSessionId) {
          return;
        }
        const persisted = appendUserTranscriptMessage({
          message: parsedMessage,
          savedImages: await persistedImagesPromise,
          sessionKey,
          sessionId: resolvedSessionId,
          storePath: latestStorePath,
          sessionFile: latestEntry?.sessionFile ?? entry?.sessionFile,
          agentId,
          playerOneSessionVersion: latestEntry?.playerOneSessionVersion ?? entry?.playerOneSessionVersion,
          idempotencyKey: clientRunId,
          clientMessageId,
          provenance: inputProvenance,
          timestamp: now,
          createIfMissing: true,
          appendedWithoutRun: true,
        });
        if (persisted.ok) {
          commandTurnPersisted = true;
          recordAcceptedClientMessageIds({
            sessionKey,
            candidateIds: [clientRunId, clientMessageId],
          });
        } else {
          context.logGateway.warn(`webchat command turn persist failed: ${persisted.error ?? "unknown error"}`);
        }
      };
      let transcriptMediaRewriteDone = false;
      const rewriteUserTranscriptMedia = async () => {
        if (transcriptMediaRewriteDone) {
          return;
        }
        const { storePath: latestStorePath, entry: latestEntry } = loadSessionEntry(sessionKey);
        const resolvedSessionId = latestEntry?.sessionId ?? entry?.sessionId;
        if (!resolvedSessionId) {
          return;
        }
        const transcriptPath = resolveTranscriptPath({
          sessionId: resolvedSessionId,
          storePath: latestStorePath,
          sessionFile: latestEntry?.sessionFile ?? entry?.sessionFile,
          agentId,
        });
        if (!transcriptPath) {
          return;
        }
        transcriptMediaRewriteDone = true;
        await rewriteChatSendUserTurnMediaPaths({
          transcriptPath,
          sessionKey,
          message: parsedMessage,
          savedImages: await persistedImagesPromise,
        });
      };
      const dispatcher = createReplyDispatcher({
        ...replyPipeline,
        onError: (err) => {
          context.logGateway.warn(`webchat dispatch failed: ${formatForLog(err)}`);
        },
        deliver: async (payload, info) => {
          if (info.kind !== "block" && info.kind !== "final") {
            return;
          }
          deliveredReplies.push({ payload, kind: info.kind });
        },
      });

      // Recognised commands (e.g. /compact, /model) are fully consumed by the
      // command layer with no agent run, so persist the inbound turn up front --
      // before dispatch writes any mid-run entry (the /compact compaction entry
      // would otherwise sort above the command bubble). resolveTextCommand only
      // matches real commands, so a normal message or an unrecognised /foo (which
      // falls through to an agent run that persists its own turn) is left alone.
      if (
        !uiPress &&
        !nonOwnerDevice &&
        inputProvenanceAllowsCommands(inputProvenance) &&
        appSender.textMayCommand &&
        platformSender.textMayCommand &&
        resolveTextCommand(rawMessage, cfg)
      ) {
        await persistInboundUserTurn();
      }

      let agentRunStarted = false;
      // A harness's turn written by its own writer (`dispatch-acp.ts`): its message, steps and reply are in the
      // transcript, so this writes neither, only a final the turn did not stream (a failure's text).
      let acpTurnWritten = false;
      let steerAccepted = false;
      // Tell clients how a mid-turn steer was routed. "steered" means pi
      // drained an accepted steer or requeued one lost at the final seam.
      // "queued" means the initial steer was rejected and the unchanged safe
      // fallback placed it on the follow-up lane. Only the subsequently
      // persisted transcript record proves durable delivery.
      // "paused" -> the run was aborted before delivery (user Stop), so revert
      // the row to queued and hold the queue; the user resumes when they want.
      const broadcastSteerState = (state: "steered" | "queued" | "paused" | "cancelled", reason?: string) => {
        const payload = {
          runId: clientRunId,
          sessionKey: rawSessionKey,
          seq: 0,
          state,
          ...(reason ? { reason } : {}),
        };
        context.broadcast("chat", payload);
        context.nodeSendToSession(rawSessionKey, "chat", payload);
      };
      const broadcastSteered = () => {
        traceChat("chat.steer.drained", {
          sessionKey,
          requestedSessionKey: rawSessionKey,
          clientId: clientRunId,
          runId: clientRunId,
        });
        broadcastSteerState("steered");
      };
      if (!chatRowHasStarted(entry)) {
        // The dispatch writes the new chat's row (`onSessionRowSaved`), or ends without one.
        chatStart.keep();
      }
      void dispatchInboundMessage({
        ctx,
        cfg,
        dispatcher,
        replyOptions: {
          runId: clientRunId,
          abortSignal: abortController.signal,
          images: parsedImages.length > 0 ? parsedImages : undefined,
          // An Arc app gets the hooks too: they keep this dispatch open until a queued follow-up finishes, so the
          // message is written once and Remove still reaches it. What stops an app's text joining a running turn,
          // which may be the owner's, is the runner's rule (`SenderIsApp`, agent-runner.ts), not their absence.
          midTurnSteer: {
            sessionKey,
            origin: {
              provider: originatingChannel,
              accountId,
              to: originatingTo,
              threadId: messageThreadId,
            },
            onAccepted: () => {
              steerAccepted = true;
              if (chatUiClient && client?.connId) {
                attachChatUiConnToSessionRuns(sessionKey, client.connId);
              }
              // The message joined the running turn and starts no run: its entry mark is not the next run's.
              dropGatewayEntry(sessionKey);
              traceChat("chat.steer.accepted", {
                sessionKey,
                requestedSessionKey: rawSessionKey,
                clientId: clientRunId,
                runId: clientRunId,
              });
            },
            onRejected: (reason) => {
              traceChat("chat.steer.rejected", {
                sessionKey,
                requestedSessionKey: rawSessionKey,
                clientId: clientRunId,
                runId: clientRunId,
                reason,
                fallback: "followup",
              });
              broadcastSteerState("queued", reason);
            },
            // It stopped the running turn rather than wait behind it: the client says so on its row.
            onInterrupted: () => {
              traceChat("chat.steer.interrupted", {
                sessionKey,
                requestedSessionKey: rawSessionKey,
                clientId: clientRunId,
                runId: clientRunId,
              });
              broadcastSteerState("queued", "interrupted");
            },
            // Pi owns the single transcript record at the drain seam. Its
            // custom_message carries model-only content plus a clean displayText
            // projection, so no second SessionManager writes into the live chain.
            onDrained: broadcastSteered,
            // Run ended before the seam. "ended" (natural end) and "timed_out"
            // (run timeout, e.g. during fallback/retry): the message was
            // requeued as a followup turn; its durable row acknowledges delivery
            // rather than pausing the user's send. "aborted" (explicit Stop):
            // the message was NOT requeued -- tell the client to revert the row
            // to queued and pause, so the user can resume it deliberately.
            onLost: (reason) => {
              if (reason === "aborted") {
                dropPress();
              }
              const state = reason === "aborted" ? "paused" : "steered";
              traceChat("chat.steer.lost", {
                sessionKey,
                requestedSessionKey: rawSessionKey,
                clientId: clientRunId,
                runId: clientRunId,
                reason,
                state,
              });
              broadcastSteerState(state);
            },
          },
          onSessionRowSaved: async () => {
            // First, so a queued message never waits for the line.
            chatStart.release();
            if (harnessChat.kind !== "none") {
              return undefined;
            }
            const { storePath, entry: savedRow } = loadSessionEntry(sessionKey);
            const startRow = startRowOf(harnessChat.auto, savedRow);
            await keepStartAuto({ storePath, sessionKey, answer: harnessChat.auto });
            await noticePassedOverHarness({ sessionKey, note: harnessChat.passedOverHarnessNote });
            return startRow;
          },
          onAgentRunStart: (runId) => {
            agentRunStarted = true;
            const connId = typeof client?.connId === "string" ? client.connId : undefined;
            if (chatUiClient && connId) {
              registerAgentRunContext(runId, { sessionKey, initiatorConnId: connId });
            }
            const wantsToolEvents = hasGatewayClientCap(client?.connect?.caps, GATEWAY_CLIENT_CAPS.TOOL_EVENTS);
            if (connId && wantsToolEvents) {
              context.registerToolEventRecipient(runId, connId);
              // Register for any other active runs *in the same session* so
              // late-joining clients (e.g. page refresh mid-response) receive
              // in-progress tool events without leaking cross-session data.
              for (const [activeRunId, active] of context.chatAbortControllers) {
                if (activeRunId !== runId && active.sessionKey === p.sessionKey) {
                  context.registerToolEventRecipient(activeRunId, connId);
                }
              }
            }
          },
          onModelSelected,
          onAcpTurnWritten: () => {
            acpTurnWritten = true;
          },
        },
      })
        .then(async () => {
          await rewriteUserTranscriptMedia();
          if (agentRunStarted) {
            await stampOwnerAuthorityForTurn();
          }
          if (!agentRunStarted) {
            // No agent run means the message was intercepted as a command
            // (/compact, /model, ...). The embedded runner never persists the
            // inbound turn, so persist it -- otherwise the command shows
            // optimistically then vanishes on the next history fetch. For
            // registry-recognised commands this already ran pre-dispatch (so the
            // turn sorts ahead of any mid-run entry); this covers the rest.
            // No-op if already persisted; dedup is by client run id.
            // Steered sends are the exception: pi persists the drained copy at
            // the seam it actually entered the run, so persisting here would
            // duplicate the message (and at the wrong transcript position).
            if (!steerAccepted && !acpTurnWritten) {
              await persistInboundUserTurn();
            }
            const btwReplies = deliveredReplies.map((entry) => entry.payload).filter(isBtwReplyPayload);
            const btwText = btwReplies
              .map((payload) => payload.text.trim())
              .filter(Boolean)
              .join("\n\n")
              .trim();
            if (btwReplies.length > 0 && btwText) {
              broadcastSideResult({
                context,
                payload: {
                  kind: "btw",
                  runId: clientRunId,
                  sessionKey: rawSessionKey,
                  question: btwReplies[0].btw.question.trim(),
                  text: btwText,
                  isError: btwReplies.some((payload) => payload.isError),
                  ts: Date.now(),
                },
              });
              broadcastChatFinal({
                context,
                runId: clientRunId,
                sessionKey: rawSessionKey,
              });
            } else {
              // An ACP harness's turn answers in blocks (`dispatch-acp.ts`), which nothing else writes into the
              // transcript on this path, so its reply is those blocks and any final (an error) after them. A
              // command's reply is its final alone; an agent run writes its own.
              const acpMeta = loadSessionEntry(sessionKey).entry?.acp ?? entry?.acp;
              // A turn its writer wrote has its streamed reply there already: only a final it did not stream is left.
              const combinedReply = chatSendReplyText(deliveredReplies, {
                acpTurn: Boolean(acpMeta) && !acpTurnWritten,
              });
              let message: Record<string, unknown> | undefined;
              if (combinedReply) {
                const { storePath: latestStorePath, entry: latestEntry } = loadSessionEntry(sessionKey);
                const sessionId = latestEntry?.sessionId ?? entry?.sessionId ?? clientRunId;
                // A harness turn's reply names the model it ran on, as the agent RPC's writer does (`harnessTurnModel`);
                // a command's reply in a harness chat is Arc's own and names none.
                const turnModel = chatSendReplyIsHarnessTurn(deliveredReplies, {
                  acpTurn: Boolean(acpMeta) && !acpTurnWritten,
                })
                  ? await harnessTurnModel({
                      cfg,
                      sessionKey,
                      meta: latestEntry?.acp ?? acpMeta,
                    }).catch(() => undefined)
                  : undefined;
                const harnessRefusal = chatReplyIsHarnessRefusal(deliveredReplies);
                const appended = appendAssistantTranscriptMessage({
                  ...(turnModel ? { model: turnModel } : {}),
                  ...(harnessRefusal ? { harnessRefusal } : {}),
                  message: combinedReply,
                  sessionId,
                  storePath: latestStorePath,
                  sessionFile: latestEntry?.sessionFile,
                  agentId,
                  playerOneSessionVersion: latestEntry?.playerOneSessionVersion,
                  createIfMissing: true,
                });
                if (appended.ok) {
                  message = appended.message;
                } else {
                  context.logGateway.warn(`webchat transcript append failed: ${appended.error ?? "unknown error"}`);
                  const now = Date.now();
                  message = {
                    role: "assistant",
                    content: [{ type: "text", text: combinedReply }],
                    ...(harnessRefusal ? { [HARNESS_REFUSAL_FIELD]: true } : {}),
                    timestamp: now,
                    // Keep this compatible with Pi stopReason enums even though this message isn't
                    // persisted to the transcript due to the append failure.
                    stopReason: "stop",
                    usage: { input: 0, output: 0, totalTokens: 0 },
                  };
                }
              }
              broadcastChatFinal({
                context,
                runId: clientRunId,
                sessionKey: rawSessionKey,
                message,
              });
            }
          }
          // A resolved dispatch is not a successful turn. A run that dies
          // before it reaches a provider -- no credential, no route -- does not
          // reject here: the runner turns its terminal failure into a final
          // assistant card ("⚠️ Agent failed before reply: ...") and returns
          // normally, so the only record of the failure is the lifecycle
          // `error` event it emitted on the way out. Writing "ok" regardless
          // made `agent.wait` answer ok for turns that never ran, and it is the
          // reason a whole battery lane measured six refusals as six turns
          // (2026-09-06). The lifecycle stream is the authority `agent.wait`
          // already trusts on its other branch; read it here so the two cannot
          // disagree.
          const terminal = readAgentRunTerminalOutcome(clientRunId);
          recordAcceptedClientMessageIds({
            sessionKey,
            candidateIds: [clientRunId, clientMessageId],
          });
          if (terminal?.status === "error") {
            const failureMessage = terminal.error ?? "Agent run failed before reply.";
            const ownerFailure = terminal.ownerFailure === true || hasModelWalkErrorText(failureMessage);
            setGatewayDedupeEntry({
              dedupe: context.dedupe,
              key: `chat:${clientRunId}`,
              entry: {
                ts: Date.now(),
                ok: false,
                payload: {
                  runId: clientRunId,
                  status: "error" as const,
                  summary: failureMessage,
                },
                error: errorShape(ErrorCodes.UNAVAILABLE, failureMessage),
                ...(ownerFailure ? { ownerFailure: true } : {}),
              },
            });
            return;
          }
          setGatewayDedupeEntry({
            dedupe: context.dedupe,
            key: `chat:${clientRunId}`,
            entry: {
              ts: Date.now(),
              ok: true,
              payload: { runId: clientRunId, status: "ok" as const },
            },
          });
        })
        .catch(async (err) => {
          // A turn that never started because the session lane withdrew or
          // cleared it (#481). Defensive only: withdrawal is DISARMED (see the
          // seam comment in pi-embedded-runner/run.ts), so nothing reaches this
          // today -- it exists so that arming it later cannot surface a raw
          // lane error as a failed turn. Both settle as "paused", which is the
          // established Stop contract: the message is HELD and resumable under
          // the same client id, never terminally dropped. Do not "improve" this
          // to a terminal cancel without a UI that asked for one; there is no
          // UI consumer here by operator decision (2026-08-20).
          if (err instanceof CommandLaneWithdrawnError || err instanceof CommandLaneClearedError) {
            // The turn is held, not written: the press on it goes back to open.
            dropPress();
            broadcastSteerState("paused");
            return;
          }
          if (isQueuedFollowupCancelledError(err)) {
            // A removed item is terminal and should stay deduplicated. A paused
            // item is intentionally resumable with the same stable client ID,
            // so leave no completed entry that would swallow its retry.
            if (err.disposition === "cancelled") {
              recordAcceptedClientMessageIds({
                sessionKey,
                candidateIds: [clientRunId, clientMessageId],
                outcome: "dropped",
              });
              setGatewayDedupeEntry({
                dedupe: context.dedupe,
                key: `chat:${clientRunId}`,
                entry: {
                  ts: Date.now(),
                  ok: true,
                  payload: {
                    runId: clientRunId,
                    status: err.disposition,
                  },
                },
              });
            }
            // Removed or paused, the row was never written: the press goes back to open.
            dropPress();
            broadcastSteerState(err.disposition);
            return;
          }
          const failureMessage = err instanceof Error ? err.message : String(err);
          const ownerFailure = isModelFallbackFailureError(err);
          const error = errorShape(ErrorCodes.UNAVAILABLE, failureMessage);
          setGatewayDedupeEntry({
            dedupe: context.dedupe,
            key: `chat:${clientRunId}`,
            entry: {
              ts: Date.now(),
              ok: false,
              payload: {
                runId: clientRunId,
                status: "error" as const,
                summary: failureMessage,
              },
              error,
              ...(ownerFailure ? { ownerFailure: true } : {}),
            },
          });
          // The run may fail before, after, or without the normal runner
          // writing its user row. Correlate against ordinary and mid-turn rows,
          // then persist one typed system error before the terminal live frame.
          const failurePersisted = await persistServerOwnedFailure(err);
          if (failurePersisted) {
            recordAcceptedClientMessageIds({
              sessionKey,
              candidateIds: [clientRunId, clientMessageId],
            });
          }
          // AFTER the persistence: a press whose row that write carried is
          // answered by it (the watcher saw the certificate), and the release
          // finds nothing pending. Only a press whose row never landed reopens.
          dropPress();
          broadcastChatError({
            context,
            runId: clientRunId,
            sessionKey: rawSessionKey,
            errorMessage: failureMessage,
            ownerFailure,
          });
        })
        .finally(() => {
          context.chatAbortControllers.delete(clientRunId);
          releaseHeldInputs();
          chatStart.release();
        });
    } catch (err) {
      releaseHeldInputs();
      chatStart.release();
      const failureMessage = err instanceof Error ? err.message : String(err);
      const ownerFailure = isModelFallbackFailureError(err);
      const error = errorShape(ErrorCodes.UNAVAILABLE, failureMessage);
      const payload = {
        runId: clientRunId,
        status: "error" as const,
        summary: failureMessage,
      };
      const failed = { ts: Date.now(), ok: false, payload, error, ...(ownerFailure ? { ownerFailure: true } : {}) };
      setGatewayDedupeEntry({ dedupe: context.dedupe, key: `chat:${clientRunId}`, entry: failed });
      // Safety net for a genuinely synchronous exception during dispatch
      // setup, before the dispatch promise exists. Persist the attempted turn
      // and typed system error before signalling terminal failure.
      context.chatAbortControllers.delete(clientRunId);
      const syncFailurePersisted = await persistServerOwnedFailure(err);
      if (syncFailurePersisted) {
        recordAcceptedClientMessageIds({
          sessionKey,
          candidateIds: [clientRunId, clientMessageId],
        });
      }
      dropPress();
      broadcastChatError({
        context,
        runId: clientRunId,
        sessionKey: rawSessionKey,
        errorMessage: failureMessage,
        ownerFailure,
      });
      const visible = redactDedupeEntryForClient(failed, client);
      respond(false, visible.payload, visible.error, {
        runId: clientRunId,
        error: formatForLog(err),
      });
    }
  }),
  "chat.inject": async ({ params, respond, context }) => {
    if (!validateChatInjectParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.inject params: ${formatValidationErrors(validateChatInjectParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      sessionKey: string;
      message: string;
      label?: string;
    };

    if (
      rejectReservedEngramSessionMutation({
        sessionKey: p.sessionKey,
        config: loadConfig(),
        respond,
      })
    ) {
      return;
    }

    // Load session to find transcript file
    const rawSessionKey = p.sessionKey;
    const { cfg, storePath, entry } = loadSessionEntry(rawSessionKey);
    const sessionId = entry?.sessionId;
    if (!sessionId || !storePath) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "session not found"));
      return;
    }
    if (
      !isAuthorizedSessionAgent({
        cfg: loadConfig(),
        sessionKey: rawSessionKey,
        entry,
      })
    ) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "chat.inject unavailable session agent"));
      return;
    }

    const appended = appendAssistantTranscriptMessage({
      message: p.message,
      label: p.label,
      sessionId,
      storePath,
      sessionFile: entry?.sessionFile,
      agentId: resolveSessionAgentId({
        sessionKey: rawSessionKey,
        config: cfg,
      }),
      playerOneSessionVersion: entry?.playerOneSessionVersion,
      createIfMissing: true,
    });
    if (!appended.ok || !appended.messageId || !appended.message) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, `failed to write transcript: ${appended.error ?? "unknown error"}`),
      );
      return;
    }

    // Broadcast to webchat for immediate UI update
    const chatPayload = {
      runId: `inject-${appended.messageId}`,
      sessionKey: rawSessionKey,
      seq: 0,
      state: "final" as const,
      message: stripInlineDirectiveTagsFromMessageForDisplay(
        stripEnvelopeFromMessage(appended.message) as Record<string, unknown>,
      ),
    };
    context.broadcast("chat", chatPayload);
    context.nodeSendToSession(rawSessionKey, "chat", chatPayload);

    respond(true, { ok: true, messageId: appended.messageId });
  },
};
