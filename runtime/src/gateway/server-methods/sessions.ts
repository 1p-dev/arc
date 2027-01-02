import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { releaseA2aConversationContacts } from "../../a2a/conversation/contact-cleanup.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { harnessNextTurn } from "../../agents/harness-chat-model/next-turn.js";
import { isAuthorizedAcpSession } from "../../agents/harness-permissions/index.js";
import { resolveSessionLane } from "../../agents/pi-embedded-runner/lanes.js";
import { offerRunModelSwitch } from "../../agents/pi-embedded-runner/run/model-switch-seam.js";
import {
  abortEmbeddedPiRun,
  isEmbeddedPiRunActive,
  waitForEmbeddedPiRunEnd,
} from "../../agents/pi-embedded-runner/runs.js";
import { deleteSessionRoutingRows } from "../../agents/routing/store.js";
import { deleteJailedChatUploads } from "../../agents/sandbox/chat-upload-cleanup.js";
import { isAuthorizedSessionAgent } from "../../agents/session-agent-authority.js";
import { dropParkedGiveUpRowsForSession } from "../../agents/session-input/store.js";
import { getSubagentRunByChildSessionKey, purgeSubagentRunsForSession } from "../../agents/subagent-registry.js";
import { listTestHarnessRequests, readTestHarnessRequest } from "../../agents/test-harness/captures.js";
import { appIsTheOperator } from "../../apps/permissions/index.js";
import { clearSessionQueues } from "../../auto-reply/reply/queue/cleanup.js";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { NO_SIGN_IN_REVEAL_MESSAGE, verifySignedInAdminBrowser } from "../../backup/reauth.js";
import { isSamePath } from "../../canon/paths.js";
import { releaseHeldOperatorRequestsForSession } from "../../channels/operator/registry.js";
import { getChat, updateChat } from "../../chat-catalog/store.js";
import { createChatUsageResetPatch } from "../../chat-catalog/types.js";
import { loadConfig } from "../../config/config.js";
import {
  getManySessionEntries,
  createConservativeSessionTokenUsage,
  resolveMainSessionKey,
  resolveSessionProjectedInputTokens,
  resetSessionConversationAccounting,
  type SessionEntry,
  SessionStore,
  updateSessionStoreKeys,
} from "../../config/sessions.js";
import { ACCOUNT_PIN_SOURCE_NOT_STATED } from "../../config/sessions/account-pin-source.js";
import { shownChatFastMode } from "../../config/sessions/chat-fast-mode.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { getResourceMonitorSnapshot, isResourceSnapshotStale } from "../../infra/resource-monitor.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { getQueueSize, isLaneHeld } from "../../process/command-queue.js";
import { getTurnBudgetSnapshot, setTurnBackgroundHold } from "../../process/turn-budget.js";
import { getProject, getSessionProjectIds, listProjects } from "../../projects/store.js";
import {
  isAcpSessionKey,
  isValidAgentId,
  normalizeAgentId,
  parseAgentSessionKey,
  resolveAgentIdFromSessionKey,
} from "../../routing/session-key.js";
import { cancelSessionRunNotices } from "../../run-notice/cancel.js";
import { endSeatKeysOfSession } from "../../seat-keys/end.js";
import { buildDashboardSessionKey } from "../../sessions/dashboard-session-key.js";
import {
  listModelCopyCaptures,
  modelCopyCaptureEnabled,
  readModelCopyCapture,
} from "../../sessions/model-copy-capture.js";
import { formatModelFitRefusal } from "../../sessions/model-fit-check.js";
import {
  hasModelWalkErrorText,
  redactScheduledTaskFailureTextForNonOwner,
} from "../../sessions/owner-failure-redaction.js";
import { mcpHarnessPeerId } from "../../sessions/remote-author.js";
import { isWellFormedSessionKey } from "../../sessions/session-key-utils.js";
import { projectSessionLineage } from "../../sessions/session-lineage-stamp.js";
import { isTopLevelMarker, leadKeyOf, leadLinkOf } from "../../sessions/session-lineage.js";
import { assignInitialSessionProject } from "../../sessions/session-project-change.js";
import { createSessionTarget, NATIVE_TARGET_NOT_STATED, readSessionTarget } from "../../sessions/session-target.js";
import { announceSessionSettingsChange } from "../../sessions/settings-change.js";
import { readTranscriptPlayerOneSessionVersion } from "../../sessions/transcript-session-version.js";
import { SCHEDULED_JOB_MAKERS_NOT_STATED } from "../../sessions/turn-scheduled-jobs.js";
import { endSharesForDeletedChat } from "../../sharing/lifecycle.js";
import { removeNeverRunChat } from "../../trash/never-run-chat.js";
import { countTrashItems, getTrashItem, listTrashItems } from "../../trash/store.js";
import { CHAT_TRASH_TYPE, type TrashItem } from "../../trash/types.js";
import { markUiCardsSessionStale } from "../../ui-cards/index.js";
import { listActiveSessionRuns } from "../active-session-runs.js";
import { resolveCallerIdentity } from "../api-key-caller.js";
import { dropIndexBestEffort, prioritizeSessionLocator } from "../chat-history-index.js";
import {
  preparePermanentChatDelete,
  purgePermanentChatDeleteTranscripts,
  verifyChatTrashChildProofsAbsent,
  type PermanentChatDeletePlan,
  type PermanentChatDeletePlanResult,
} from "../chat-trash-permanent-delete.js";
import { captureChatTrashProof, verifyCapturedChatTrashGenerationsAbsent } from "../chat-trash-proof.js";
import { damagedChatOf, damagedChatRefusal, damagedChatResetAuthRefusal } from "../damaged-chat-refusal.js";
import { forgetSessionStickyAccounts } from "../harness-pool/session-pin.js";
import { FALLBACK_AGENT_ID } from "../http-utils.js";
import { rearmIdleCompactionCheck } from "../idle-compaction-running.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { filterMessagesForClient, isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import { writePickEndNotice } from "../pick-end-notice.js";
import {
  checkPlatformCallerSessionAccess,
  isPlatformCallerClient,
  platformCallerManageWsError,
} from "../platform-caller.js";
import { isControlUiClientId } from "../protocol/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateQueuePauseParams,
  validateSessionsActiveParams,
  validateSessionsAbortParams,
  validateSessionsCreateParams,
  validateSessionsDeleteParams,
  validateSessionsListParams,
  validateSessionsMessagesSubscribeParams,
  validateSessionsCacheStatusParams,
  validateSessionsHarnessRequestsListParams,
  validateSessionsHarnessRequestsReadParams,
  validateSessionsModelCopyListParams,
  validateSessionsModelCopyReadParams,
  validateSessionGroupGetParams,
  validateSessionsMessagesUnsubscribeParams,
  validateSessionsPatchParams,
  validateSessionsPreviewParams,
  validateSessionsReloadParams,
  validateSessionsRepointParams,
  validateSessionsResetParams,
  validateSessionsResolveParams,
  validateSessionsSendParams,
} from "../protocol/index.js";
import { addChildBacklink, removeChildBacklink } from "../session-child-backlinks.js";
import { releaseSessionCooldownWaitIfModelRoutable } from "../session-cooldown-release.js";
import { sessionExistsRefusal } from "../session-create-only.js";
import { ensureAndBindSessionGeneration, resolveSessionGenerationIdentity } from "../session-generation-identity.js";
import {
  archiveSessionTranscriptsForSession,
  cleanupSessionBeforeMutation,
  emitSessionUnboundLifecycleEvent,
  performGatewaySessionReset,
} from "../session-reset-service.js";
import { reactivateCompletedSubagentSession } from "../session-subagent-reactivation.js";
import { withholdsSessionTarget } from "../session-target-access.js";
import { clearSessionTranscriptKeyCache, getSessionTranscriptKeyCacheStatus } from "../session-transcript-key.js";
import {
  findStoreKeysIgnoreCase,
  listSessionsPageCooperatively,
  loadGatewaySessionRow,
  loadSessionGroup,
  loadSessionGroupCooperatively,
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  readSessionPreviewItemsFromTranscript,
  restoreDeletedSessionTranscript,
  resolveGatewaySessionStoreTarget,
  resolveSessionModelRef,
  resolveSessionThinkingState,
  resolveSessionTranscriptCandidates,
  type SessionsPatchResult,
  type SessionsPreviewEntry,
  type SessionsPreviewResult,
  readSessionMessagesAsync,
  type SessionGroupTraversalProgress,
} from "../session-utils.js";
import { decodeSessionsListCursor } from "../sessions-list-paging.js";
import { applySessionsPatchToStore } from "../sessions-patch.js";
import { resolveSessionKeyFromResolveParams } from "../sessions-resolve.js";
import { appendModelFitRefusalSystemEntry } from "../system-entry.js";
import { isInternalGatewayRuntimeCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import { chatHandlers } from "./chat.js";
import {
  duplicateMessageIdErrorShape,
  findDuplicateClientMessageId,
  resolveIdempotencyTranscriptPath,
} from "./client-message-idempotency.js";
import { isNonOwnerDeviceConnection } from "./non-owner-device.js";
import { rejectReservedEngramSessionMutation } from "./reserved-engram-session.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  RespondFn,
} from "./types.js";
import { assertValidParams } from "./validation.js";

const sessionGroupLog = createSubsystemLogger("session-group");
const sessionDeleteLog = createSubsystemLogger("sessions/delete");

/**
 * The one session-key gate for `sessions.*`.
 *
 * `fieldName` is the parameter the caller actually sent, so a refusal names it
 * rather than always saying "key".
 *
 * A key built from empty segments is refused here. The 0.3.197 shakedown
 * (N7) patched `agent:general:dashboard:` -- the uuid missing -- and got
 * `ok:true` with an entry CREATED for it; the same string took
 * `session_index.pin`'s pinned count from 23 to 24. A key with no id must not
 * address a row, and must not make one.
 */
/**
 * Strip the runtime-internal raw `sessionTarget` (which carries paired node ids and sign-in
 * profile ids) before returning a raw `SessionEntry` from gateway RPC answers (`sessions.create`,
 * `sessions.patch`, `sessions.repoint`, `sessions.reset`). Operator screens read the display-safe
 * `sessionTarget` view on `GatewaySessionRow` instead. The fast mode switch is given as it is shown, so an "on" that
 * doesn't count reads as off.
 */
function omitRawSessionTarget(entry: SessionEntry): SessionEntry {
  const { sessionTarget: _omitted, harnessChosenBy: _chosenBy, modelRule: _modelRule, ...rest } = entry;
  const fastMode = shownChatFastMode(entry);
  return fastMode === undefined ? rest : { ...rest, fastMode };
}

/**
 * Only the operator's own connection (never an API key, loopback tool, non-owner app, platform caller or local
 * capability) may leave `initiatedBy` unset so a model pin counts as a person's pick. Every other caller is treated
 * as an agent.
 */
function effectivePatchInitiatedBy(
  client: GatewayClient | null | undefined,
  requested: "agent" | undefined,
): "agent" | undefined {
  if (isOwnerOperatorCaller(client) && !client?.internal?.apiKeyCaller) {
    return requested;
  }
  return "agent";
}

function requireSessionKey(key: unknown, respond: RespondFn, fieldName = "key"): string | null {
  const raw =
    typeof key === "string" ? key : typeof key === "number" ? String(key) : typeof key === "bigint" ? String(key) : "";
  const normalized = raw.trim();
  if (!normalized) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${fieldName} required`));
    return null;
  }
  if (!isWellFormedSessionKey(normalized)) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        `${fieldName} ${JSON.stringify(normalized)} is not a session key: every segment must be non-empty ` +
          `(for example agent:<agentId>:<kind>:<id>).`,
      ),
    );
    return null;
  }
  return normalized;
}

/**
 * The agent and transcript id behind a session key, for the model-copy RPCs.
 * Both of them address the capture directory the same way the writer does, so
 * a reading lane names the session and never a path.
 */
function resolveModelCopySession(
  key: string,
  respond: RespondFn,
):
  | {
      agentId: string;
      sessionId: string;
      canonicalKey: string;
      capturing: boolean;
    }
  | undefined {
  const normalized = requireSessionKey(key, respond);
  if (!normalized) {
    return undefined;
  }
  const { entry, canonicalKey } = loadSessionEntry(normalized);
  if (!entry?.sessionId) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `session not found: ${normalized}`));
    return undefined;
  }
  return {
    agentId: resolveAgentIdFromSessionKey(canonicalKey) ?? FALLBACK_AGENT_ID,
    sessionId: entry.sessionId,
    canonicalKey,
    capturing: modelCopyCaptureEnabled(entry),
  };
}

function resolveGatewaySessionTargetFromKey(key: string) {
  const cfg = loadConfig();
  const target = resolveGatewaySessionStoreTarget({ cfg, key });
  return { cfg, target, storePath: target.storePath };
}

export function rejectUnregisteredAgentSession(params: {
  cfg: ReturnType<typeof loadConfig>;
  sessionKey: string;
  action: "create" | "patch" | "repoint" | "reset" | "send" | "steer";
  respond: RespondFn;
  entry?: SessionEntry;
  allowAcpSessionCreate?: boolean;
  rawSessionKey?: string;
}): boolean {
  const rawKey = params.rawSessionKey ?? params.sessionKey;
  const parsedRaw = parseAgentSessionKey(rawKey);
  if (
    (rawKey.trim().toLowerCase().startsWith("agent:") && !parsedRaw) ||
    (parsedRaw && !isValidAgentId(parsedRaw.agentId))
  ) {
    params.respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, `sessions.${params.action} invalid session agent id`),
    );
    return true;
  }
  if (isAcpSessionKey(params.sessionKey)) {
    const acpAgentId = parsedRaw?.agentId;
    if (!acpAgentId || acpAgentId === FALLBACK_AGENT_ID || isEngramAgentId(acpAgentId)) {
      params.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `sessions.${params.action} unavailable ACP session`),
      );
      return true;
    }
    if (isAuthorizedAcpSession(params.sessionKey, params.entry)) {
      return false;
    }
    if (params.action === "patch" && params.allowAcpSessionCreate === true && !params.entry?.sessionId) {
      return false;
    }
    params.respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, `sessions.${params.action} unavailable ACP session`),
    );
    return true;
  }
  const agentId = resolveAgentIdFromSessionKey(params.sessionKey);
  if (
    isAuthorizedSessionAgent({
      cfg: params.cfg,
      sessionKey: rawKey,
      entry: params.entry,
    })
  ) {
    return false;
  }
  params.respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `sessions.${params.action} unknown agent id "${agentId}"`),
  );
  return true;
}

function resolveOptionalInitialSessionMessage(params: { task?: unknown; message?: unknown }): string | undefined {
  if (typeof params.task === "string" && params.task.trim()) {
    return params.task;
  }
  if (typeof params.message === "string" && params.message.trim()) {
    return params.message;
  }
  return undefined;
}

function shouldAttachPendingMessageSeq(params: { payload: unknown; cached?: boolean }): boolean {
  if (params.cached) {
    return false;
  }
  const status =
    params.payload && typeof params.payload === "object" ? (params.payload as { status?: unknown }).status : undefined;
  return status === "started";
}

function emitSessionsChanged(
  context: Pick<GatewayRequestContext, "broadcastToConnIds" | "getSessionEventSubscriberConnIds">,
  payload: {
    sessionKey?: string;
    reason: string;
    compacted?: boolean;
    effectiveThinkingLevel?: string;
    thinkingLevelIsOverride?: boolean;
  },
) {
  const connIds = context.getSessionEventSubscriberConnIds();
  if (connIds.size === 0) {
    return;
  }
  const sessionRow = payload.sessionKey ? loadGatewaySessionRow(payload.sessionKey) : null;
  context.broadcastToConnIds(
    "sessions.changed",
    {
      ...payload,
      ts: Date.now(),
      ...(sessionRow
        ? {
            updatedAt: sessionRow.updatedAt ?? undefined,
            sessionId: sessionRow.sessionId,
            kind: sessionRow.kind,
            channel: sessionRow.channel,
            label: sessionRow.label,
            displayName: sessionRow.displayName,
            deliveryContext: sessionRow.deliveryContext,
            parentSessionKey: sessionRow.parentSessionKey,
            childSessions: sessionRow.childSessions,
            thinkingLevel: sessionRow.thinkingLevel,
            fastMode: sessionRow.fastMode,
            systemSent: sessionRow.systemSent,
            abortedLastRun: sessionRow.abortedLastRun,
            lastChannel: sessionRow.lastChannel,
            lastTo: sessionRow.lastTo,
            lastAccountId: sessionRow.lastAccountId,
            totalTokens: sessionRow.totalTokens,
            totalTokensFresh: sessionRow.totalTokensFresh,
            contextTokens: sessionRow.contextTokens,
            estimatedCostUsd: sessionRow.estimatedCostUsd,
            modelProvider: sessionRow.modelProvider,
            model: sessionRow.model,
            status: sessionRow.status,
            startedAt: sessionRow.startedAt,
            endedAt: sessionRow.endedAt,
            runtimeMs: sessionRow.runtimeMs,
          }
        : {}),
    },
    connIds,
    { dropIfSlow: true },
  );
}

export function rejectWebchatSessionMutation(params: {
  action: "patch" | "delete";
  client: GatewayClient | null;
  isWebchatConnect: (params: GatewayClient["connect"] | null | undefined) => boolean;
  respond: RespondFn;
}): boolean {
  if (!params.client?.connect || !params.isWebchatConnect(params.client.connect)) {
    return false;
  }
  if (isControlUiClientId(params.client.connect.client.id)) {
    return false;
  }
  params.respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `webchat clients cannot ${params.action} sessions; use chat.send for session-scoped updates`,
    ),
  );
  return true;
}

function resolveAbortSessionKey(params: {
  context: Pick<GatewayRequestContext, "chatAbortControllers">;
  requestedKey: string;
  canonicalKey: string;
  runId?: string;
}): string {
  const activeRunKey =
    typeof params.runId === "string" ? params.context.chatAbortControllers.get(params.runId)?.sessionKey : undefined;
  if (activeRunKey) {
    return activeRunKey;
  }
  for (const active of params.context.chatAbortControllers.values()) {
    if (active.sessionKey === params.canonicalKey) {
      return params.canonicalKey;
    }
    if (active.sessionKey === params.requestedKey) {
      return params.requestedKey;
    }
  }
  return params.requestedKey;
}

function hasTrackedActiveSessionRun(params: {
  context: Pick<GatewayRequestContext, "chatAbortControllers">;
  requestedKey: string;
  canonicalKey: string;
}): boolean {
  for (const active of params.context.chatAbortControllers.values()) {
    if (active.sessionKey === params.canonicalKey || active.sessionKey === params.requestedKey) {
      return true;
    }
  }
  return false;
}

async function interruptSessionRunIfActive(params: {
  req: GatewayRequestHandlerOptions["req"];
  context: GatewayRequestContext;
  client: GatewayClient | null;
  isWebchatConnect: GatewayRequestHandlerOptions["isWebchatConnect"];
  requestedKey: string;
  canonicalKey: string;
  sessionId?: string;
}): Promise<{ interrupted: boolean; error?: ReturnType<typeof errorShape> }> {
  const hasTrackedRun = hasTrackedActiveSessionRun({
    context: params.context,
    requestedKey: params.requestedKey,
    canonicalKey: params.canonicalKey,
  });
  const hasEmbeddedRun =
    typeof params.sessionId === "string" && params.sessionId
      ? isEmbeddedPiRunActive(params.sessionId, { orWaiting: true })
      : false;

  if (!hasTrackedRun && !hasEmbeddedRun) {
    return { interrupted: false };
  }

  if (hasTrackedRun) {
    let abortOk = true;
    let abortError: ReturnType<typeof errorShape> | undefined;
    const abortSessionKey = resolveAbortSessionKey({
      context: params.context,
      requestedKey: params.requestedKey,
      canonicalKey: params.canonicalKey,
    });

    await chatHandlers["chat.abort"]({
      req: params.req,
      params: {
        sessionKey: abortSessionKey,
      },
      respond: (ok, _payload, error) => {
        abortOk = ok;
        abortError = error;
      },
      context: params.context,
      client: params.client,
      isWebchatConnect: params.isWebchatConnect,
    });

    if (!abortOk) {
      return {
        interrupted: true,
        error: abortError ?? errorShape(ErrorCodes.UNAVAILABLE, "failed to interrupt active session"),
      };
    }
  }

  if (hasEmbeddedRun && params.sessionId) {
    abortEmbeddedPiRun(params.sessionId);
  }

  clearSessionQueues([params.requestedKey, params.canonicalKey, params.sessionId]);

  if (hasEmbeddedRun && params.sessionId) {
    const ended = await waitForEmbeddedPiRunEnd(params.sessionId, 15_000);
    if (!ended) {
      return {
        interrupted: true,
        error: errorShape(
          ErrorCodes.UNAVAILABLE,
          `Session ${params.requestedKey} is still active; try again in a moment.`,
        ),
      };
    }
  }

  return { interrupted: true };
}

async function handleSessionSend(params: {
  method: "sessions.send" | "sessions.steer";
  req: GatewayRequestHandlerOptions["req"];
  params: Record<string, unknown>;
  respond: RespondFn;
  context: GatewayRequestContext;
  client: GatewayClient | null;
  isWebchatConnect: GatewayRequestHandlerOptions["isWebchatConnect"];
  interruptIfActive: boolean;
}) {
  if (!assertValidParams(params.params, validateSessionsSendParams, params.method, params.respond)) {
    return;
  }
  const p = params.params;
  const key = requireSessionKey((p as { key?: unknown }).key, params.respond);
  if (!key) {
    return;
  }
  const { cfg, storePath, entry, canonicalKey } = loadSessionEntry(key);
  if (isPlatformCallerClient(params.client)) {
    const sessionAccess = checkPlatformCallerSessionAccess({
      cfg,
      actor: params.client?.internal?.platformCaller?.actor,
      sessionKey: key,
      canonicalKey,
      entry,
    });
    if (!sessionAccess.ok) {
      params.respond(false, undefined, platformCallerManageWsError(sessionAccess.message));
      return;
    }
  }
  if (!entry?.sessionId) {
    params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `session not found: ${key}`));
    return;
  }
  if (isEngramAgentId(resolveAgentIdFromSessionKey(canonicalKey))) {
    params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "engram_coordinator_admission_required"));
    return;
  }
  if (
    rejectUnregisteredAgentSession({
      cfg,
      sessionKey: canonicalKey,
      action: params.method === "sessions.steer" ? "steer" : "send",
      respond: params.respond,
      entry,
      rawSessionKey: key,
    })
  ) {
    return;
  }

  const rawIdempotencyKey = (p as { idempotencyKey?: string }).idempotencyKey;
  const providedIdempotencyKey =
    typeof rawIdempotencyKey === "string" && rawIdempotencyKey.trim() ? rawIdempotencyKey.trim() : undefined;
  if (
    providedIdempotencyKey &&
    !params.context.dedupe?.get(`chat:${providedIdempotencyKey}`) &&
    !params.context.chatAbortControllers?.get(providedIdempotencyKey)
  ) {
    const duplicate = await findDuplicateClientMessageId({
      sessionKey: canonicalKey,
      aliasSessionKeys: [key],
      candidateIds: [providedIdempotencyKey],
      transcriptPath: resolveIdempotencyTranscriptPath({
        sessionId: entry.sessionId,
        storePath,
        sessionFile: entry.sessionFile,
        agentId: resolveAgentIdFromSessionKey(canonicalKey),
      }),
    });
    if (duplicate) {
      params.respond(false, undefined, duplicateMessageIdErrorShape());
      return;
    }
  }

  let interruptedActiveRun = false;
  if (params.interruptIfActive) {
    const interruptResult = await interruptSessionRunIfActive({
      req: params.req,
      context: params.context,
      client: params.client,
      isWebchatConnect: params.isWebchatConnect,
      requestedKey: key,
      canonicalKey,
      sessionId: entry.sessionId,
    });
    if (interruptResult.error) {
      params.respond(false, undefined, interruptResult.error);
      return;
    }
    interruptedActiveRun = interruptResult.interrupted;
  }

  let sendAcked = false;
  let sendPayload: unknown;
  let sendCached = false;
  let startedRunId: string | undefined;
  const idempotencyKey = providedIdempotencyKey ?? randomUUID();
  await chatHandlers["chat.send"]({
    req: params.req,
    params: {
      sessionKey: canonicalKey,
      message: (p as { message: string }).message,
      thinking: (p as { thinking?: string }).thinking,
      attachments: (p as { attachments?: unknown[] }).attachments,
      timeoutMs: (p as { timeoutMs?: number }).timeoutMs,
      idempotencyKey,
    },
    respond: (ok, payload, error, meta) => {
      sendAcked = ok;
      sendPayload = payload;
      sendCached = meta?.cached === true;
      startedRunId =
        payload && typeof payload === "object" && typeof (payload as { runId?: unknown }).runId === "string"
          ? (payload as { runId: string }).runId
          : undefined;
      if (
        ok &&
        shouldAttachPendingMessageSeq({
          payload,
          cached: meta?.cached === true,
        })
      ) {
        params.respond(
          true,
          {
            ...(payload && typeof payload === "object" ? payload : {}),
            ...(interruptedActiveRun ? { interruptedActiveRun: true } : {}),
          },
          undefined,
          meta,
        );
        return;
      }
      params.respond(
        ok,
        ok && payload && typeof payload === "object"
          ? {
              ...payload,
              ...(interruptedActiveRun ? { interruptedActiveRun: true } : {}),
            }
          : payload,
        error,
        meta,
      );
    },
    context: params.context,
    client: params.client,
    isWebchatConnect: params.isWebchatConnect,
  });
  if (sendAcked) {
    if (
      shouldAttachPendingMessageSeq({
        payload: sendPayload,
        cached: sendCached,
      })
    ) {
      reactivateCompletedSubagentSession({
        sessionKey: canonicalKey,
        runId: startedRunId,
      });
    }
    emitSessionsChanged(params.context, {
      sessionKey: canonicalKey,
      reason: interruptedActiveRun ? "steer" : "send",
    });
  }
}

function chatTrashRuntimeIdentity(params: { sessionKey: string; agentId: string; entry?: SessionEntry }) {
  const entry = params.entry;
  if (!entry) {
    return null;
  }
  const parent = leadLinkOf(entry);
  return {
    sessionKey: params.sessionKey,
    sessionId: entry.sessionId ?? "",
    agentId: params.agentId,
    parent,
  };
}

function listAllChatTrashChildren(parentKey: string): TrashItem[] {
  const expectedCount = countTrashItems({
    entityType: CHAT_TRASH_TYPE,
    parentKey,
  });
  const children: TrashItem[] = [];
  while (children.length < expectedCount) {
    const page = listTrashItems({
      entityType: CHAT_TRASH_TYPE,
      parentKey,
      limit: Math.min(500, expectedCount - children.length),
      skip: children.length,
    });
    if (page.length === 0) {
      throw new Error("Trash child rows changed while permanent deletion was being verified.");
    }
    children.push(...page);
  }
  const finalCount = countTrashItems({
    entityType: CHAT_TRASH_TYPE,
    parentKey,
  });
  if (finalCount !== expectedCount) {
    throw new Error("Trash child rows changed while permanent deletion was being verified.");
  }
  return children;
}

function loadPermanentChatDeletePlan(params: {
  requestedSessionKey: string;
  canonicalSessionKey: string;
  requestedSessionId: string;
  targetAgentId: string;
  requestedParentKey?: string;
  entry?: SessionEntry;
  requireTrashItem: boolean;
  forceTrashGeneration?: boolean;
}): {
  result: PermanentChatDeletePlanResult;
  trash: TrashItem | null;
  unpurgedChildTrashCount: number;
} {
  const candidateKeys = [...new Set([params.requestedSessionKey, params.canonicalSessionKey].filter(Boolean))];
  const trashItems = candidateKeys
    .map((sessionKey) => getTrashItem(CHAT_TRASH_TYPE, sessionKey))
    .filter((item): item is TrashItem => item !== null);
  if (trashItems.length > 1) {
    throw new Error("Multiple Trash identities resolve to this session key.");
  }
  const trash = trashItems[0] ?? null;

  const catalogueRows = candidateKeys
    .map((sessionKey) => getChat(sessionKey))
    .filter((row): row is NonNullable<typeof row> => row !== null);
  const catalogueIdentities = new Set(
    catalogueRows.map((row) => `${row.sessionKey}\u0000${row.sessionId}\u0000${row.agentId}`),
  );
  if (catalogueIdentities.size > 1) {
    throw new Error("Multiple chat catalogue identities resolve to this session key.");
  }
  const catalogue = catalogueRows[0] ?? null;
  const result = preparePermanentChatDelete({
    requestedSessionKey: params.requestedSessionKey,
    requestedSessionId: params.requestedSessionId,
    targetAgentId: params.targetAgentId,
    requestedParentKey: params.requestedParentKey,
    runtime: chatTrashRuntimeIdentity({
      sessionKey: params.canonicalSessionKey,
      agentId: params.targetAgentId,
      entry: params.entry,
    }),
    catalogue,
    trash,
    requireTrashItem: params.requireTrashItem,
    forceTrashGeneration: params.forceTrashGeneration,
  });
  const childAbsence = trash
    ? verifyChatTrashChildProofsAbsent(listAllChatTrashChildren(trash.entityKey))
    : { ok: true, unverifiedKeys: [] };
  return {
    result,
    trash,
    unpurgedChildTrashCount: childAbsence.unverifiedKeys.length,
  };
}

function permanentChatDeleteUnverifiedError(code: string, message: string, details?: Record<string, unknown>) {
  return errorShape(ErrorCodes.UNAVAILABLE, message, {
    details: {
      purgeOutcome: "unverified",
      code,
      ...details,
    },
  });
}

function assertStaleChatTranscriptAbsent(params: {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  storePath: string;
  sessionFile?: string;
  parentKey?: string;
  entry?: SessionEntry;
}): void {
  const runtimeParent =
    leadLinkOf(params.entry) ??
    (params.parentKey?.trim() ? { key: params.parentKey.trim(), relation: "parentSessionKey" as const } : null);
  const proof = captureChatTrashProof({
    sessionKey: params.sessionKey,
    currentSessionId: params.sessionId,
    agentId: params.agentId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    parentKey: runtimeParent?.key ?? null,
    parentRelation: runtimeParent?.relation ?? null,
  });
  const absence = verifyCapturedChatTrashGenerationsAbsent(proof);
  if (
    proof.lineageStatus !== "current_absent" ||
    proof.probeErrors.length > 0 ||
    proof.issues.length > 0 ||
    !absence.capturedGenerationsAbsent
  ) {
    const detail =
      proof.probeErrors.length > 0 || absence.probeErrors.length > 0
        ? "probe_error"
        : proof.lineageStatus === "current_absent"
          ? "transcript_returned"
          : `lineage_${proof.lineageStatus}`;
    throw new Error(`stale_absent_transcript_unverified:${detail}`);
  }
}

function emitSessionDeleteChangedBestEffort(
  context: Pick<GatewayRequestContext, "broadcastToConnIds" | "getSessionEventSubscriberConnIds">,
  sessionKey: string,
): void {
  try {
    emitSessionsChanged(context, { sessionKey, reason: "delete" });
  } catch {
    // The destructive operation already has a verified result to return. Event
    // construction must not replace it with an unstructured transport failure.
  }
}

function loadPermanentDeleteLinkedChildren(
  sessionKey: string,
  options: { omitAbsentChildren?: boolean } = {},
): string[] {
  // Every child that still exists, the ones in the Trash included: a parent
  // deleted for good under a trashed child would leave it nothing to restore to.
  const group = loadSessionGroup(sessionKey, { includeTrashed: true });
  const activeMember = group?.members.find((member) => member.key === group.activeKey);
  const childKeys = activeMember?.childKeys ?? [];
  if (!options.omitAbsentChildren) {
    return childKeys;
  }

  return childKeys.filter((childKey) => {
    if (getTrashItem(CHAT_TRASH_TYPE, childKey)) {
      return true;
    }
    if (getSubagentRunByChildSessionKey(childKey)) {
      return true;
    }
    return loadSessionEntry(childKey).entry !== undefined;
  });
}

type SessionStoreDeleteResult = Readonly<{
  deleted: boolean;
  identityMismatch: Readonly<{
    storeKey: string;
    expected: string;
    actual: string;
  }> | null;
}>;

async function deleteSessionStoreEntry(params: {
  cfg: ReturnType<typeof loadConfig>;
  key: string;
  storePath: string;
  expectedSessionId?: string;
}): Promise<SessionStoreDeleteResult> {
  // Bounded, not whole-map (#735). This one DELETES, so the reasoning matters:
  // the keys it can touch are resolved first, the bounded read is the same
  // case-insensitive lookup `findStoreKeysIgnoreCase` was doing over the map, and
  // the identity check and the prune then run over exactly the rows that could
  // ever have matched. `updateSessionStoreKeys` diffs the result rather than
  // saving the map, so a bounded map can never reach the whole-store write.
  const deleteTarget = resolveGatewaySessionStoreTarget({
    cfg: params.cfg,
    key: params.key,
  });
  return updateSessionStoreKeys({
    storePath: params.storePath,
    caller: "gateway:sessions-rpc",
    sessionKeys: deleteTarget.storeKeys,
    mutate: (store) => {
      const mutationTarget = resolveGatewaySessionStoreTarget({
        cfg: params.cfg,
        key: params.key,
        store,
      });
      const matchingStoreKeys = new Set<string>();
      for (const storeKey of mutationTarget.storeKeys) {
        for (const match of findStoreKeysIgnoreCase(store, storeKey)) {
          matchingStoreKeys.add(match);
        }
      }
      if (params.expectedSessionId) {
        for (const storeKey of matchingStoreKeys) {
          const actualSessionId = store[storeKey]?.sessionId ?? "";
          if (actualSessionId !== params.expectedSessionId) {
            return {
              deleted: false,
              identityMismatch: {
                storeKey,
                expected: params.expectedSessionId,
                actual: actualSessionId || "missing",
              },
            };
          }
        }
      }
      const hadEntry = matchingStoreKeys.size > 0;
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
        cfg: params.cfg,
        key: params.key,
        store,
      });
      if (store[primaryKey]) {
        delete store[primaryKey];
      }
      return { deleted: hadEntry, identityMismatch: null };
    },
  });
}

export const sessionsHandlers: GatewayRequestHandlers = {
  "sessions.active": ({ params, respond, context }) => {
    if (!assertValidParams(params, validateSessionsActiveParams, "sessions.active", respond)) {
      return;
    }
    // Turn queue (#223): the Active Agents page renders held/queued turns
    // (with positions and the hold reason) beside the running cards, so a
    // budget- or disk-held run reads as "queued", never as a silent hang.
    const turnQueue = getTurnBudgetSnapshot();
    // The envelope the queue is defending, alongside the queue itself: an
    // operator deciding whether to pause or wait needs to see WHY work is
    // capped, not just that it is. Stale or absent monitor data degrades to
    // null (unknown), never to a healthy-looking zero.
    const nowMs = Date.now();
    const resources = getResourceMonitorSnapshot();
    const resourcesFresh = resources && !isResourceSnapshotStale(resources, nowMs);
    respond(
      true,
      {
        ts: nowMs,
        runs: listActiveSessionRuns(context.chatAbortControllers),
        queue: {
          budget: turnQueue.budget,
          reservedInteractive: turnQueue.reservedInteractive,
          executing: turnQueue.executing,
          backgroundHeld: turnQueue.backgroundHeld,
          holds: turnQueue.holds,
          waiting: turnQueue.waiting,
        },
        resources: resourcesFresh
          ? {
              state: resources.state,
              cpu: {
                percent: resources.cpu.percent,
                throttledPercent: resources.cpu.throttledPercent,
                cpuLimit: resources.cpu.cpuLimit,
                state: resources.cpu.state ?? null,
              },
              memory: {
                usedBytes: resources.memory.workingSetBytes,
                limitBytes: resources.memory.limitBytes,
                fraction: resources.memory.fraction,
              },
              disk: resources.disk
                ? {
                    state: resources.disk.state,
                    fraction: resources.disk.fraction,
                  }
                : null,
            }
          : null,
      },
      undefined,
    );
  },
  "queue.pause": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may pause background turn delivery."),
      );
      return;
    }
    if (!assertValidParams(params, validateQueuePauseParams, "queue.pause", respond)) {
      return;
    }
    const p = params;
    // In-memory by design (like the abort map): a runtime restart clears an
    // operator pause rather than resurrecting a forgotten one.
    setTurnBackgroundHold("operator", p.paused ? p.reason?.trim() || "paused by the operator" : null);
    respond(true, { paused: p.paused }, undefined);
  },
  "sessions.list": async ({ params, respond, client }) => {
    if (!assertValidParams(params, validateSessionsListParams, "sessions.list", respond)) {
      return;
    }
    const p = params;
    if (p.cursor !== undefined && !decodeSessionsListCursor(p.cursor)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid sessions.list cursor: pass back a nextCursor unchanged"),
      );
      return;
    }
    const cfg = loadConfig();
    // Filtered, ordered, counted and paged in SQL: only the rows this listing
    // returns are deserialised (#727), and a page is bounded whatever the
    // caller asks for (`sessions-list-paging.ts`). Still cooperative, so a
    // full page with stale usage fields never starves chat.history.page and
    // friends while it builds rows, which was the visible half of issue #372.
    const ownerVisibility = isOwnerVisibilityClient(client);
    const result = await listSessionsPageCooperatively({ cfg, opts: p, ownerVisibility });
    const withholdSessionTarget = withholdsSessionTarget(client);
    if (result.sessions.length > 0) {
      if (withholdSessionTarget || !ownerVisibility) {
        for (const row of result.sessions) {
          if (withholdSessionTarget) {
            delete row.sessionTarget;
            delete row.harnessChosenBy;
          }
          if (
            !ownerVisibility &&
            typeof row.lastMessagePreview === "string" &&
            hasModelWalkErrorText(row.lastMessagePreview)
          ) {
            row.lastMessagePreview = redactScheduledTaskFailureTextForNonOwner(row.lastMessagePreview);
          }
        }
      }
      // Attach each row's project in one batched lookup (never one call per row) so All-projects views can show it.
      try {
        const projectIds = getSessionProjectIds(result.sessions.map((row) => row.key));
        const projectNames = new Map(listProjects().map((project) => [project.id, project.name]));
        for (const row of result.sessions) {
          const projectId = projectIds.get(row.key);
          if (projectId) {
            row.projectId = projectId;
            const projectName = projectNames.get(projectId);
            if (projectName) {
              row.projectName = projectName;
            }
          }
        }
      } catch {
        // Isolated tests without an initialized player-one DB keep session rows without project fields.
      }
    }
    respond(true, result, undefined);
  },
  "sessions.title.set": async ({ params, respond, client, context }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may change a session title.", {
          details: { code: "owner_only" },
        }),
      );
      return;
    }
    const p = params && typeof params === "object" ? params : {};
    const sessionKey = requireSessionKey(p.sessionKey, respond, "sessionKey");
    if (!sessionKey) {
      return;
    }
    if (p.title !== null && typeof p.title !== "string") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "title must be a string or null"));
      return;
    }
    const source = p.source ?? "user";
    if (source !== "user" && source !== "auto" && source !== "derived" && source !== "system") {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid title source"));
      return;
    }
    const { cfg, target, storePath } = resolveGatewaySessionTargetFromKey(sessionKey);
    if (
      rejectReservedEngramSessionMutation({
        sessionKey: target.canonicalKey,
        config: cfg,
        respond,
      })
    ) {
      return;
    }
    try {
      const result = await SessionStore.setTitle(storePath, target.canonicalKey, p.title, source);
      if (result.state === "missing") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "session not found"));
        return;
      }
      // Only this RPC writes a `user` title, and nothing may replace one, so say who sent it (#754).
      if (source === "user" && result.state === "changed") {
        context.logGateway.info(
          `sessions.title.set: user title written for ${target.canonicalKey} by client ${client?.connect?.client?.id ?? "unknown"} (${client?.connect?.client?.mode ?? "unknown"}, conn ${client?.connId ?? "none"})`,
        );
      }
      respond(
        true,
        {
          changed: result.state === "changed",
          sessionKey: target.canonicalKey,
          title: result.current?.title ?? null,
          titleSource: result.current?.titleSource ?? null,
          titleUpdatedAt: result.current?.titleUpdatedAt ?? null,
        },
        undefined,
      );
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : "session title write failed"),
      );
    }
  },
  "sessions.subscribe": ({ client, context, respond }) => {
    const connId = client?.connId?.trim();
    if (connId) {
      context.subscribeSessionEvents(connId);
    }
    respond(true, { subscribed: Boolean(connId) }, undefined);
  },
  "sessions.unsubscribe": ({ client, context, respond }) => {
    const connId = client?.connId?.trim();
    if (connId) {
      context.unsubscribeSessionEvents(connId);
    }
    respond(true, { subscribed: false }, undefined);
  },
  "sessions.messages.subscribe": ({ params, client, context, respond }) => {
    if (!assertValidParams(params, validateSessionsMessagesSubscribeParams, "sessions.messages.subscribe", respond)) {
      return;
    }
    const connId = client?.connId?.trim();
    const key = requireSessionKey((params as { key?: unknown }).key, respond);
    if (!key) {
      return;
    }
    const { canonicalKey } = loadSessionEntry(key);
    if (connId) {
      context.subscribeSessionMessageEvents(connId, canonicalKey, { itemWindow: params.itemWindow === true });
      prioritizeSessionLocator(canonicalKey, "watched");
      respond(true, { subscribed: true, key: canonicalKey }, undefined);
      return;
    }
    respond(true, { subscribed: false, key: canonicalKey }, undefined);
  },
  "sessions.messages.unsubscribe": ({ params, client, context, respond }) => {
    if (
      !assertValidParams(params, validateSessionsMessagesUnsubscribeParams, "sessions.messages.unsubscribe", respond)
    ) {
      return;
    }
    const connId = client?.connId?.trim();
    const key = requireSessionKey((params as { key?: unknown }).key, respond);
    if (!key) {
      return;
    }
    const { canonicalKey } = loadSessionEntry(key);
    if (connId) {
      context.unsubscribeSessionMessageEvents(connId, canonicalKey);
    }
    respond(true, { subscribed: false, key: canonicalKey }, undefined);
  },
  "sessions.preview": ({ params, respond, client }) => {
    if (!assertValidParams(params, validateSessionsPreviewParams, "sessions.preview", respond)) {
      return;
    }
    const p = params;
    const keysRaw = Array.isArray(p.keys) ? p.keys : [];
    const keys = keysRaw
      .map((key) => (key ?? "").trim())
      .filter(Boolean)
      .slice(0, 64);
    const limit = typeof p.limit === "number" && Number.isFinite(p.limit) ? Math.max(1, p.limit) : 12;
    const maxChars = typeof p.maxChars === "number" && Number.isFinite(p.maxChars) ? Math.max(20, p.maxChars) : 240;

    if (keys.length === 0) {
      respond(true, { ts: Date.now(), previews: [] } satisfies SessionsPreviewResult, undefined);
      return;
    }

    const cfg = loadConfig();
    const storeCache = new Map<string, Record<string, SessionEntry>>();
    const previews: SessionsPreviewEntry[] = [];

    for (const key of keys) {
      try {
        const storeTarget = resolveGatewaySessionStoreTarget({
          cfg,
          key,
          scanLegacyKeys: false,
        });
        // Bounded, not whole-map (#735). `sessions.preview` takes an explicit
        // list of keys, so it never wanted the store -- it wanted those keys.
        // `resolveGatewaySessionStoreTarget` is indexed now, and the candidate
        // spellings it returns are read with one batched point query. The cache
        // stays, keyed by store path, and holds the entries seen so far rather
        // than a namespace.
        const store = storeCache.get(storeTarget.storePath) ?? {};
        storeCache.set(storeTarget.storePath, store);
        const target = resolveGatewaySessionStoreTarget({ cfg, key });
        for (const [candidate, candidateEntry] of getManySessionEntries(storeTarget.storePath, target.storeKeys)) {
          store[candidate] = candidateEntry;
        }
        const entry = target.storeKeys.map((candidate) => store[candidate]).find(Boolean);
        if (!entry?.sessionId) {
          previews.push({ key, status: "missing", items: [] });
          continue;
        }
        const items = readSessionPreviewItemsFromTranscript(
          entry.sessionId,
          target.storePath,
          entry.sessionFile,
          target.agentId,
          limit,
          maxChars,
          { ownerVisibility: isOwnerVisibilityClient(client) },
        );
        previews.push({
          key,
          status: items.length > 0 ? "ok" : "empty",
          items,
        });
      } catch {
        previews.push({ key, status: "error", items: [] });
      }
    }

    respond(true, { ts: Date.now(), previews } satisfies SessionsPreviewResult, undefined);
  },
  "sessions.resolve": async ({ params, respond }) => {
    if (!assertValidParams(params, validateSessionsResolveParams, "sessions.resolve", respond)) {
      return;
    }
    const p = params;
    const cfg = loadConfig();

    const resolved = await resolveSessionKeyFromResolveParams({ cfg, p });
    if (!resolved.ok) {
      respond(false, undefined, resolved.error);
      return;
    }
    respond(true, { ok: true, key: resolved.key }, undefined);
  },
  "sessions.create": async ({ req, params, respond, context, client, isWebchatConnect }) => {
    if (!assertValidParams(params, validateSessionsCreateParams, "sessions.create", respond)) {
      return;
    }
    const p = params;
    // A target lets a harness agent's chat run on Arc, so only the runtime's own connection states one.
    if (p.nativeTarget !== undefined && client?.internal?.allowAcpSessionCreate !== true) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, NATIVE_TARGET_NOT_STATED));
      return;
    }
    const cfg = loadConfig();
    const requestedKey = typeof p.key === "string" && p.key.trim() ? p.key.trim() : undefined;
    const explicitAgentId = typeof p.agentId === "string" ? p.agentId.trim() : "";
    if (explicitAgentId && !isValidAgentId(explicitAgentId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "sessions.create invalid agent id"));
      return;
    }
    const agentId = normalizeAgentId(
      typeof p.agentId === "string" && p.agentId.trim() ? p.agentId : resolveDefaultAgentId(cfg),
    );
    if (requestedKey) {
      const requestedAgentId = parseAgentSessionKey(requestedKey)?.agentId;
      if (requestedAgentId && requestedAgentId !== agentId && typeof p.agentId === "string" && p.agentId.trim()) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `sessions.create key agent (${requestedAgentId}) does not match agentId (${agentId})`,
          ),
        );
        return;
      }
    }
    // The project the new chat is filed under before its first turn, so that
    // turn already runs in the project's context. Checked before anything is
    // created: an unknown project refuses the call rather than leaving a chat
    // behind in the wrong place.
    const projectId = typeof p.projectId === "string" && p.projectId.trim() ? p.projectId.trim() : undefined;
    if (projectId && !getProject(projectId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown project: ${projectId}`));
      return;
    }
    const parentSessionKey =
      typeof p.parentSessionKey === "string" && p.parentSessionKey.trim() ? p.parentSessionKey.trim() : undefined;
    let canonicalParentSessionKey: string | undefined;
    if (parentSessionKey) {
      const parent = loadSessionEntry(parentSessionKey);
      if (!parent.entry?.sessionId) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `unknown parent session: ${parentSessionKey}`),
        );
        return;
      }
      canonicalParentSessionKey = parent.canonicalKey;
    }
    const key = requestedKey ?? buildDashboardSessionKey(agentId);
    const target = resolveGatewaySessionStoreTarget({ cfg, key });
    const targetAgentId = resolveAgentIdFromSessionKey(target.canonicalKey);
    const requireCatalogueRow = getChat(target.canonicalKey) !== null;
    if (isEngramAgentId(targetAgentId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "engram_coordinator_admission_required"));
      return;
    }
    const native = p.nativeTarget
      ? createSessionTarget({
          sessionKey: target.canonicalKey,
          agentId: targetAgentId,
          kind: "native",
          harness: "arc",
        })
      : undefined;
    if (native && !native.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, native.error));
      return;
    }
    const sessionTarget = native?.target;
    if (
      rejectUnregisteredAgentSession({
        cfg,
        sessionKey: target.canonicalKey,
        action: "create",
        respond,
        // Judged as the row it is about to have.
        ...(sessionTarget ? { entry: { sessionId: "prospective", updatedAt: 0, sessionTarget } } : {}),
        rawSessionKey: key,
      })
    ) {
      return;
    }
    // A coding harness starting a chat (`chat_start`) is named on it, so what
    // the agent says here reaches the harness's inbox (`inbox.read`). From the
    // caller, never from a parameter.
    const callerIdentity = resolveCallerIdentity(client);
    const startedBy = callerIdentity.kind === "api-key" ? mcpHarnessPeerId(callerIdentity.caller.keyId) : undefined;
    const label = typeof p.label === "string" ? p.label.trim() : undefined;
    const model = typeof p.model === "string" ? p.model.trim() : undefined;
    // A chat that exists is renamed or moved to another model by
    // sessions.patch, at its scope; this method names and places only the chat
    // it makes. `sessions.patch`'s scope lets a caller do either here too.
    const holdsPatchScope = (Array.isArray(client?.connect?.scopes) ? client.connect.scopes : []).includes(ADMIN_SCOPE);
    const patchOnlyFields = [...(label !== undefined ? ["label"] : []), ...(model !== undefined ? ["model"] : [])];
    // Bounded, not whole-map (#735). The patch applier's only whole-map need was
    // the label-uniqueness scan, and it answers that from `idx_sessions_label`
    // when it is told which store it is patching.
    const created = await updateSessionStoreKeys({
      storePath: target.storePath,
      caller: "gateway:sessions-rpc",
      sessionKeys: target.storeKeys,
      mutate: async (store) => {
        if ((p.failIfExists === true || sessionTarget) && store[target.canonicalKey]) {
          return { ok: false as const, error: sessionExistsRefusal(target.canonicalKey) };
        }
        if (store[target.canonicalKey] && patchOnlyFields.length > 0 && !holdsPatchScope) {
          return {
            ok: false as const,
            error: errorShape(
              ErrorCodes.INVALID_REQUEST,
              `${patchOnlyFields.join(" and ")} ${patchOnlyFields.length === 1 ? "is" : "are"} only for a new session: ` +
                `${target.canonicalKey} already exists. Change ${patchOnlyFields.length === 1 ? "it" : "them"} with sessions.patch.`,
            ),
          };
        }
        // A chat's parent is named when the chat is made. Naming one for a
        // chat that exists would place it under another lead at this
        // method's scope, which sessions.patch does not allow without admin.
        if (canonicalParentSessionKey && store[target.canonicalKey]) {
          return {
            ok: false as const,
            error: errorShape(
              ErrorCodes.INVALID_REQUEST,
              `parentSessionKey is only for a new session: ${target.canonicalKey} already exists`,
            ),
          };
        }
        // Parentage goes THROUGH the applier, not merged in after it. Merging
        // it afterwards is what left a team chat's row with `parentSessionKey`
        // and no `spawnDepth` or `rootSessionKey`, and its catalogue row with
        // no lineage at all, so it listed as a lead of its own and the avatar
        // strip went blank (mai, 2026-09-15).
        const isNew = !store[target.canonicalKey];
        const existingBefore = store[target.canonicalKey] ? { ...store[target.canonicalKey] } : undefined;
        const initiatedBy = effectivePatchInitiatedBy(client, undefined);
        const patched = await applySessionsPatchToStore({
          cfg,
          store,
          storePath: target.storePath,
          storeKey: target.canonicalKey,
          patch: {
            key: target.canonicalKey,
            label,
            model,
            ...(initiatedBy ? { initiatedBy } : {}),
            ...(isNew && initiatedBy === "agent" ? { failIfExists: true } : {}),
          },
          ...(canonicalParentSessionKey ? { parentSessionKey: canonicalParentSessionKey } : {}),
          ...(isNew && projectId ? { projectId } : {}),
          loadGatewayModelCatalog: context.loadGatewayModelCatalog,
        });
        // The operator's new chat is still made when only its account pool can't run the model: it runs on its route and
        // says so (below). Any other refusal, and any caller that isn't the operator, makes no chat.
        const startsOnItsRoute =
          isNew && !initiatedBy && patched.ok && patched.modelRefused?.kind === "MODEL_NOT_IN_POOL";
        if (patched.ok && patched.modelRefused && !startsOnItsRoute) {
          if (isNew) {
            delete store[target.canonicalKey];
          } else if (existingBefore) {
            store[target.canonicalKey] = existingBefore;
          }
          const message =
            patched.modelRefused.kind === "MODEL_TOO_SMALL"
              ? formatModelFitRefusal(patched.modelRefused)
              : patched.modelRefused.message;
          return {
            ok: false as const,
            error: errorShape(ErrorCodes.INVALID_REQUEST, message),
          };
        }
        // Only on a chat this call makes: naming an existing chat does not
        // make the harness or a non-owner app its starter, however it asks.
        if (!patched.ok || !isNew) {
          return patched;
        }
        const nonOwnerStarter = appIsTheOperator(client) === false || isNonOwnerDeviceConnection(client);
        if (!startedBy && !nonOwnerStarter && !sessionTarget) {
          return patched;
        }
        const entry = {
          ...patched.entry,
          ...(sessionTarget ? { sessionTarget } : {}),
          ...(startedBy ? { startedBy } : {}),
          ...(nonOwnerStarter ? { messageOrigin: "api" as const } : {}),
        };
        store[target.canonicalKey] = entry;
        return { ...patched, entry };
      },
    });
    if (!created.ok) {
      respond(false, undefined, created.error);
      return;
    }
    // The store write has committed, so the catalogue may be told what this
    // chat is. Before the `session_start` hook, which is the only other thing
    // that projects lineage and does not run until the chat takes a turn.
    projectSessionLineage(target.canonicalKey, created.lineage);
    writePickEndNotice(target.canonicalKey, created.pickEnd);
    let bound: ReturnType<typeof ensureAndBindSessionGeneration> | { ok: false; error: string };
    try {
      bound = ensureAndBindSessionGeneration(
        resolveSessionGenerationIdentity({
          sessionKey: target.canonicalKey,
          sessionId: created.entry.sessionId,
          agentId: targetAgentId,
          storePath: target.storePath,
          sessionFile: created.entry.sessionFile,
          playerOneSessionVersion: created.entry.playerOneSessionVersion,
        }),
        { requireCatalogueRow },
      );
    } catch (error) {
      bound = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!bound.ok) {
      await SessionStore.deleteIfSessionId(target.storePath, target.canonicalKey, created.entry.sessionId);
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, `failed to prove created session identity: ${bound.error}`),
      );
      return;
    }

    if (projectId) {
      // The one path a new chat is filed by (`assignInitialSessionProject`),
      // after the chat exists and before its first message. A chat that could
      // not be filed is not started, and the answer names it so a caller can
      // file or remove it rather than make another.
      try {
        await assignInitialSessionProject(target.canonicalKey, projectId);
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `session created but not filed in project ${projectId}: ${error instanceof Error ? error.message : String(error)}`,
            { details: { key: target.canonicalKey } },
          ),
        );
        emitSessionsChanged(context, { sessionKey: target.canonicalKey, reason: "create" });
        return;
      }
    }

    // The chat is made and runs on its route's model: say so in it, before its first message, and in the answer.
    if (created.modelRefused) {
      const appended = await appendModelFitRefusalSystemEntry({
        sessionKey: target.canonicalKey,
        refusal: created.modelRefused,
        sessionEntry: created.entry,
        storePath: target.storePath,
        agentId: targetAgentId,
      });
      if (!appended.ok) {
        sessionGroupLog.warn(`evt=model_refusal_entry_failed key=${target.canonicalKey} error=${appended.error}`);
      }
    }

    const initialMessage = resolveOptionalInitialSessionMessage(p);
    let runPayload: Record<string, unknown> | undefined;
    let runError: unknown;
    let runMeta: Record<string, unknown> | undefined;
    if (initialMessage) {
      await chatHandlers["chat.send"]({
        req,
        params: {
          sessionKey: target.canonicalKey,
          message: initialMessage,
          idempotencyKey: randomUUID(),
        },
        respond: (ok, payload, error, meta) => {
          if (ok && payload && typeof payload === "object") {
            runPayload = payload as Record<string, unknown>;
          } else {
            runError = error;
          }
          runMeta = meta;
        },
        context,
        client,
        isWebchatConnect,
      });
    }

    const runStarted =
      runPayload !== undefined &&
      shouldAttachPendingMessageSeq({
        payload: runPayload,
        cached: runMeta?.cached === true,
      });

    // The row without the record of its last turn (which holds the run's sender,
    // prompt additions and exec settings) or raw `sessionTarget` (internal target
    // metadata with node and sign-in profile ids; screens read the row view).
    const { lastTurn: _lastTurn, ...createdEntry } = created.entry;
    const entry = omitRawSessionTarget(createdEntry);
    respond(
      true,
      {
        ok: true,
        key: target.canonicalKey,
        sessionId: created.entry.sessionId,
        entry,
        ...(created.modelRefused
          ? {
              modelRefused: {
                kind: created.modelRefused.kind,
                candidate: created.modelRefused.candidate,
                message:
                  created.modelRefused.kind === "MODEL_TOO_SMALL"
                    ? formatModelFitRefusal(created.modelRefused)
                    : created.modelRefused.message,
                // Only the operator's own create gets here.
                ...("operatorMessage" in created.modelRefused && created.modelRefused.operatorMessage
                  ? { operatorMessage: created.modelRefused.operatorMessage }
                  : {}),
              },
            }
          : {}),
        runStarted,
        ...(runPayload ? runPayload : {}),
        ...(runError ? { runError } : {}),
      },
      undefined,
    );
    emitSessionsChanged(context, {
      sessionKey: target.canonicalKey,
      reason: "create",
    });
    if (runStarted) {
      emitSessionsChanged(context, {
        sessionKey: target.canonicalKey,
        reason: "send",
      });
    }
  },
  "sessions.send": async ({ req, params, respond, context, client, isWebchatConnect }) => {
    await handleSessionSend({
      method: "sessions.send",
      req,
      params,
      respond,
      context,
      client,
      isWebchatConnect,
      interruptIfActive: false,
    });
  },
  "sessions.steer": async ({ req, params, respond, context, client, isWebchatConnect }) => {
    await handleSessionSend({
      method: "sessions.steer",
      req,
      params,
      respond,
      context,
      client,
      isWebchatConnect,
      interruptIfActive: true,
    });
  },
  "sessions.abort": async ({ req, params, respond, context, client, isWebchatConnect }) => {
    if (!assertValidParams(params, validateSessionsAbortParams, "sessions.abort", respond)) {
      return;
    }
    const p = params;
    const key = requireSessionKey(p.key, respond);
    if (!key) {
      return;
    }
    if (
      rejectReservedEngramSessionMutation({
        sessionKey: key,
        config: loadConfig(),
        respond,
      })
    ) {
      return;
    }
    const { canonicalKey } = loadSessionEntry(key);
    const abortSessionKey = resolveAbortSessionKey({
      context,
      requestedKey: key,
      canonicalKey,
      runId: typeof p.runId === "string" ? p.runId : undefined,
    });
    let abortedRunId: string | null = null;
    await chatHandlers["chat.abort"]({
      req,
      params: {
        sessionKey: abortSessionKey,
        runId: typeof p.runId === "string" ? p.runId : undefined,
      },
      respond: (ok, payload, error, meta) => {
        if (!ok) {
          respond(ok, payload, error, meta);
          return;
        }
        const runIds =
          payload && typeof payload === "object" && Array.isArray((payload as { runIds?: unknown[] }).runIds)
            ? (payload as { runIds: unknown[] }).runIds.filter(
                (value): value is string => typeof value === "string" && value.trim().length > 0,
              )
            : [];
        abortedRunId = runIds[0] ?? null;
        respond(
          true,
          {
            ok: true,
            abortedRunId,
            status: abortedRunId ? "aborted" : "no-active-run",
          },
          undefined,
          meta,
        );
      },
      context,
      client,
      isWebchatConnect,
    });
    if (abortedRunId) {
      emitSessionsChanged(context, {
        sessionKey: canonicalKey,
        reason: "abort",
      });
    }
  },
  "sessions.patch": async ({ params, respond, context, client, isWebchatConnect }) => {
    if (!assertValidParams(params, validateSessionsPatchParams, "sessions.patch", respond)) {
      return;
    }
    const p = params;
    const key = requireSessionKey(p.key, respond);
    if (!key) {
      return;
    }
    if (
      rejectReservedEngramSessionMutation({
        sessionKey: key,
        config: loadConfig(),
        respond,
      })
    ) {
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

    // Who made the scheduled jobs a helper chat descends from is stamped by the runtime as each job fires, and a stamp
    // lets a harness take the chat's work, so only the runtime's own connection states one
    // (`sessions/turn-scheduled-jobs.ts`).
    if (p.scheduledJobMakers !== undefined && client?.internal?.allowMessageOrigin !== true) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, SCHEDULED_JOB_MAKERS_NOT_STATED));
      return;
    }

    // Who chose a pinned account is the runtime's to say: only the spawn, on its own connection, labels its child's
    // inherited account (`config/sessions/account-pin-source.ts`), so no client relabels a person's pick.
    if (p.accountPinSource !== undefined && client?.internal?.allowMessageOrigin !== true) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, ACCOUNT_PIN_SOURCE_NOT_STATED));
      return;
    }

    const { cfg, target, storePath } = resolveGatewaySessionTargetFromKey(key);
    const loaded = loadSessionEntry(key);
    const existingEntry = loaded.entry;
    const damagedChat = damagedChatOf(loaded);
    if (damagedChat) {
      respond(false, undefined, damagedChatRefusal(damagedChat));
      return;
    }
    if (
      rejectUnregisteredAgentSession({
        cfg,
        sessionKey: target.canonicalKey,
        action: "patch",
        respond,
        entry: existingEntry,
        allowAcpSessionCreate: client?.internal?.allowAcpSessionCreate === true,
        rawSessionKey: key,
      })
    ) {
      return;
    }
    const effectiveInitiatedBy = effectivePatchInitiatedBy(client, p.initiatedBy);
    const effectivePatch = effectiveInitiatedBy !== p.initiatedBy ? { ...p, initiatedBy: effectiveInitiatedBy } : p;
    // Bounded, not whole-map (#735). Multi-key because of the migrate-and-prune;
    // the patch applier's label-uniqueness check is indexed once it knows the
    // store path.
    const applied = await updateSessionStoreKeys({
      storePath,
      caller: "gateway:sessions-rpc",
      sessionKeys: target.storeKeys,
      mutate: async (store) => {
        const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
          cfg,
          key,
          store,
        });
        return await applySessionsPatchToStore({
          cfg,
          store,
          storePath,
          storeKey: primaryKey,
          patch: effectivePatch,
          loadGatewayModelCatalog: context.loadGatewayModelCatalog,
        });
      },
    });
    if (!applied.ok) {
      respond(false, undefined, applied.error);
      return;
    }
    // Every spawn path lands here -- subagent, ACP and the team-chat thread all
    // record their parentage by `sessions.patch` -- so this is where a helper
    // chat becomes visible as one to the sidebar, `session_team.get` and the
    // avatar strip, whether or not it has taken a turn yet.
    projectSessionLineage(target.canonicalKey, applied.lineage);
    writePickEndNotice(target.canonicalKey, applied.pickEnd);
    const parsed = parseAgentSessionKey(target.canonicalKey ?? key);
    const agentId = normalizeAgentId(parsed?.agentId ?? resolveDefaultAgentId(cfg));
    // A harness chat's model and effort are its harness's (`next-turn.ts`), not its agent's route's.
    const harnessNext =
      applied.entry.acp && (p.model !== undefined || p.thinkingLevel !== undefined)
        ? await harnessNextTurn({
            cfg,
            sessionKey: target.canonicalKey ?? key,
            meta: applied.entry.acp,
          })
        : undefined;
    const resolved: { provider?: string; model?: string } =
      harnessNext ?? resolveSessionModelRef(cfg, applied.entry, agentId);
    const thinking = resolveSessionThinkingState({
      cfg,
      entry: applied.entry,
      agentId,
      catalog: await context.loadGatewayModelCatalog(),
      sessionKey: target.canonicalKey ?? key,
    });
    const result: SessionsPatchResult = {
      ok: true,
      path: storePath,
      key: target.canonicalKey,
      entry: omitRawSessionTarget(applied.entry),
      resolved: {
        modelProvider: resolved.provider,
        model: resolved.model,
        ...(harnessNext && harnessNext.effort !== thinking.level
          ? {
              ...(harnessNext.effort ? { thinkingLevel: harnessNext.effort } : {}),
              thinkingLevelIsOverride: false,
            }
          : {
              thinkingLevel: thinking.level,
              thinkingLevelIsOverride: thinking.isOverride,
              thinkingLevelSource: thinking.source,
            }),
      },
      ...(applied.modelRefused
        ? {
            // The fit arm is the only one with numbers to report; every
            // other arm already carries its finished sentence.
            modelRefused:
              applied.modelRefused.kind === "MODEL_TOO_SMALL"
                ? {
                    kind: applied.modelRefused.kind,
                    candidate: applied.modelRefused.candidate,
                    required: applied.modelRefused.required,
                    candidateContextWindow: applied.modelRefused.candidateContextWindow,
                    ...(applied.modelRefused.reason ? { reason: applied.modelRefused.reason } : {}),
                    ...(applied.modelRefused.canBill !== undefined ? { canBill: applied.modelRefused.canBill } : {}),
                    message: formatModelFitRefusal(applied.modelRefused),
                  }
                : {
                    kind: applied.modelRefused.kind,
                    candidate: applied.modelRefused.candidate,
                    ...(applied.modelRefused.reason ? { reason: applied.modelRefused.reason } : {}),
                    ...(applied.modelRefused.canBill !== undefined ? { canBill: applied.modelRefused.canBill } : {}),
                    message: applied.modelRefused.message,
                    // The account's own name is for the operator's picker, never for an agent's call.
                    ...(effectiveInitiatedBy !== "agent" &&
                    "operatorMessage" in applied.modelRefused &&
                    applied.modelRefused.operatorMessage
                      ? { operatorMessage: applied.modelRefused.operatorMessage }
                      : {}),
                  },
          }
        : {}),
    };
    if (applied.modelRefused) {
      // Read before the entry is queued: once it is, the lane is never empty.
      const sessionLane = resolveSessionLane(target.canonicalKey);
      const laneBusy = getQueueSize(sessionLane) > 0 || isLaneHeld(sessionLane);
      const appending = appendModelFitRefusalSystemEntry({
        sessionKey: target.canonicalKey,
        refusal: applied.modelRefused,
        sessionEntry: applied.entry,
        storePath,
        agentId,
      });
      // The entry is written in the chat's own lane, behind the turn that is
      // running in it. An agent's own `models switch` calls this from INSIDE
      // that turn and waits for the answer, so waiting for the entry here waits
      // for the turn that waits for us: the call timed out at 30 s and the agent
      // met its refusal only as a later system entry (mai roll 44). With the
      // lane busy the entry stays queued in lane order (behind any turn already
      // queued) and the answer, which carries the same refusal, goes out at
      // once; an idle lane keeps the write-before-answer order.
      if (laneBusy) {
        const failed = (error: string) =>
          sessionGroupLog.warn(`evt=model_refusal_entry_failed key=${target.canonicalKey ?? key} error=${error}`);
        void appending
          .then((appended) => {
            if (!appended.ok) {
              failed(appended.error ?? "unknown error");
            }
          })
          .catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)));
      } else {
        const appended = await appending;
        if (!appended.ok) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.UNAVAILABLE,
              `Model switch refusal could not be recorded: ${appended.error ?? "unknown error"}`,
            ),
          );
          return;
        }
      }
    }
    if (
      !applied.modelRefused &&
      (p.model !== undefined || applied.changes?.model !== undefined) &&
      resolved.provider &&
      resolved.model
    ) {
      const releasedCooldown = await releaseSessionCooldownWaitIfModelRoutable({
        cfg,
        sessionKey: target.canonicalKey,
        entry: applied.entry,
        provider: resolved.provider,
        model: resolved.model,
      }).catch(() => false);
      if (releasedCooldown) {
        const refreshed = loadSessionEntry(target.canonicalKey).entry;
        if (refreshed) {
          result.entry = omitRawSessionTarget(refreshed);
        }
      }
    }
    respond(true, result, undefined);
    // The operator's own picker change moves a turn that is running now, as
    // the agent's own switch does (agents/pi-embedded-runner/run/model-switch-seam.ts):
    // the turn stops at its next safe seam and resumes on the new model or
    // effort, and the transcript's divider lands where it took effect. The
    // agent's switch offers from its tool, which knows whether the turn took it.
    if (
      effectiveInitiatedBy !== "agent" &&
      !applied.modelRefused &&
      (p.model !== undefined || p.thinkingLevel !== undefined) &&
      resolved.provider &&
      resolved.model
    ) {
      offerRunModelSwitch(target.canonicalKey ?? key, {
        provider: resolved.provider,
        model: resolved.model,
        ...(thinking.level ? { thinkLevel: thinking.level as ThinkLevel } : {}),
      });
    }
    // Parity with the slash-directive path: announce the change to the agent
    // (same system events /model + /think produce), so a picker/RPC change is
    // learned on the next turn exactly like a typed command.
    if (applied.changes) {
      announceSessionSettingsChange({
        sessionKey: target.canonicalKey,
        delta: applied.changes,
        ...(effectiveInitiatedBy ? { initiatedBy: effectiveInitiatedBy } : {}),
      });
      // Idle's check follows the new settings now, not at the chat's next turn.
      if (applied.changes.compaction) {
        rearmIdleCompactionCheck(target.canonicalKey);
      }
    }
    emitSessionsChanged(context, {
      sessionKey: target.canonicalKey,
      reason: "patch",
      effectiveThinkingLevel: thinking.level,
      thinkingLevelIsOverride: thinking.isOverride,
    });
  },
  // old tracker #66 -- atomic recovery primitive. Repoints an
  // existing sessionKey at a different sessionId, clears `sessionFile` so the
  // derived path takes over, invalidates the in-process binding cache, and
  // broadcasts sessions.changed so the UI re-renders. Replaces the
  // SQL-edit + JSON-edit + pkill ritual that the heal-chat-history skill
  // used to document.
  "sessions.repoint": async ({ params, respond, context, client, isWebchatConnect }) => {
    if (!assertValidParams(params, validateSessionsRepointParams, "sessions.repoint", respond)) {
      return;
    }
    const p = params;
    const key = requireSessionKey(p.key, respond);
    if (!key) {
      return;
    }
    if (
      rejectReservedEngramSessionMutation({
        sessionKey: key,
        config: loadConfig(),
        respond,
      })
    ) {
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
    const newSessionId = p.sessionId.trim();
    if (!newSessionId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "sessionId required"));
      return;
    }

    const { cfg, target, storePath } = resolveGatewaySessionTargetFromKey(key);
    const existingEntry = loadSessionEntry(key).entry;
    if (
      rejectUnregisteredAgentSession({
        cfg,
        sessionKey: target.canonicalKey,
        action: "repoint",
        respond,
        entry: existingEntry,
        rawSessionKey: key,
      })
    ) {
      return;
    }
    const parsedAgent = parseAgentSessionKey(target.canonicalKey ?? key);
    const sessionAgentId = normalizeAgentId(parsedAgent?.agentId ?? resolveDefaultAgentId(cfg));

    const restoredArchive = p.restoreDeletedArchive
      ? restoreDeletedSessionTranscript({
          sessionId: newSessionId,
          storePath,
          agentId: sessionAgentId,
        })
      : undefined;

    // Unless explicitly skipped, the target JSONL must exist. Otherwise the
    // repoint would create a fresh Class 2 divergence (sessionKey points at a
    // missing transcript). skipExistenceCheck is for the rare case where the
    // operator has just renamed an archive into place and the FS may race.
    const candidates = resolveSessionTranscriptCandidates(newSessionId, storePath, undefined, sessionAgentId);
    const targetTranscriptPath = candidates.find((candidate) => {
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
    if (!p.skipExistenceCheck) {
      const exists = targetTranscriptPath !== undefined;
      if (!exists) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `target JSONL not found for sessionId=${newSessionId} (pass skipExistenceCheck=true to override)`,
          ),
        );
        return;
      }
    }
    const targetPlayerOneSessionVersion = readTranscriptPlayerOneSessionVersion(targetTranscriptPath);
    let targetTranscriptBytes = Number.MAX_SAFE_INTEGER;
    if (targetTranscriptPath) {
      try {
        targetTranscriptBytes = fs.statSync(targetTranscriptPath).size;
      } catch {
        // The target can disappear between discovery and adoption. Keep the
        // admission bound closed until a successful turn measures it.
      }
    }

    let previousSessionId: string | undefined;
    let previousParentKey: string | undefined;
    let entryAfter: SessionEntry | undefined;
    let created = false;
    let repointedConversationChanged = false;
    // Bounded, not whole-map (#735). Multi-key because of the migrate-and-prune;
    // the mutator itself only reads and writes the canonical entry.
    const applied = await updateSessionStoreKeys({
      storePath,
      caller: "gateway:sessions-rpc",
      sessionKeys: target.storeKeys,
      mutate: async (store) => {
        const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
          cfg,
          key,
          store,
        });
        const existing = store[primaryKey];
        if (!existing && !p.create) {
          return {
            ok: false,
            error: errorShape(ErrorCodes.INVALID_REQUEST, `sessionKey not in store: ${primaryKey}`),
          } as const;
        }
        // Race safety: if the caller asked to ADOPT (create:true) but a live
        // entry now exists with a DIFFERENT sessionId, refuse rather than
        // overwrite. This protects the case where a user opened the URL
        // between scan and adopt -- the runtime created a fresh entry with a
        // new sessionId, and our scanned sessionId is now stale. Without
        // this check we'd clobber the user's just-started chat.
        // old tracker #66 recovery safety.
        if (existing && p.create && existing.sessionId && existing.sessionId !== newSessionId) {
          return {
            ok: false,
            error: errorShape(
              ErrorCodes.INVALID_REQUEST,
              `entry_exists_with_different_sessionId: ${primaryKey} -> ${existing.sessionId} (refusing adopt to ${newSessionId})`,
            ),
          } as const;
        }
        if (!existing) {
          // create-on-missing path (old tracker #66 orphan recovery):
          // sessions.json has no entry for this key but the caller has an
          // existing JSONL it wants to adopt. Build a minimal entry; the
          // resolver will derive the transcript path from sessionId.
          created = true;
        }
        previousSessionId = existing?.sessionId;
        previousParentKey = leadKeyOf(existing) ?? undefined;
        const sourceTranscriptPath = existing
          ? resolveSessionTranscriptCandidates(
              existing.sessionId,
              storePath,
              existing.sessionFile,
              sessionAgentId,
            ).find((candidate) => {
              try {
                return fs.statSync(candidate).isFile();
              } catch {
                return false;
              }
            })
          : undefined;
        const effectiveTargetTranscriptPath = targetTranscriptPath ?? candidates[0];
        const transcriptIdentityChanged =
          existing !== undefined &&
          (sourceTranscriptPath === undefined ||
            effectiveTargetTranscriptPath === undefined ||
            // The conversation changed only if this is a different FILE. The
            // source path comes off the stored entry and the target from the
            // resolver, so one may carry an alias spelling or a link the other
            // does not; that is one transcript either way.
            !isSamePath(sourceTranscriptPath, effectiveTargetTranscriptPath));
        const conversationChanged = existing?.sessionId !== newSessionId || transcriptIdentityChanged;
        if (existing?.sessionTarget !== undefined) {
          const targetState = readSessionTarget({ sessionKey: primaryKey, entry: existing });
          if (targetState.status === "invalid") {
            sessionDeleteLog.warn(
              `evt=sessions_repoint_target_invalid session=${primaryKey} error=${targetState.error}`,
            );
            return {
              ok: false,
              error: errorShape(
                ErrorCodes.INVALID_REQUEST,
                "This chat's recorded run place can't be read; open a new chat.",
              ),
            } as const;
          }
          if (conversationChanged && targetState.status === "valid" && targetState.target.kind === "harness") {
            return {
              ok: false,
              error: errorShape(
                ErrorCodes.INVALID_REQUEST,
                "sessions.repoint cannot repoint a harness-bound session to a different transcript; adopt the transcript under a new session key instead.",
              ),
            } as const;
          }
        }
        repointedConversationChanged = conversationChanged;
        const transcriptUsage = !conversationChanged
          ? {}
          : createConservativeSessionTokenUsage(existing ?? {}, targetTranscriptBytes);
        const next: SessionEntry = {
          ...(conversationChanged ? resetSessionConversationAccounting(existing ?? {}) : existing),
          ...transcriptUsage,
          sessionId: newSessionId,
          updatedAt: Date.now(),
        };
        // The lead the request names is also where the chat now sits: a
        // reportsTo left from before would outrank it in `leadKeyOf`.
        if (typeof p.spawnedBy === "string" && p.spawnedBy.trim()) {
          next.spawnedBy = p.spawnedBy.trim();
          next.reportsTo = next.spawnedBy;
          delete next.parentSessionKey;
        } else if (typeof p.parentSessionKey === "string" && p.parentSessionKey.trim()) {
          next.parentSessionKey = p.parentSessionKey.trim();
          next.reportsTo = next.parentSessionKey;
          delete next.spawnedBy;
        }
        if (targetPlayerOneSessionVersion !== undefined) {
          next.playerOneSessionVersion = targetPlayerOneSessionVersion;
        } else {
          delete next.playerOneSessionVersion;
        }
        // Drop the redundant sessionFile field -- the resolver will derive from
        // sessionId on the next read. This is the single most common drift
        // vector from #66.
        delete next.sessionFile;
        if (conversationChanged) {
          // Cached context size was measured against the prior transcript.
          delete next.contextTokens;
        }
        store[primaryKey] = next;
        entryAfter = next;
        return { ok: true, entry: next } as const;
      },
    });
    if (!applied.ok) {
      respond(false, undefined, applied.error);
      return;
    }

    // Drop the binding cache so the next session-key lookup re-derives.
    clearSessionTranscriptKeyCache();
    if (repointedConversationChanged && previousSessionId) {
      dropIndexBestEffort(previousSessionId);
    }

    // The lead the request names, by the one rule (`leadKeyOf`).
    const restoredParentKey =
      leadKeyOf({
        spawnedBy: typeof p.spawnedBy === "string" ? p.spawnedBy : undefined,
        parentSessionKey: typeof p.parentSessionKey === "string" ? p.parentSessionKey : undefined,
      }) ?? undefined;
    const childKey = target.canonicalKey ?? key;
    if (repointedConversationChanged) {
      forgetSessionStickyAccounts(childKey);
    }
    const projectedTokens = resolveSessionProjectedInputTokens(entryAfter);
    const conversationChanged = created || repointedConversationChanged;
    updateChat(childKey, {
      sessionId: newSessionId,
      usageSchemaVersion: targetPlayerOneSessionVersion ?? 0,
      ...(conversationChanged ? createChatUsageResetPatch() : {}),
      lastTurnPromptTokens: projectedTokens, // secret-scan-ok -- numeric token projection
      contextProjectionSource: null,
      updatedAt: new Date().toISOString(),
    });
    if (previousParentKey && previousParentKey !== restoredParentKey) {
      const removed = await removeChildBacklink({
        parentKey: previousParentKey,
        childKeys: [key, childKey],
      });
      if (!removed) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "The previous parent chat link could not be removed."),
        );
        return;
      }
    }
    const linksVerified = await addChildBacklink({
      parentKey: restoredParentKey,
      childKey,
    });
    if (!linksVerified) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "The parent chat link could not be restored or verified."),
      );
      return;
    }

    respond(
      true,
      {
        ok: true,
        path: storePath,
        key: target.canonicalKey ?? key,
        previousSessionId,
        sessionId: newSessionId,
        created,
        restoredArchive,
        linksVerified,
        entry: entryAfter ? omitRawSessionTarget(entryAfter) : entryAfter,
      },
      undefined,
    );
    emitSessionsChanged(context, {
      sessionKey: target.canonicalKey,
      reason: created ? "adopt" : "repoint",
    });
  },
  // old tracker #66 -- clear the in-process binding cache without
  // restarting the runtime. SIGUSR1 doesn't clear it; only a full process
  // restart (which drops every WebSocket) does. Use after a manual edit to
  // sessions.json or when a session appears to be reading the wrong transcript.
  "sessions.reload": async ({ params, respond }) => {
    if (!assertValidParams(params, validateSessionsReloadParams, "sessions.reload", respond)) {
      return;
    }
    clearSessionTranscriptKeyCache();
    respond(
      true,
      {
        ok: true,
        clearedAt: Date.now(),
        cache: getSessionTranscriptKeyCacheStatus(),
      },
      undefined,
    );
  },
  // old tracker #66 -- inspect the binding cache (size, hit
  // rate, evictions) without restarting or grepping logs. Use to spot a
  // cache that's running hot (low hit rate = lots of churn) or filling up
  // (evictions > 0 means we've hit the cap and started rolling).
  "sessions.cache_status": async ({ params, respond }) => {
    if (!assertValidParams(params, validateSessionsCacheStatusParams, "sessions.cache_status", respond)) {
      return;
    }
    respond(true, { ok: true, cache: getSessionTranscriptKeyCacheStatus() }, undefined);
  },
  // The provider copy of what the model was handed for one session, switched on
  // by `sessions.patch { captureModelCopy: true }` and read back here. Before
  // this pair, nothing on a live install could answer that question without a
  // restart (the two env-gated captures) or a config write
  // (`diagnostics.cacheTrace`). See sessions/model-copy-capture.ts.
  "sessions.modelCopy.list": async ({ params, respond }) => {
    if (!assertValidParams(params, validateSessionsModelCopyListParams, "sessions.modelCopy.list", respond)) {
      return;
    }
    const target = resolveModelCopySession(params.key, respond);
    if (!target) {
      return;
    }
    respond(
      true,
      {
        ok: true,
        key: target.canonicalKey,
        sessionId: target.sessionId,
        capturing: target.capturing,
        entries: listModelCopyCaptures({
          agentId: target.agentId,
          sessionId: target.sessionId,
          ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
        }),
      },
      undefined,
    );
  },
  "sessions.modelCopy.read": async ({ params, respond }) => {
    if (!assertValidParams(params, validateSessionsModelCopyReadParams, "sessions.modelCopy.read", respond)) {
      return;
    }
    const target = resolveModelCopySession(params.key, respond);
    if (!target) {
      return;
    }
    const capture = readModelCopyCapture({
      agentId: target.agentId,
      sessionId: target.sessionId,
      file: params.file,
    });
    if (capture === undefined) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `no such capture: ${params.file}`));
      return;
    }
    respond(
      true,
      {
        ok: true,
        key: target.canonicalKey,
        sessionId: target.sessionId,
        file: params.file,
        capture,
      },
      undefined,
    );
  },
  // The scriptable fixture's own recording, read the way the model copy is read.
  // `player-one-test-harness` records every request it SERVES, so this pair answers
  // "what did the model actually get" with no capture flag to switch on first --
  // and answers "the harness is not enabled here" as its own state, which is a
  // different fact from "this session made no requests".
  "sessions.harnessRequests.list": async ({ params, respond }) => {
    if (
      !assertValidParams(params, validateSessionsHarnessRequestsListParams, "sessions.harnessRequests.list", respond)
    ) {
      return;
    }
    const key = requireSessionKey(params.key, respond);
    if (!key) {
      return;
    }
    const { enabled, entries } = listTestHarnessRequests({
      key,
      ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
    });
    respond(true, { ok: true, key, enabled, entries }, undefined);
  },
  "sessions.harnessRequests.read": async ({ params, respond }) => {
    if (
      !assertValidParams(params, validateSessionsHarnessRequestsReadParams, "sessions.harnessRequests.read", respond)
    ) {
      return;
    }
    const key = requireSessionKey(params.key, respond);
    if (!key) {
      return;
    }
    const { enabled, request } = readTestHarnessRequest({ key, id: params.id });
    if (!enabled) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "the player-one-test-harness provider is not enabled in this runtime"),
      );
      return;
    }
    if (request === undefined) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `no such harness request: ${params.id}`));
      return;
    }
    respond(true, { ok: true, key, enabled, request }, undefined);
  },
  "sessions.reset": async ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateSessionsResetParams, "sessions.reset", respond)) {
      return;
    }
    const p = params;
    const key = requireSessionKey(p.key, respond);
    if (!key) {
      return;
    }
    if (
      rejectReservedEngramSessionMutation({
        sessionKey: key,
        config: loadConfig(),
        respond,
      })
    ) {
      return;
    }
    const { cfg, target } = resolveGatewaySessionTargetFromKey(key);
    const loaded = loadSessionEntry(key);
    const existingEntry = loaded.entry;
    // A reset puts a damaged chat's limits back to their defaults, so only a signed-in administrator in the web
    // Control UI may ask for it, explicitly, and only for a fixed-address chat no new one can replace.
    const damagedChat = damagedChatOf(loaded);
    if (damagedChat) {
      if (damagedChat.replaceable || p.replaceDamagedSettings !== true) {
        respond(false, undefined, damagedChatRefusal(damagedChat));
        return;
      }
      if (client?.connect?.role !== "operator" || !isControlUiClientId(client?.connect?.client?.id)) {
        respond(
          false,
          undefined,
          damagedChatResetAuthRefusal(
            damagedChat,
            "Only a signed-in administrator in the Arc web page can reset a chat whose settings are damaged.",
          ),
        );
        return;
      }
      const resetAuth = verifySignedInAdminBrowser({ client });
      if (!resetAuth.ok) {
        respond(
          false,
          undefined,
          damagedChatResetAuthRefusal(
            damagedChat,
            resetAuth.code === "sign_in_required"
              ? resetAuth.message === NO_SIGN_IN_REVEAL_MESSAGE
                ? "This Arc has no sign-in set up, so this chat can't be reset here yet; set up sign-in as an administrator and try again."
                : "Sign in as an administrator in the Arc web page to reset a chat whose settings are damaged."
              : "Only a signed-in administrator in the Arc web page can reset a chat whose settings are damaged.",
          ),
        );
        return;
      }
    }
    if (
      rejectUnregisteredAgentSession({
        cfg,
        sessionKey: target.canonicalKey,
        action: "reset",
        respond,
        entry: existingEntry,
        rawSessionKey: key,
      })
    ) {
      return;
    }

    const reason = p.reason === "new" ? "new" : "reset";
    const result = await performGatewaySessionReset({
      key,
      reason,
      commandSource: "gateway:sessions.reset",
      ...(damagedChat ? { replaceDamagedRow: true } : {}),
    });
    if (!result.ok) {
      respond(false, undefined, result.error);
      return;
    }
    respond(true, { ok: true, key: result.key, entry: omitRawSessionTarget(result.entry) }, undefined);
    emitSessionsChanged(context, {
      sessionKey: result.key,
      reason,
    });
  },
  "sessions.delete": async ({ params, respond, client, isWebchatConnect, context }) => {
    const deleteStartedAt = Date.now();
    if (!assertValidParams(params, validateSessionsDeleteParams, "sessions.delete", respond)) {
      return;
    }
    const p = params;
    const key = requireSessionKey(p.key, respond);
    if (!key) {
      return;
    }
    if (
      rejectReservedEngramSessionMutation({
        sessionKey: key,
        config: loadConfig(),
        respond,
      })
    ) {
      return;
    }
    if (
      rejectWebchatSessionMutation({
        action: "delete",
        client,
        isWebchatConnect,
        respond,
      })
    ) {
      return;
    }

    const { cfg, target, storePath } = resolveGatewaySessionTargetFromKey(key);
    const mainKey = resolveMainSessionKey(cfg);
    if (target.canonicalKey === mainKey) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Cannot delete the main session (${mainKey}).`));
      return;
    }
    // UI cards (private-repo/1p/plans/ui-cards/): the chat's cards no longer match a
    // transcript that is about to go; they rebuild from it on the next read.
    markUiCardsSessionStale(target.canonicalKey);

    const purgeTranscript = p.purgeTranscript === true;
    const forceTrashGeneration = p.forceTrashGeneration === true;
    const deleteTranscript = purgeTranscript || (typeof p.deleteTranscript === "boolean" ? p.deleteTranscript : true);
    const internalDeleteKind = p.internalDeleteKind;
    if (p.trashEntityType && internalDeleteKind) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Typed Trash deletion cannot also claim an internal cleanup kind."),
      );
      return;
    }
    if (forceTrashGeneration && (!purgeTranscript || p.trashEntityType !== CHAT_TRASH_TYPE)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "forceTrashGeneration is only valid for permanent deletion from typed chat Trash.",
        ),
      );
      return;
    }
    if (internalDeleteKind === "ephemeral") {
      if (client?.internal?.allowEphemeralSessionDelete !== true) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Ephemeral session cleanup is available only to trusted gateway runtime callers.",
          ),
        );
        return;
      }
      if (purgeTranscript) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Ephemeral cleanup cannot permanently purge transcripts; use typed Trash deletion.",
          ),
        );
        return;
      }
    }
    if (!p.trashEntityType && !internalDeleteKind) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          purgeTranscript
            ? "Permanent chat deletion requires a typed Trash item."
            : "Direct session deletion is internal-only; move the complete chat tree to Trash.",
        ),
      );
      return;
    }
    if (internalDeleteKind === "stale_absent" && !purgeTranscript) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "stale_absent cleanup requires verified permanent transcript absence."),
      );
      return;
    }

    let sessionLookup: ReturnType<typeof loadSessionEntry>;
    try {
      sessionLookup = loadSessionEntry(key);
    } catch (error) {
      respond(
        false,
        undefined,
        purgeTranscript
          ? permanentChatDeleteUnverifiedError(
              "session_store_read_unverified",
              `The session store could not be read safely: ${error instanceof Error ? error.message : String(error)}`,
            )
          : errorShape(
              ErrorCodes.UNAVAILABLE,
              `The session store could not be read: ${error instanceof Error ? error.message : String(error)}`,
            ),
      );
      return;
    }
    const { entry, legacyKey, canonicalKey } = sessionLookup;
    const requestedSessionId = typeof p.sessionId === "string" ? p.sessionId.trim() : undefined;
    if (p.trashEntityType && !purgeTranscript) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "trashEntityType is only valid for permanent transcript deletion."),
      );
      return;
    }
    if (purgeTranscript && !requestedSessionId) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "A sessionId is required to verify permanent transcript deletion."),
      );
      return;
    }
    const sessionId = purgeTranscript ? requestedSessionId : (entry?.sessionId ?? requestedSessionId);
    const verifyStaleAbsence = (stage: string): boolean => {
      if (internalDeleteKind !== "stale_absent" || !requestedSessionId) {
        return true;
      }
      try {
        assertStaleChatTranscriptAbsent({
          sessionKey: canonicalKey,
          sessionId: requestedSessionId,
          agentId: target.agentId,
          storePath,
          sessionFile: entry?.sessionFile,
          parentKey: p.parentKey,
          entry,
        });
        return true;
      } catch (error) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "stale_absent_transcript_unverified",
            `Stale chat cleanup stopped ${stage}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return false;
      }
    };
    if (!verifyStaleAbsence("before runtime cleanup")) {
      return;
    }

    let permanentPlan: PermanentChatDeletePlan | null = null;
    let preserveCurrentGeneration = false;
    let initialTrashSnapshot = "";
    if (purgeTranscript && requestedSessionId) {
      let loaded: ReturnType<typeof loadPermanentChatDeletePlan>;
      try {
        loaded = loadPermanentChatDeletePlan({
          requestedSessionKey: key,
          canonicalSessionKey: canonicalKey,
          requestedSessionId,
          targetAgentId: target.agentId,
          requestedParentKey: p.parentKey,
          entry,
          requireTrashItem: p.trashEntityType === CHAT_TRASH_TYPE,
          forceTrashGeneration,
        });
      } catch (error) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "trash_database_unverified",
            `Trash identity could not be read safely: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      if (!loaded.result.ok) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(loaded.result.code, loaded.result.message, {
            expected: loaded.result.expected,
            actual: loaded.result.actual,
          }),
        );
        return;
      }
      if (loaded.unpurgedChildTrashCount > 0) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "trash_children_remain",
            `Linked child chats must be permanently deleted first (${loaded.unpurgedChildTrashCount} still have unverified transcript data).`,
          ),
        );
        return;
      }
      permanentPlan = loaded.result.plan;
      preserveCurrentGeneration = permanentPlan.preserveCurrentGeneration;
      if (internalDeleteKind === "stale_absent" && permanentPlan.mode !== "legacy") {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "stale_absent_trash_conflict",
            "The chat is in Trash and must use the typed permanent-delete route.",
          ),
        );
        return;
      }
      initialTrashSnapshot = permanentPlan.snapshot ? JSON.stringify(permanentPlan.snapshot) : "";

      if (permanentPlan.runtimeState !== "different_generation") {
        let linkedChildren: string[] | null = null;
        try {
          linkedChildren = loadPermanentDeleteLinkedChildren(key, {
            omitAbsentChildren: forceTrashGeneration,
          });
        } catch (error) {
          if (!forceTrashGeneration) {
            respond(
              false,
              undefined,
              permanentChatDeleteUnverifiedError(
                "child_session_read_unverified",
                `Linked child chats could not be checked safely: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
            return;
          }
        }
        if (linkedChildren && linkedChildren.length > 0) {
          respond(
            false,
            undefined,
            permanentChatDeleteUnverifiedError(
              "live_children_remain",
              `Linked child chats must be permanently deleted first: ${linkedChildren.join(", ")}`,
            ),
          );
          return;
        }
      }
    }

    const shouldCleanRuntime = !forceTrashGeneration || permanentPlan?.runtimeState === "present";
    if (shouldCleanRuntime) {
      let mutationCleanupError: Awaited<ReturnType<typeof cleanupSessionBeforeMutation>>;
      try {
        mutationCleanupError = await cleanupSessionBeforeMutation({
          cfg,
          key,
          target,
          entry,
          legacyKey,
          canonicalKey,
          reason: "session-delete",
        });
      } catch (error) {
        respond(
          false,
          undefined,
          purgeTranscript
            ? permanentChatDeleteUnverifiedError(
                "runtime_cleanup_unverified",
                `The live session could not be stopped safely: ${error instanceof Error ? error.message : String(error)}`,
              )
            : errorShape(
                ErrorCodes.UNAVAILABLE,
                `The live session could not be stopped: ${error instanceof Error ? error.message : String(error)}`,
              ),
        );
        return;
      }
      if (mutationCleanupError) {
        respond(false, undefined, mutationCleanupError);
        return;
      }
    }

    if (purgeTranscript && requestedSessionId && permanentPlan) {
      let loaded: ReturnType<typeof loadPermanentChatDeletePlan>;
      try {
        const refreshed = loadSessionEntry(key);
        loaded = loadPermanentChatDeletePlan({
          requestedSessionKey: key,
          canonicalSessionKey: refreshed.canonicalKey,
          requestedSessionId,
          targetAgentId: target.agentId,
          requestedParentKey: p.parentKey,
          entry: refreshed.entry,
          requireTrashItem: p.trashEntityType === CHAT_TRASH_TYPE || permanentPlan.mode === "trash",
          forceTrashGeneration,
        });
      } catch (error) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "trash_database_unverified",
            `Trash identity could not be rechecked safely: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      if (!loaded.result.ok) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(loaded.result.code, loaded.result.message, {
            expected: loaded.result.expected,
            actual: loaded.result.actual,
          }),
        );
        return;
      }
      if (initialTrashSnapshot && JSON.stringify(loaded.result.plan.snapshot) !== initialTrashSnapshot) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "trash_snapshot_changed",
            "The immutable Trash snapshot changed during deletion; no transcript files were removed.",
          ),
        );
        return;
      }
      if (loaded.unpurgedChildTrashCount > 0) {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "trash_children_remain",
            `Linked child chats must be permanently deleted first (${loaded.unpurgedChildTrashCount} still have unverified transcript data).`,
          ),
        );
        return;
      }
      permanentPlan = loaded.result.plan;
      preserveCurrentGeneration ||= permanentPlan.preserveCurrentGeneration;
      if (internalDeleteKind === "stale_absent" && permanentPlan.mode !== "legacy") {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "stale_absent_trash_conflict",
            "The chat entered Trash during cleanup; use the typed permanent-delete route.",
          ),
        );
        return;
      }

      if (permanentPlan.runtimeState !== "different_generation") {
        let linkedChildren: string[] | null = null;
        try {
          linkedChildren = loadPermanentDeleteLinkedChildren(key, {
            omitAbsentChildren: forceTrashGeneration,
          });
        } catch (error) {
          if (!forceTrashGeneration) {
            respond(
              false,
              undefined,
              permanentChatDeleteUnverifiedError(
                "child_session_read_unverified",
                `Linked child chats could not be rechecked safely: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
            return;
          }
        }
        if (linkedChildren && linkedChildren.length > 0) {
          respond(
            false,
            undefined,
            permanentChatDeleteUnverifiedError(
              "live_children_remain",
              `Linked child chats must be permanently deleted first: ${linkedChildren.join(", ")}`,
            ),
          );
          return;
        }
      }
    }

    if (!verifyStaleAbsence("before the session-store delete")) {
      return;
    }
    let storeMutation: SessionStoreDeleteResult = {
      deleted: false,
      identityMismatch: null,
    };
    if (permanentPlan?.runtimeState !== "different_generation") {
      try {
        storeMutation = await deleteSessionStoreEntry({
          cfg,
          key,
          storePath,
          expectedSessionId: purgeTranscript && permanentPlan ? permanentPlan.currentSessionId : undefined,
        });
      } catch (error) {
        respond(
          false,
          undefined,
          purgeTranscript
            ? permanentChatDeleteUnverifiedError(
                "session_store_delete_unverified",
                `The session store could not be updated safely: ${error instanceof Error ? error.message : String(error)}`,
              )
            : errorShape(
                ErrorCodes.UNAVAILABLE,
                `The session store could not be updated: ${error instanceof Error ? error.message : String(error)}`,
              ),
        );
        return;
      }
    }
    if (storeMutation.identityMismatch) {
      if (forceTrashGeneration) {
        preserveCurrentGeneration = true;
      } else {
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "runtime_generation_changed",
            `The live session generation changed from ${storeMutation.identityMismatch.expected} to ${storeMutation.identityMismatch.actual}; permanent deletion was refused.`,
            { storeKey: storeMutation.identityMismatch.storeKey },
          ),
        );
        return;
      }
    }
    const deleted = storeMutation.deleted;
    let remainingStoreEntries: Array<{ storeKey: string; sessionId: string }>;
    try {
      remainingStoreEntries = target.storeKeys.flatMap((storeKey) => {
        const remaining = SessionStore.get(storePath, storeKey);
        return remaining ? [{ storeKey, sessionId: remaining.sessionId?.trim() || "missing" }] : [];
      });
    } catch (error) {
      if (deleted) {
        emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
      }
      respond(
        false,
        undefined,
        purgeTranscript
          ? permanentChatDeleteUnverifiedError(
              "session_store_delete_unverified",
              `Session store absence could not be checked safely: ${error instanceof Error ? error.message : String(error)}`,
            )
          : errorShape(
              ErrorCodes.UNAVAILABLE,
              `Session store deletion could not be checked: ${error instanceof Error ? error.message : String(error)}`,
            ),
      );
      return;
    }
    const capturedSessionId = permanentPlan?.currentSessionId;
    const capturedStoreKeys = capturedSessionId
      ? remainingStoreEntries
          .filter((remaining) => remaining.sessionId === capturedSessionId)
          .map((remaining) => remaining.storeKey)
      : [];
    const unverifiedStoreKeys = preserveCurrentGeneration
      ? capturedStoreKeys
      : remainingStoreEntries.map((remaining) => remaining.storeKey);
    if (purgeTranscript && unverifiedStoreKeys.length > 0) {
      if (deleted) {
        emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
      }
      respond(
        false,
        undefined,
        permanentChatDeleteUnverifiedError(
          "session_store_delete_unverified",
          `The captured Trash generation is still bound in the session store for: ${unverifiedStoreKeys.join(", ")}`,
        ),
      );
      return;
    }
    if ((deleted || purgeTranscript) && !preserveCurrentGeneration) {
      try {
        const db = getPlayerOneDb();
        for (const sk of new Set([target.canonicalKey, key, ...target.storeKeys].filter(Boolean))) {
          dropParkedGiveUpRowsForSession(db, sk);
        }
      } catch (err) {
        sessionDeleteLog.warn(`evt=drop_parked_give_up_failed key=${target.canonicalKey ?? key} error=${String(err)}`);
      }
    }

    const archived =
      deleted && deleteTranscript && !purgeTranscript
        ? archiveSessionTranscriptsForSession({
            sessionId,
            storePath,
            sessionFile: entry?.sessionFile,
            agentId: target.agentId,
            reason: "deleted",
          })
        : [];
    if (deleted && !purgeTranscript) {
      dropIndexBestEffort(sessionId);
    }
    if (deleted && !purgeTranscript) {
      const emitLifecycleHooks = p.emitLifecycleHooks !== false;
      await emitSessionUnboundLifecycleEvent({
        targetSessionKey: target.canonicalKey ?? key,
        reason: "session-delete",
        emitHooks: emitLifecycleHooks,
      });
    }
    if (deleted && !purgeTranscript) {
      // Model Router: the chat's per-session route + any activation die with
      // the session.
      await deleteSessionRoutingRows(target.canonicalKey ?? key);
    }
    if (deleted && entry?.participants?.length) {
      // A remote party's contact, filed for this chat and never touched, goes
      // with its last conversation. Read from the entry as it was before the
      // delete; best effort, and never in the way of the delete.
      await releaseA2aConversationContacts({
        sessionKey: target.canonicalKey ?? key,
        participants: entry.participants,
      });
    }
    if (deleted) {
      // Shares bound to a chat deleted for good end with it (private-repo/1p/shared-
      // documents finding 25): an owned share ends, a joined one is left and
      // its owner told. Best effort, and never in the way of the delete.
      await endSharesForDeletedChat(target.canonicalKey ?? key).catch(() => 0);
    }
    if (deleted) {
      // The seat keys made for its seats end with it, as with a halt; the
      // delete's runtime cleanup above has ended its harness. Never throws.
      await endSeatKeysOfSession(target.canonicalKey ?? key, "session-gone");
      for (const sessionKey of new Set([target.canonicalKey, key].filter((k): k is string => Boolean(k)))) {
        cancelSessionRunNotices(sessionKey, "run_terminated");
        await releaseHeldOperatorRequestsForSession(sessionKey, undefined, {
          onlyIfStoreOpen: true,
        }).catch((error) => {
          sessionDeleteLog.warn(
            `failed to release held operator requests for deleted session ${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
    if (deleted && internalDeleteKind === "ephemeral") {
      // A chat that never ran leaves only its catalogue row, which its spawn
      // wrote with the chat's name and project before the start was refused:
      // left, it read as a child whose transcript had gone missing and kept its
      // starting chat out of Trash (#166). A row that binds a generation stays.
      // Last, so nothing above writes the row again.
      try {
        removeNeverRunChat(target.canonicalKey ?? key);
      } catch (error) {
        sessionDeleteLog.warn(
          `the catalogue row of never-run chat ${target.canonicalKey ?? key} was kept: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    let purged: string[] = [];
    let purgedGenerationIds: readonly string[] = [];
    let historyIndexesDropped: readonly string[] = [];
    if (purgeTranscript && requestedSessionId && permanentPlan) {
      let loaded: ReturnType<typeof loadPermanentChatDeletePlan>;
      try {
        const afterStore = loadSessionEntry(key);
        loaded = loadPermanentChatDeletePlan({
          requestedSessionKey: key,
          canonicalSessionKey: afterStore.canonicalKey,
          requestedSessionId,
          targetAgentId: target.agentId,
          requestedParentKey: p.parentKey,
          entry: afterStore.entry,
          requireTrashItem: p.trashEntityType === CHAT_TRASH_TYPE || permanentPlan.mode === "trash",
          forceTrashGeneration,
        });
      } catch (error) {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "trash_database_unverified",
            `Session was removed from the store, but Trash identity could not be rechecked safely: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      if (!loaded.result.ok || loaded.unpurgedChildTrashCount > 0) {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            loaded.result.ok ? "trash_children_remain" : loaded.result.code,
            loaded.result.ok
              ? `Session was removed from the store, but ${loaded.unpurgedChildTrashCount} linked child chat(s) still have unverified transcript data.`
              : `Session was removed from the store, but ${loaded.result.message}`,
            loaded.result.ok
              ? undefined
              : {
                  expected: loaded.result.expected,
                  actual: loaded.result.actual,
                },
          ),
        );
        return;
      }
      if (initialTrashSnapshot && JSON.stringify(loaded.result.plan.snapshot) !== initialTrashSnapshot) {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "trash_snapshot_changed",
            "Session was removed from the store, but the Trash snapshot changed before transcript purge.",
          ),
        );
        return;
      }
      permanentPlan = loaded.result.plan;
      preserveCurrentGeneration ||= permanentPlan.preserveCurrentGeneration;
      if (permanentPlan.runtimeState === "present") {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "captured_generation_rebound",
            "The captured Trash generation returned to the session store before transcript deletion, so deletion stopped safely.",
          ),
        );
        return;
      }
      if (internalDeleteKind === "stale_absent" && permanentPlan.mode !== "legacy") {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "stale_absent_trash_conflict",
            "The chat entered Trash before transcript finalisation; use the typed permanent-delete route.",
          ),
        );
        return;
      }
      if (deleted && !preserveCurrentGeneration) {
        const emitLifecycleHooks = p.emitLifecycleHooks !== false;
        try {
          await emitSessionUnboundLifecycleEvent({
            targetSessionKey: target.canonicalKey ?? key,
            reason: "session-delete",
            emitHooks: emitLifecycleHooks,
          });
        } catch (error) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
          respond(
            false,
            undefined,
            permanentChatDeleteUnverifiedError(
              "lifecycle_cleanup_unverified",
              `The session store was cleared, but lifecycle cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          return;
        }
      }
      if (!verifyStaleAbsence("before transcript finalisation")) {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        return;
      }
      const transcriptPurge = purgePermanentChatDeleteTranscripts({
        plan: permanentPlan,
        storePath,
        sessionFile: entry?.sessionFile,
      });
      purged = [...transcriptPurge.purged];
      purgedGenerationIds = transcriptPurge.purgedGenerationIds;
      if (!transcriptPurge.ok) {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            transcriptPurge.code,
            `Session was removed from the store, but permanent transcript deletion is unverified: ${transcriptPurge.message}`,
            {
              purgedGenerationIds: transcriptPurge.purgedGenerationIds,
              remainingPathCount: transcriptPurge.remainingPaths?.length ?? 0,
              probeErrorCount: transcriptPurge.probeErrors?.length ?? 0,
            },
          ),
        );
        return;
      }
      historyIndexesDropped = transcriptPurge.historyIndexesDropped;
      if (!preserveCurrentGeneration) {
        // Permanent retries may begin after the store row has already gone.
        try {
          await deleteSessionRoutingRows(target.canonicalKey ?? key);
        } catch (error) {
          if (deleted) {
            emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
          }
          respond(
            false,
            undefined,
            permanentChatDeleteUnverifiedError(
              "session_routing_delete_unverified",
              `Transcript files were purged, but session routing cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          return;
        }
      }
    }

    let linksVerified = true;
    if (purgeTranscript && !preserveCurrentGeneration) {
      const childKeys = [...new Set([key, target.canonicalKey, legacyKey ?? "", canonicalKey ?? ""].filter(Boolean))];
      try {
        for (const childKey of childKeys) {
          purgeSubagentRunsForSession(childKey);
        }
      } catch (error) {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "subagent_registry_delete_unverified",
            `Transcript files were purged, but linked subagent cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      try {
        const parentKeys = [
          permanentPlan?.parent?.key,
          entry?.reportsTo,
          entry?.spawnedBy,
          entry?.parentSessionKey,
          p.parentKey,
        ];
        // A detached session's place is no key, so there is no list to take it off.
        const keys = parentKeys
          .map((value) => value?.trim())
          .filter((value): value is string => Boolean(value) && !isTopLevelMarker(value));
        for (const parentKey of new Set(keys)) {
          linksVerified = (await removeChildBacklink({ parentKey, childKeys })) && linksVerified;
        }
      } catch (error) {
        linksVerified = false;
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "parent_link_delete_unverified",
            `Session data was purged, but its parent child-link could not be updated safely: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      if (!linksVerified) {
        if (deleted) {
          emitSessionDeleteChangedBestEffort(context, target.canonicalKey);
        }
        respond(
          false,
          undefined,
          permanentChatDeleteUnverifiedError(
            "parent_link_delete_unverified",
            "Session data was purged, but its parent child-link could not be removed or verified.",
          ),
        );
        return;
      }
    }

    if ((purgeTranscript && !preserveCurrentGeneration) || (deleted && !purgeTranscript)) {
      // A jailed agent's chat takes its own folders with it: its uploads, their
      // transcripts and the sets paired instances sent it
      // (`agents/sandbox/chat-upload-cleanup.ts`). A move to Trash never comes
      // here, and a Trash generation purged while the chat lives on keeps them.
      // Best effort, and never in the way of the delete.
      const chatKeys = [key, target.canonicalKey ?? "", canonicalKey ?? "", legacyKey ?? ""];
      await deleteJailedChatUploads({
        cfg,
        agentId: target.agentId,
        sessionKeys: chatKeys,
        // A visitor's next message can bring the key back meanwhile: then its
        // files stay with the new chat (asked again in the folders' turn).
        deletedAt: deleteStartedAt,
        isLiveAgain: () => chatKeys.some((chatKey) => chatKey !== "" && loadSessionEntry(chatKey).entry !== undefined),
      });
    }

    respond(
      true,
      {
        ok: true,
        key: target.canonicalKey,
        deleted,
        archived,
        purged,
        storeVerified: unverifiedStoreKeys.length === 0,
        purgeVerified: purgeTranscript,
        linksVerified,
        ...(purgeTranscript
          ? {
              purgeOutcome: purged.length > 0 ? "deleted" : "already_absent",
              purgedGenerationIds,
              historyIndexesDropped,
              trashSnapshotVersion: permanentPlan?.snapshot?.version,
              preservedCurrentGeneration: preserveCurrentGeneration,
            }
          : {}),
      },
      undefined,
    );
    if (deleted) {
      emitSessionsChanged(context, {
        sessionKey: target.canonicalKey,
        reason: "delete",
      });
    }
  },
  "sessions.get": async ({ params, respond, client }) => {
    const p = params;
    const key = requireSessionKey(p.key ?? p.sessionKey, respond, p.key === undefined ? "sessionKey" : "key");
    if (!key) {
      return;
    }
    const limit = typeof p.limit === "number" && Number.isFinite(p.limit) ? Math.max(1, Math.floor(p.limit)) : 200;

    const { target, storePath } = resolveGatewaySessionTargetFromKey(key);
    const entry = target.storeKeys.map((k) => SessionStore.get(storePath, k)).find(Boolean);
    if (!entry?.sessionId) {
      respond(true, { messages: [] }, undefined);
      return;
    }
    const messages = filterMessagesForClient(
      await readSessionMessagesAsync(entry.sessionId, storePath, entry.sessionFile, { limit }),
      client,
    );
    respond(true, { messages }, undefined);
  },
  "session_group.get": async ({ params, respond }) => {
    if (!assertValidParams(params, validateSessionGroupGetParams, "session_group.get", respond)) {
      return;
    }
    const p = params;
    const key = requireSessionKey(p.key, respond);
    if (!key) {
      return;
    }
    const startedAt = Date.now();
    let progress: SessionGroupTraversalProgress = {
      phase: "initial",
      members: 0,
    };
    const slowLog = setTimeout(() => {
      sessionGroupLog.warn("session_group.get still running", {
        sessionKey: key,
        elapsedMs: Date.now() - startedAt,
        ...progress,
      });
    }, 1_000);
    slowLog.unref?.();
    try {
      const group = await loadSessionGroupCooperatively(key, {
        includeTrashed: p.includeTrashed === true,
        timeoutMs: 10_000,
        onProgress: (nextProgress) => {
          progress = nextProgress;
        },
      });
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= 500) {
        sessionGroupLog.warn("session_group.get completed slowly", {
          sessionKey: key,
          elapsedMs,
          members: group?.members.length ?? 0,
          phase: "complete",
        });
      }
      respond(true, group ?? { rootKey: key, activeKey: key, members: [] }, undefined);
    } catch (error) {
      sessionGroupLog.warn("session_group.get failed", {
        sessionKey: key,
        elapsedMs: Date.now() - startedAt,
        ...progress,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      clearTimeout(slowLog);
    }
  },
};
