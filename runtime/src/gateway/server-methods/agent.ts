import { randomUUID } from "node:crypto";
import { isA2aHostedChat } from "../../a2a/conversation/admission.js";
import { a2aHostedCrossing } from "../../a2a/conversation/hosted-turn.js";
import { describeA2aExecutionRefusal, resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import { openHarnessAgentChat } from "../../agents/agent-harness/open-chat.js";
import { parseRequestedRunOn } from "../../agents/agent-harness/session-target-decision.js";
import { isRegisteredAgentId, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { isAuthorizedAcpSession } from "../../agents/harness-permissions/index.js";
import type { AgentInternalEvent } from "../../agents/internal-events.js";
import {
  formatTerminalModelFailureForUser,
  isModelFallbackFailureError,
  resolveCooldownWaitResetAt,
  serializeTerminalModelFailure,
} from "../../agents/model-fallback-failure.js";
import { readQueuedRun } from "../../agents/pi-embedded-runner/queued-runs.js";
import { isEmbeddedPiRunActive } from "../../agents/pi-embedded-runner/runs.js";
import { markGatewayEntry } from "../../agents/pi-embedded-runner/turn-timing.js";
import {
  connectionCarriesOwnerAuthority,
  resolveSessionOwnerAuthority,
  senderIsMcpHarness,
  shouldStampSessionOwnerAuthority,
  type SessionOwnerAuthority,
  type SessionOwnerAuthorityConnection,
} from "../../agents/session-owner-authority.js";
import {
  normalizeSpawnedRunMetadata,
  resolveIngressWorkspaceOverrideForSpawnedRun,
} from "../../agents/spawned-context.js";
import { getSubagentRunByChildSessionKey } from "../../agents/subagent-registry.js";
import { resolveRunWorkspaceDir } from "../../agents/workspace-run.js";
import { appIsTheOperator, appProvenanceMayCommand, appSenderFields } from "../../apps/permissions/index.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { sessionIndexGetSessionId, sessionIndexOnStart } from "../../chat-catalog/session-index.js";
import { recordExternalUserActivity } from "../../chat-catalog/store.js";
import { agentCommandFromIngress } from "../../commands/agent.js";
import { loadConfig } from "../../config/config.js";
import {
  mergeSessionEntry,
  resolveAgentIdFromSessionKey,
  resolveExplicitAgentSessionKey,
  resolveAgentMainSessionKey,
  type SessionEntry,
  updateSessionStoreKeys,
} from "../../config/sessions.js";
import { preflightEngramRunAdmission } from "../../engram/admission.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { emitAgentEvent, onAgentEvent, registerAgentRunContext } from "../../infra/agent-events.js";
import { resolveAgentDeliveryPlan, resolveAgentOutboundTarget } from "../../infra/outbound/agent-delivery.js";
import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.js";
import { checkGovernor, getResourceGovernorStatus } from "../../infra/resource-governor.js";
import { runErrorCode } from "../../infra/run-error-code.js";
import { traceChat } from "../../logging/chat-trace.js";
import { RECORDING_TRANSCRIPTION_FAILED } from "../../media-understanding/recording-transcription-messages.js";
import { CANCELLED_TURN_MESSAGE, isCommandLaneCancelled } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { hasSessionProjectAssignment, setSessionProjectId } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { resolveInboundSessionProjectId } from "../../routing/bindings.js";
import {
  classifySessionKeyShape,
  isAcpSessionKey,
  isValidAgentId,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { defaultRuntime } from "../../runtime.js";
import { harnessSubagentSendRefusal } from "../../sessions/harness-subagent.js";
import {
  clientStatedProvenanceRefusal,
  HARNESS_DRIVER_NOT_STATED,
  INTER_SESSION_NOT_STATED,
  inputProvenanceAllowsCommands,
  normalizeInputProvenance,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import { placeJailedChatWebUploads } from "../../sessions/jailed-chat-web-uploads.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { loadSessionMetaPoint } from "../../sessions/session-files.js";
import { harnessModeOf } from "../../sessions/session-kind.js";
import { readLeadEntryFromStore } from "../../sessions/session-lineage-stamp.js";
import { lineageFromEntry } from "../../sessions/session-lineage.js";
import { announceSessionSettingsChange, type SessionSettingsDelta } from "../../sessions/settings-change.js";
import { pinStartSkills, readStartSkills } from "../../sessions/start-skills.js";
import type { InputSystemEntry } from "../../sessions/system-entry.js";
import { normalizeTeamChatRunContext, type TeamChatRunContext } from "../../sessions/team-chat.js";
import { SCHEDULED_JOB_MAKERS_NOT_STATED } from "../../sessions/turn-scheduled-jobs.js";
import {
  isPrimaryOwnerClient,
  recordOperatorParticipation,
  shouldRecordAgentParticipation,
} from "../../sidebar/operator-participation.js";
import { acceptUiResponseAtDoor, type UiResponseAcceptance, uiResponseRefusalError } from "../../ui-cards/index.js";
import { normalizeSessionDeliveryFields } from "../../utils/delivery-context.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isChatUiClient,
  isDeliverableMessageChannel,
  isGatewayMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { markAcceptPending, clearAcceptPending } from "../accept-pending.js";
import { isGatewayRestartRecoveryRunSuperseded } from "../active-runs.js";
import { resolveAssistantIdentity } from "../assistant-identity.js";
import { classifyToolsLoadContinuation } from "../auto-continuation.js";
import { parseMessageWithAttachments } from "../chat-attachments.js";
import { persistChatRequestFailureInSessionLane } from "../chat-request-failure.js";
import { getGatewayComposerQueueService, hasPendingComposerQueueOrPaused } from "../composer-queue-runtime.js";
import { resolveAssistantAvatarUrl } from "../control-ui-shared.js";
import { FALLBACK_AGENT_ID } from "../http-utils.js";
import {
  appendInlineUserTurnRejectionSystemEntry,
  buildInlineUserTurnRejectionDetails,
  formatInlineUserTurnRejection,
  getInlineUserTurnRejection,
} from "../inline-user-turn-limit.js";
import { isMcpOwnerDelegationLive } from "../mcp-owner-delegation.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import {
  buildPlatformCallerSessionKey,
  checkPlatformCallerSessionAccess,
  consumePlatformCallerAgentTurnBudget,
  isPlatformCallerClient,
  peekPlatformCallerAgentTurnBudget,
  platformCallerManageWsError,
  platformCallerProvenanceMayCommand,
  platformCallerRateLimitWsError,
  platformCallerSenderFields,
} from "../platform-caller.js";
import { GATEWAY_CLIENT_CAPS, GATEWAY_CLIENT_IDS, hasGatewayClientCap } from "../protocol/client-info.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  type SessionsPatchParams,
  validateAgentIdentityParams,
  validateAgentParams,
  validateAgentWaitParams,
} from "../protocol/index.js";
import { reactivateCompletedSubagentSession } from "../session-subagent-reactivation.js";
import {
  canonicalizeSpawnedByForAgent,
  loadGatewaySessionRow,
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
} from "../session-utils.js";
import { applySessionsPatchToStore, type SessionPatchModelRefusal } from "../sessions-patch.js";
import { appendModelFitRefusalSystemEntry } from "../system-entry.js";
import { formatForLog } from "../ws-log.js";
import { transcribeAudioAttachments, webchatTranscribableAttachments } from "./agent-audio-transcription.js";
import { waitForAgentJob } from "./agent-job.js";
import { agentRequestJoinsRunningTurn } from "./agent-joins-running-turn.js";
import { injectTimestamp, timestampOptsFromConfig } from "./agent-timestamp.js";
import {
  readTerminalSnapshotFromGatewayDedupe,
  setGatewayDedupeEntry,
  type AgentWaitTerminalSnapshot,
  waitForTerminalGatewayDedupe,
} from "./agent-wait-dedupe.js";
import { normalizeRpcAttachmentsToChatAttachments } from "./attachment-normalize.js";
import { enqueueComposerQueueMessage } from "./chat-queue.js";
import { chatHandlers } from "./chat.js";
import {
  duplicateMessageIdErrorShape,
  findDuplicateClientMessageId,
  recordAcceptedClientMessageIds,
  resolveIdempotencyTranscriptPath,
} from "./client-message-idempotency.js";
import { mayPickSessionPool } from "./pool-override-caller.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { resolveDictationTurnUseContext } from "./voice-dictation.js";

function resolveSenderIsOwnerFromClient(client: GatewayRequestHandlerOptions["client"]): boolean {
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE);
}

function resolveAllowModelOverrideFromClient(client: GatewayRequestHandlerOptions["client"]): boolean {
  return resolveSenderIsOwnerFromClient(client) || client?.internal?.allowModelOverride === true;
}

function resolveAllowInternalSystemEntryFromClient(client: GatewayRequestHandlerOptions["client"]): boolean {
  return client?.internal?.allowInternalSystemEntry === true;
}

/**
 * Only the runtime's own durable session-input dispatch is given this
 * permission (`gateway/server-plugins.ts`); a nested in-process dispatch from
 * inside such a turn can inherit it. So it also says a request is one of that
 * queue's rows, or was made inside one.
 */
function resolveAllowRemoteAuthorFromClient(client: GatewayRequestHandlerOptions["client"]): boolean {
  return client?.internal?.allowRemoteAuthorAttribution === true;
}

/** Only the runtime states where a message came from: its backend connection, its queue, its plugin runtime. */
function resolveAllowMessageOriginFromClient(client: GatewayRequestHandlerOptions["client"]): boolean {
  return client?.internal?.allowMessageOrigin === true || client?.internal?.allowRemoteAuthorAttribution === true;
}

/**
 * Name a chat's generation in its catalogue row as a turn starts, when the row
 * does not name one yet.
 *
 * The channel door gets this from `session_start` (`initSessionState`), whose
 * hook writes the session id into the row. This door fires no `session_start`,
 * so a row stayed unbound until the turn's first `llm_output` self-healed it,
 * and for that whole window `trash.move` found the catalogue naming no
 * generation while the session store named one and refused the chat as
 * `trash_chat_session_id_missing`. That was a brand-new chat's first turn
 * (#839), and it was every chat a spawn creates with `sessions.patch` before
 * its first turn here: a helper's row stayed unbound for its first turn, and
 * an ACP child's never healed at all, because its turns run in the harness
 * rather than the embedded runner and fire no `llm_output`, which left it and
 * the chat that spawned it undeletable (#861). Written the way
 * `chat.appendMessage` and a Fast voice call (#835) write it, behind the
 * hook's own guard: only the generation the store still names, so a reset
 * that raced this send is never overwritten by it. A row that already names a
 * generation is left alone. Best effort, as the hook is.
 */
function recordChatGeneration(params: {
  sessionKey: string;
  agentId: string;
  sessionId: string;
  playerOneSessionVersion?: number;
  warn: (message: string) => void;
}): void {
  try {
    if (sessionIndexGetSessionId(params.sessionKey)) {
      return;
    }
    const current = loadSessionMetaPoint(params.sessionKey, params.agentId);
    if (current?.sessionId !== params.sessionId) {
      return;
    }
    sessionIndexOnStart({
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      agentId: params.agentId,
      playerOneSessionVersion: params.playerOneSessionVersion,
      lineage: lineageFromEntry(params.sessionKey, current, readLeadEntryFromStore),
      harnessMode: harnessModeOf(current?.acp?.mode),
    });
  } catch (err) {
    params.warn(`session-index: chat generation not recorded: ${formatForLog(err)}`);
  }
}

function emitSessionsChanged(
  context: Pick<GatewayRequestHandlerOptions["context"], "broadcastToConnIds" | "getSessionEventSubscriberConnIds">,
  payload: { sessionKey?: string; reason: string },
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

function normalizeOptionalOwnerText(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function dispatchAgentRunFromGateway(params: {
  ingressOpts: Parameters<typeof agentCommandFromIngress>[0];
  runId: string;
  idempotencyKey: string;
  respond: GatewayRequestHandlerOptions["respond"];
  context: GatewayRequestHandlerOptions["context"];
  client?: GatewayRequestHandlerOptions["client"];
  /** The turn was completed without reaching the agent (superseded). */
  onDropped?: () => void;
}) {
  // Register an AbortController so chat.abort can stop agent RPC runs
  // (mirrors what chat.send does for its own runs).
  const abortController = new AbortController();
  const ownerConnId = normalizeOptionalOwnerText(params.client?.connId);
  const ownerDeviceId = normalizeOptionalOwnerText(params.client?.connect?.device?.id);
  const ownerSoftwareActor = normalizeOptionalOwnerText(params.client?.internal?.platformCaller?.actor);
  params.context.chatAbortControllers.set(params.runId, {
    controller: abortController,
    sessionId: params.ingressOpts.sessionId || params.runId,
    sessionKey: params.ingressOpts.sessionKey || "",
    startedAtMs: Date.now(),
    expiresAtMs: Date.now() + 86_400_000,
    ...(ownerConnId ? { ownerConnId } : {}),
    ...(ownerDeviceId ? { ownerDeviceId } : {}),
    ...(ownerSoftwareActor ? { ownerSoftwareActor } : {}),
    // Mark the entry as an agent RPC run: agent.wait keys its stale-snapshot
    // guards on which run kind is in flight, and without the marker an active
    // agent run reads as "chat run active" and serves a stale chat: snapshot.
    origin: "agent",
  });
  params.ingressOpts.abortSignal = abortController.signal;

  const completeWithoutDispatch = (summary: string) => {
    params.onDropped?.();
    params.context.chatAbortControllers.delete(params.runId);
    clearAcceptPending({
      sessionKey: params.ingressOpts.sessionKey || "",
      runId: params.runId,
    });
    const payload = {
      runId: params.runId,
      status: "ok" as const,
      summary,
    };
    setGatewayDedupeEntry({
      dedupe: params.context.dedupe,
      key: `agent:${params.idempotencyKey}`,
      entry: {
        ts: Date.now(),
        ok: true,
        payload,
      },
    });
    params.respond(true, payload, undefined, { runId: params.runId });
  };

  // A newer operator turn owns the session. Complete this internal recovery
  // without entering the per-session lane, where it would otherwise run stale
  // after that newer instruction.
  if (isGatewayRestartRecoveryRunSuperseded(params.runId)) {
    completeWithoutDispatch("superseded by newer operator turn");
    return;
  }

  const continuationMatch = classifyToolsLoadContinuation(
    params.ingressOpts.sessionKey || "",
    params.ingressOpts.inputProvenance,
  );
  if (continuationMatch === "superseded") {
    completeWithoutDispatch("superseded tools-load continuation");
    return;
  }

  let terminalLifecycleSeen = false;
  const stopObservingLifecycle = onAgentEvent((event) => {
    if (event.runId !== params.runId || event.stream !== "lifecycle") {
      return;
    }
    const phase = event.data.phase;
    if (phase === "end" || (phase === "error" && event.data.fallbackPending !== true)) {
      terminalLifecycleSeen = true;
    }
  });

  void agentCommandFromIngress(params.ingressOpts, defaultRuntime, params.context.deps)
    .then((result) => {
      stopObservingLifecycle();
      params.context.chatAbortControllers.delete(params.runId);
      // Belt-and-braces: lifecycle:start/end already clears the accept marker;
      // this covers a run that resolves without ever emitting a lifecycle event.
      clearAcceptPending({
        sessionKey: params.ingressOpts.sessionKey || "",
        runId: params.runId,
      });
      const payload = {
        runId: params.runId,
        status: "ok" as const,
        summary: "completed",
        result,
      };
      setGatewayDedupeEntry({
        dedupe: params.context.dedupe,
        key: `agent:${params.idempotencyKey}`,
        entry: {
          ts: Date.now(),
          ok: true,
          payload,
        },
      });
      // Send a second res frame (same id) so TS clients with expectFinal can wait.
      // Swift clients will typically treat the first res as the result and ignore this.
      params.respond(true, payload, undefined, { runId: params.runId });
    })
    .catch(async (err) => {
      params.context.chatAbortControllers.delete(params.runId);
      // Failed before (or without) any lifecycle event -- drop the accept marker
      // now so the indicator does not linger active until the TTL backstop.
      clearAcceptPending({
        sessionKey: params.ingressOpts.sessionKey || "",
        runId: params.runId,
      });
      const error = errorShape(ErrorCodes.UNAVAILABLE, String(err));
      const errorCode = runErrorCode(err);
      const payload = {
        runId: params.runId,
        status: "error" as const,
        summary: String(err),
        ...(errorCode ? { errorCode } : {}),
        // Why every model failed, as a code a waiter can act on (`AgentRunSnapshot.failoverReason`, T-1206).
        ...(isModelFallbackFailureError(err) ? { failoverReason: err.presentation.reason } : {}),
        ...(isModelFallbackFailureError(err)
          ? (() => {
              const resetAt = resolveCooldownWaitResetAt(err);
              return resetAt !== undefined ? { cooldownResetAt: resetAt } : {};
            })()
          : {}),
      };
      setGatewayDedupeEntry({
        dedupe: params.context.dedupe,
        key: `agent:${params.idempotencyKey}`,
        entry: {
          ts: Date.now(),
          ok: false,
          payload,
          error,
        },
      });
      const failureSessionKey = params.ingressOpts.sessionKey || "";
      const failureMessage = isCommandLaneCancelled(err)
        ? CANCELLED_TURN_MESSAGE
        : err instanceof Error
          ? err.message
          : String(err);
      // A system turn's text is the runtime's: it is never written as the
      // operator's message (roll 55 on mai drew a restart's resume as the operator's).
      const failedSystemEntry = params.ingressOpts.inputSystemEntry ?? params.ingressOpts.inputSystemEntries?.at(-1);
      if (failureSessionKey) {
        try {
          const persisted = await persistChatRequestFailureInSessionLane({
            sessionKey: failureSessionKey,
            message: params.ingressOpts.message,
            ...(failedSystemEntry ? { systemEntry: failedSystemEntry } : {}),
            ...(abortController.signal.aborted ? { stopped: true } : {}),
            idempotencyKey: params.idempotencyKey,
            ...(params.ingressOpts.clientMessageId ? { clientMessageId: params.ingressOpts.clientMessageId } : {}),
            ...(params.ingressOpts.inputProvenance ? { provenance: params.ingressOpts.inputProvenance } : {}),
            rawError: failureMessage,
            failure: err,
          });
          if (!persisted.ok) {
            params.context.logGateway.warn(
              `agent pre-lifecycle failure persistence failed: ${persisted.error ?? "unknown error"}`,
            );
          }
        } catch (persistError) {
          params.context.logGateway.warn(
            `agent pre-lifecycle failure persistence failed: ${formatForLog(persistError)}`,
          );
        }
      }
      if (!terminalLifecycleSeen) {
        const nowEnded = Date.now();
        const cooldownResetAt = isModelFallbackFailureError(err)
          ? resolveCooldownWaitResetAt(err, nowEnded)
          : undefined;
        emitAgentEvent({
          runId: params.runId,
          ...(failureSessionKey ? { sessionKey: failureSessionKey } : {}),
          stream: "lifecycle",
          data: {
            phase: "error",
            error: isModelFallbackFailureError(err) ? formatTerminalModelFailureForUser(err) : failureMessage,
            endedAt: nowEnded,
            ...(isModelFallbackFailureError(err) ? { modelFailure: serializeTerminalModelFailure(err) } : {}),
            ...(cooldownResetAt !== undefined ? { cooldownResetAt } : {}),
          },
        });
      }
      stopObservingLifecycle();
      params.respond(false, payload, error, {
        runId: params.runId,
        error: formatForLog(err),
      });
    });
}

/**
 * True when an explicit agentId merely restates the agent segment of an ACP
 * session key. Webchat composer sends carry the URL's agent id mechanically
 * (`agent:<harness>:acp:<uuid>` routes as agentId=<harness>), and harness ids
 * are not embedded agents, so they must not be validated against the
 * configured agent list -- the session key drives routing into the ACP turn
 * path instead. A harness id WITHOUT its ACP session key (or with a
 * mismatched one) stays subject to the strict embedded-agent validation.
 */
export function isAgentIdDerivedFromAcpSessionKey(
  agentId: string,
  sessionKey: string | undefined,
  entry: SessionEntry | undefined,
): boolean {
  const key = sessionKey?.trim() ?? "";
  return isAuthorizedAcpSession(key, entry) && resolveAgentIdFromSessionKey(key) === agentId;
}

export const agentHandlers: GatewayRequestHandlers = {
  agent: async ({ params, respond: respondToClient, context, client, isWebchatConnect, req }) => {
    const p = params;
    // A CARD PRESS holds the card's answer lock from the moment it is accepted
    // (private-repo/1p/plans/ui-cards/, seam S5). Every refusal this handler answers after
    // that point, and the dispatch's own failure answer, gives the lock back,
    // so a press that never reached the agent is not an answer lost: the
    // operator presses again. One wrapper rather than forty call sites.
    let uiPress: UiResponseAcceptance | null = null;
    const respond: typeof respondToClient = (...args) => {
      if (!args[0]) {
        uiPress?.release();
      }
      respondToClient(...args);
    };
    if (!validateAgentParams(p)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid agent params: ${formatValidationErrors(validateAgentParams.errors)}`,
        ),
      );
      return;
    }
    const request = p as {
      message: string;
      agentId?: string;
      provider?: string;
      model?: string;
      sessionOverrides?: {
        model?: string | null;
        thinkingLevel?: string | null;
        fastMode?: boolean | null;
        verboseLevel?: string | null;
        reasoningLevel?: string | null;
        responseUsage?: string | null;
        elevatedLevel?: string | null;
        skills?: string[];
        autoModel?: true;
        poolId?: string | null;
        poolCoversChildren?: boolean;
        runOn?: string | null;
      };
      to?: string;
      replyTo?: string;
      sessionId?: string;
      sessionKey?: string;
      thinking?: string;
      deliver?: boolean;
      attachments?: Array<{
        type?: string;
        mimeType?: string;
        fileName?: string;
        content?: unknown;
      }>;
      channel?: string;
      replyChannel?: string;
      accountId?: string;
      replyAccountId?: string;
      threadId?: string;
      groupId?: string;
      groupChannel?: string;
      groupSpace?: string;
      lane?: string;
      extraSystemPrompt?: string;
      /** Caller-declared Model Router scope (e.g. "auto-title"). */
      routingScope?: string;
      /** The calling chat's account, for a run by need. */
      routingAccount?: { provider: string; profileId?: string; model?: string };
      routing?: {
        surface?: string;
        voiceMode?: boolean;
      };
      internalEvents?: AgentInternalEvent[];
      inputSystemEntry?: InputSystemEntry;
      inputSystemEntries?: InputSystemEntry[];
      suppressAssistantDisplay?: boolean;
      clientMessageId?: string;
      queuedAt?: number;
      idempotencyKey: string;
      timeout?: number;
      bestEffortDeliver?: boolean;
      label?: string;
      inputProvenance?: InputProvenance;
      teamChat?: TeamChatRunContext;
      /** A card press (private-repo/1p/plans/ui-cards/, seam S5): the normal parameters plus this. */
      uiResponse?: unknown;
    };
    if (request.inputSystemEntry && request.inputSystemEntries) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "inputSystemEntry and inputSystemEntries are mutually exclusive."),
      );
      return;
    }
    const inputSystemEntry = request.inputSystemEntry ?? request.inputSystemEntries?.at(-1);
    // Everything this connection says about its sender, in the terms the one
    // owner-authority resolver reads (`agents/session-owner-authority.ts`).
    // Scopes are granted by the gateway at connect and `trustedRunAuthority` is
    // a server-side internal permission, so neither is wire-settable.
    const platformSender = platformCallerSenderFields(client);
    const ownerAuthorityConnection: SessionOwnerAuthorityConnection = {
      scopes: client?.connect?.scopes,
      trustedRunAuthority: inputSystemEntry !== undefined && client?.internal?.trustedRunAuthority === "owner",
      // An Arc app's or software caller's turn is never the owner's, whatever the session's stamp says.
      ...appSenderFields(client).ownerConnection,
      ...platformSender.ownerConnection,
    };
    // What the CALLER declared, read here rather than beside its other uses
    // below, because the FIRST owner-authority resolve is above them and a
    // remote peer must never be the owner on either of the two calls. The
    // default classification is computed further down and decides nothing.
    const declaredInputProvenance = normalizeInputProvenance(request.inputProvenance);
    // WHETHER THIS TURN'S TEXT MAY BE A COMMAND: no inline directive for
    // anybody but the operator. One rule for every `remote_peer` turn (an A2A
    // peer, a public link's visitor, a file transfer's notice, a coding
    // harness) and an app's turn on /v1, owned by `inputProvenanceAllowsCommands`.
    // An Arc app's or software caller's text is never a command either, sent now or queued earlier, as
    // `chat.send` already refuses it one.
    const textMayCommand =
      inputProvenanceAllowsCommands(declaredInputProvenance) &&
      appSenderFields(client).textMayCommand &&
      appProvenanceMayCommand(declaredInputProvenance) &&
      platformSender.textMayCommand &&
      platformCallerProvenanceMayCommand(declaredInputProvenance);
    // A CODING HARNESS'S TURN (private-repo/1p/plans/easy-mcp/PLAN.md, "Harness
    // messages"): a `remote_peer` row the harness door wrote, dispatched by the
    // durable queue, whose channel is the harness's. The door, not the
    // declaration, as for every peer below: only the queue's own dispatch
    // carries `allowRemoteAuthorAttribution`. It is the owner only when its key
    // is live with the owner switch, looked up now so a revoked key covers what
    // it queued.
    const harnessTurn =
      resolveAllowRemoteAuthorFromClient(client) &&
      declaredInputProvenance?.kind === "remote_peer" &&
      senderIsMcpHarness(declaredInputProvenance.sourceChannel);
    const mcpOwnerDelegationLive =
      harnessTurn && isMcpOwnerDelegationLive(declaredInputProvenance?.remoteAuthor?.peerId);
    const declaredSender = declaredInputProvenance
      ? {
          senderProvenanceKind: declaredInputProvenance.kind,
          ...(declaredInputProvenance.sourceChannel
            ? { senderSourceChannel: declaredInputProvenance.sourceChannel }
            : {}),
        }
      : {};
    // Effective owner authority for this run. Platform-initiated turns (job
    // completion callbacks, needs-input prompts, announce turns) re-enter an
    // existing session on a synthetic WRITE-scope client, so the client check
    // alone would strip the owner-only tools mid-conversation. Re-resolved
    // against the session's established authority once the entry is loaded below.
    let ownerAuthority: SessionOwnerAuthority = resolveSessionOwnerAuthority({
      connection: ownerAuthorityConnection,
      ...declaredSender,
      mcpOwnerDelegationLive,
    });
    let senderIsOwner = ownerAuthority.isOwner;
    const allowModelOverride = resolveAllowModelOverrideFromClient(client);
    const allowInternalSystemEntry = resolveAllowInternalSystemEntryFromClient(client);
    const requestedModelOverride = Boolean(request.provider || request.model);
    if (requestedModelOverride && !allowModelOverride) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "provider/model overrides are not authorized for this caller."),
      );
      return;
    }
    const providerOverride = allowModelOverride ? request.provider : undefined;
    const modelOverride = allowModelOverride ? request.model : undefined;
    const requestedInternalSystemEntry =
      inputSystemEntry !== undefined ||
      request.suppressAssistantDisplay !== undefined ||
      request.clientMessageId !== undefined;
    if (requestedInternalSystemEntry && !allowInternalSystemEntry) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "internal system-entry turns are not authorized for this caller."),
      );
      return;
    }
    // Attribution nothing on this connection can vouch for. A remote author
    // names a person or an agent on ANOTHER instance, and only the runtime's
    // own durable session-input dispatch has an authenticated peer behind that
    // name: `a2a/conversation/ingress.ts` derives it from the grant the signed
    // request arrived on, never from anything the sender said about itself. A
    // connection supplying one would be attributing its own words to a peer it
    // invented, which is the impersonation `docs/access.md` forbids -- so it is
    // refused rather than quietly dropped, because a caller that believed it
    // was attributing a message deserves to be told it was not.
    if (request.inputProvenance?.remoteAuthor !== undefined && !resolveAllowRemoteAuthorFromClient(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "remote author attribution is not authorized for this caller."),
      );
      return;
    }
    // AND THE MIRROR OF IT, for the owner's block. It says "the owner of this
    // instance, privately, in a chat another instance opened", and it is the
    // fact the hosted-chat guard below admits a turn on, so only the durable
    // queue's own dispatch may carry it: the row behind it was written through
    // `deliverA2aHostedOwnerSessionInput`, whose one caller is a person's own
    // `chat.appendMessage`.
    if (request.inputProvenance?.localAuthor !== undefined && !resolveAllowRemoteAuthorFromClient(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "hosted-chat owner attribution is not authorized for this caller."),
      );
      return;
    }
    // AND WHERE THE MESSAGE CAME FROM (`sessions/message-origin.ts`): the
    // runtime stamps it, on its own connection, its queue and its plugin
    // runtime. A connection stating one would be choosing what its own
    // message may reach, so it is refused.
    if (request.inputProvenance?.origin !== undefined && !resolveAllowMessageOriginFromClient(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "message origin is stamped by the runtime, not by this caller."),
      );
      return;
    }
    // AND WHO MADE THE SCHEDULED JOBS IT CARRIES (`sessions/turn-scheduled-jobs.ts`): the scheduler stamps each job's
    // maker as it fires, and a stamp lets a harness take the turn's work, so it is the runtime's as the origin is.
    if (request.inputProvenance?.scheduledJobMakers !== undefined && !resolveAllowMessageOriginFromClient(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, SCHEDULED_JOB_MAKERS_NOT_STATED));
      return;
    }
    // AND WHO DROVE IT INTO A CODING HARNESS (`agents/harness-permissions/drive.ts`): a driver lets the message into a
    // harness below that session, so it is the runtime's to state, as the origin is.
    if (request.inputProvenance?.driverSessionKey !== undefined && !resolveAllowMessageOriginFromClient(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, HARNESS_DRIVER_NOT_STATED));
      return;
    }
    // AND THAT IT CAME FROM ANOTHER SESSION: a message from another session with no origin is a turn of the session it
    // reaches, which the inside rule reads (`agents/tools/policy/operator-devices.ts`, `insideTurnDrives`).
    // Only the runtime sends one, so it is the runtime's to state, as the origin is.
    if (request.inputProvenance?.kind === "inter_session" && !resolveAllowMessageOriginFromClient(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, INTER_SESSION_NOT_STATED));
      return;
    }
    // AND A TEAM-CHAT RECORD: only the runtime's own dispatch (durable queue or
    // plugin runtime carrying `allowMessageOrigin`) can vouch for teamChat
    // attribution, and `remoteAuthor` inside it requires `allowRemoteAuthorAttribution`.
    if (request.teamChat !== undefined && !resolveAllowMessageOriginFromClient(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "teamChat attribution is not authorized for this caller."),
      );
      return;
    }
    if (request.teamChat?.record?.remoteAuthor !== undefined && !resolveAllowRemoteAuthorFromClient(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "remote author attribution is not authorized for this caller."),
      );
      return;
    }
    // AND EVERYTHING ELSE: a caller the runtime does not vouch for states an external user's provenance, with its
    // session, channel and tool, or none (T-inside-rule). Any other kind (the runtime's own entry, a peer's) or field
    // is the runtime's to stamp.
    if (!resolveAllowMessageOriginFromClient(client)) {
      const provenanceRefusal = clientStatedProvenanceRefusal(request.inputProvenance);
      if (provenanceRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, provenanceRefusal));
        return;
      }
    }
    // Start-time session overrides (model/effort/fast/...) baked into a new
    // session before its first turn. `model` is gated by the same model-override
    // check as the `model`/`provider` params; the other keys are ungated. Only
    // defined keys survive so an empty bag is a no-op.
    let sessionOverridesPatch: Partial<SessionsPatchParams> | undefined;
    // Skills the new chat starts with ride the same bag but are not a
    // sessions.patch key: they are pinned into `loadedSkills` beside the patch.
    let startSkills: string[] | undefined;
    // Auto rides the bag too and is not a sessions.patch key either: it marks
    // the new chat so its first turn asks the decision model for its model.
    let startOnAuto = false;
    // Start-time-only per-chat harness selection (`runOn`); never passed to sessions.patch.
    let startRunOn: ChainEntryHarness | undefined;
    {
      const { skills: rawSkills, autoModel, runOn: rawRunOn, ...raw } = request.sessionOverrides ?? {};
      const parsedRunOn = parseRequestedRunOn(rawRunOn);
      if (!parsedRunOn.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsedRunOn.error));
        return;
      }
      if (parsedRunOn.value !== undefined) {
        if (!resolveSenderIsOwnerFromClient(client)) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "runOn overrides are not authorized for this caller."),
          );
          return;
        }
        startRunOn = parsedRunOn.value;
      }
      const skills = readStartSkills(rawSkills);
      if (!skills.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, skills.message));
        return;
      }
      startSkills = skills.value;
      if (autoModel === true) {
        if (!allowModelOverride) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "provider/model overrides are not authorized for this caller."),
          );
          return;
        }
        if (raw.model !== undefined && raw.model !== null) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "sessionOverrides takes a model or Auto, not both."),
          );
          return;
        }
        startOnAuto = true;
      }
      if (request.sessionOverrides && typeof request.sessionOverrides === "object") {
        if (Object.prototype.hasOwnProperty.call(raw, "model") && raw.model !== undefined && !allowModelOverride) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "provider/model overrides are not authorized for this caller."),
          );
          return;
        }
        // The account pool a chat starts on is stored as the operator's own choice (`poolAssignedBy: "operator"`): only
        // the owner's own connection, or the queue's dispatch of a row stamped on one (`pool-override-caller.ts`).
        const requestsPool = raw.poolId !== undefined || raw.poolCoversChildren !== undefined;
        if (requestsPool && !mayPickSessionPool(client)) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "account pool overrides are not authorized for this caller."),
          );
          return;
        }
        const patch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(raw)) {
          if (value === undefined) {
            continue;
          }
          patch[key] = value;
        }
        // `null` clears the pool back to the agent's, project's or Default Pool, as sessions.patch reads it.
        if (patch.poolId !== undefined) {
          patch.poolAssignedBy = "operator";
        }
        if (Object.keys(patch).length > 0) {
          sessionOverridesPatch = patch as Partial<SessionsPatchParams>;
        }
      }
    }
    if (request.uiResponse !== undefined) {
      // The press is the operator speaking, so it is an operator turn through
      // this door, with the text composed by the server and directive parsing
      // off (set at the dispatch below). The checks and the lock are the
      // acceptor's; a refusal names its reason for the UI.
      const accepted = await acceptUiResponseAtDoor({
        uiResponse: request.uiResponse,
        sessionKey: typeof request.sessionKey === "string" ? request.sessionKey.trim() : "",
        client,
        idempotencyKey: request.idempotencyKey,
      });
      if (!accepted.ok) {
        respond(false, undefined, uiResponseRefusalError(accepted));
        return;
      }
      uiPress = accepted;
    }
    const requestMessage = uiPress ? uiPress.message : request.message;
    const inlineUserTurnRejection = inputSystemEntry ? null : getInlineUserTurnRejection(requestMessage);
    const cfg = loadConfig();
    const idem = request.idempotencyKey;
    const chatUiClient = isChatUiClient(client?.connect?.client);
    const initiatorConnId = chatUiClient ? client?.connId?.trim() || undefined : undefined;
    const operatorWriteClient =
      client?.connect?.role === "operator" && client.connect.scopes?.includes("operator.write") === true;
    // A card press is matched back to its card by its key, which is the
    // request's idempotency key at every door (`acceptUiResponseAtDoor`): the
    // chat UI's, and the runtime's own dispatch of a press made in a channel
    // chat (ui-cards/channels).
    const clientMessageId = chatUiClient || uiPress ? idem : request.clientMessageId?.trim() || undefined;
    traceChat("agent.send.received", {
      requestedSessionKey: request.sessionKey,
      clientId: idem,
      runId: idem,
      messageChars: request.message.length,
      attachmentCount: request.attachments?.length ?? 0,
    });
    // May be rewritten by the load-governor gate below (control-message
    // reroute); the dispatch at the bottom uses this, not request.lane.
    let dispatchLane = request.lane;
    const normalizedSpawned = normalizeSpawnedRunMetadata({
      groupId: request.groupId,
      groupChannel: request.groupChannel,
      groupSpace: request.groupSpace,
    });
    let resolvedGroupId: string | undefined = normalizedSpawned.groupId;
    let resolvedGroupChannel: string | undefined = normalizedSpawned.groupChannel;
    let resolvedGroupSpace: string | undefined = normalizedSpawned.groupSpace;
    let spawnedByValue: string | undefined;
    // A turn carrying an accepted internal system entry is platform-generated
    // (timer callback, exec event, voice prime, runtime restart notice), never a
    // human typing. The synthetic client those dispatch on is role "operator"
    // with the write scope, so it matches operatorWriteClient and would default
    // to external_user -- which skips the session's owner-authority inheritance
    // below and records false operator engagement (#421). allowInternalSystemEntry
    // is a server-granted internal permission absent from the wire protocol, so a
    // remote client cannot claim it. Genuine external ingress is unaffected:
    // inbound channel and webchat messages are user deliveries with no system entry.
    const internalSystemEntryTurn = inputSystemEntry !== undefined && allowInternalSystemEntry;
    // What the CALLER declared, kept apart from the default below: an ingress
    // that states its turn carries an external user's message is making a claim
    // about the sender, and that claim suppresses the session's owner-authority
    // stamp. The default is a classification of the transport and decides
    // nothing about tool policy.
    const declaredExternalUser = declaredInputProvenance?.kind === "external_user";
    // AN ARC APP'S OR SOFTWARE CALLER'S TURN IS OUTSIDE, BY ITS CONNECTION: the runtime stamps the provenance
    // and outside `origin: "api"` from server-side connection marks (`apps/permissions/sender.ts`, `platform-caller.ts`).
    const inputProvenance =
      platformSender.turnProvenance ??
      appSenderFields(client).turnProvenance ??
      declaredInputProvenance ??
      ((chatUiClient || operatorWriteClient) && !internalSystemEntryTurn
        ? {
            kind: "external_user" as const,
            sourceChannel: "webchat",
            // The operator's own message that waited in the queue: the queue dispatches it on the runtime's client, which
            // says nothing of who wrote it, so the row's stamp does. Its origin only, and never a declared external user.
            ...(client?.internal?.operatorQueuedMessage === true ? { origin: "operator" as const } : {}),
          }
        : undefined);
    const teamChat = normalizeTeamChatRunContext(request.teamChat);
    const teamChatRunId = teamChat?.captureReply === false && teamChat.runId ? teamChat.runId : idem;
    const cached = context.dedupe.get(`agent:${idem}`);
    if (cached) {
      respond(cached.ok, cached.payload, cached.error, {
        cached: true,
      });
      return;
    }
    const rawAttachments = inlineUserTurnRejection ? [] : normalizeRpcAttachmentsToChatAttachments(request.attachments);
    let message = (requestMessage ?? "").trim();
    let normalizedAttachments = rawAttachments;
    let images: Array<{ type: "image"; data: string; mimeType: string }> = [];
    const requestedBestEffortDeliver =
      typeof request.bestEffortDeliver === "boolean" ? request.bestEffortDeliver : undefined;

    const isKnownGatewayChannel = (value: string): boolean => isGatewayMessageChannel(value);
    const channelHints = [request.channel, request.replyChannel]
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter(Boolean);
    for (const rawChannel of channelHints) {
      const normalized = normalizeMessageChannel(rawChannel);
      if (normalized && normalized !== "last" && !isKnownGatewayChannel(normalized)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `invalid agent params: unknown channel: ${normalized}`),
        );
        return;
      }
    }

    const requestedSessionKeyRaw =
      typeof request.sessionKey === "string" && request.sessionKey.trim() ? request.sessionKey.trim() : undefined;
    if (requestedSessionKeyRaw && classifySessionKeyShape(requestedSessionKeyRaw) === "malformed_agent") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid agent params: malformed session key "${requestedSessionKeyRaw}"`,
        ),
      );
      return;
    }
    // A HARNESS AGENT'S NEW CHAT (agents/agent-harness/open-chat.ts), opened
    // before the ACP session below is read; only a request with no provenance,
    // on an operator-authenticated connection that is not the runtime's own,
    // is a person's own words, and anything relayed or unprivileged is refused
    // rather than start a harness or stamp operator origin.
    if (requestedSessionKeyRaw) {
      const operatorDashboardConnection =
        client?.internal === undefined &&
        connectionCarriesOwnerAuthority({
          scopes: client?.connect?.scopes,
          ...appSenderFields(client).ownerConnection,
          ...platformSender.ownerConnection,
        });
      const harnessChat = await openHarnessAgentChat({
        cfg,
        sessionKey: requestedSessionKeyRaw,
        readEntry: () => loadSessionEntry(requestedSessionKeyRaw).entry,
        // The runtime's own connection (hooks, jobs, the queue) and non-operator connections are never a person.
        byPerson: request.inputProvenance === undefined && operatorDashboardConnection,
        // The new chat's first session runs the model picked for it, as its route is decided at that start.
        ...(typeof sessionOverridesPatch?.model === "string" ? { model: sessionOverridesPatch.model } : {}),
        ...(typeof sessionOverridesPatch?.thinkingLevel === "string"
          ? { effort: sessionOverridesPatch.thinkingLevel }
          : {}),
        ...(startRunOn ? { requestedHarness: startRunOn } : {}),
        ...(typeof sessionOverridesPatch?.poolId === "string" ? { poolId: sessionOverridesPatch.poolId } : {}),
      });
      if (harnessChat.kind === "refused") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, harnessChat.message));
        return;
      }
    } else if (startRunOn) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "sessionOverrides.runOn requires a sessionKey for an agent chat. Nothing was started.",
        ),
      );
      return;
    }
    const requestedAcpSession =
      requestedSessionKeyRaw && isAcpSessionKey(requestedSessionKeyRaw)
        ? loadSessionEntry(requestedSessionKeyRaw)
        : undefined;
    const authorizedAcpSession = Boolean(
      requestedAcpSession && isAuthorizedAcpSession(requestedAcpSession.canonicalKey, requestedAcpSession.entry, cfg),
    );

    const agentIdRaw = typeof request.agentId === "string" ? request.agentId.trim() : "";
    if (agentIdRaw && !isValidAgentId(agentIdRaw)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid agent params: invalid agent id"));
      return;
    }
    const agentId = agentIdRaw ? normalizeAgentId(agentIdRaw) : undefined;
    if (agentId) {
      // Webchat sends into an ACP child chat mechanically carry the harness id
      // from the URL (agent:<harness>:acp:<uuid>) as agentId. Harness ids are
      // not embedded agents, so validating them against the configured agent
      // list rejected every such send ("unknown agent id"). When the request
      // also names an ACP session key whose agent segment matches, the id is
      // derived from the key rather than selecting an embedded agent: accept
      // it and let the session key drive routing into the ACP turn path (the
      // same by-sessionKey dispatch the durable session-input queue uses with
      // no agentId at all). Everything else keeps the strict check, including
      // harness ids without a session key.
      const isRequestedPassthroughAgent =
        agentId === FALLBACK_AGENT_ID &&
        requestedSessionKeyRaw !== undefined &&
        !isAcpSessionKey(requestedSessionKeyRaw) &&
        resolveAgentIdFromSessionKey(requestedSessionKeyRaw) === FALLBACK_AGENT_ID;
      if (
        !isRequestedPassthroughAgent &&
        !isAgentIdDerivedFromAcpSessionKey(agentId, requestedAcpSession?.canonicalKey, requestedAcpSession?.entry)
      ) {
        if (!isRegisteredAgentId(cfg, agentId)) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, `invalid agent params: unknown agent id "${request.agentId}"`),
          );
          return;
        }
      }
    }

    if (requestedSessionKeyRaw && classifySessionKeyShape(requestedSessionKeyRaw) === "agent") {
      const parsedSessionKey = parseAgentSessionKey(requestedSessionKeyRaw);
      if (!parsedSessionKey || !isValidAgentId(parsedSessionKey.agentId)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "invalid agent params: invalid session agent id"),
        );
        return;
      }
      const sessionAgentId = resolveAgentIdFromSessionKey(requestedSessionKeyRaw);
      const isSystemRuntimeAgent = sessionAgentId === FALLBACK_AGENT_ID || isEngramAgentId(sessionAgentId);
      if (isAcpSessionKey(requestedSessionKeyRaw) && !authorizedAcpSession) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "invalid agent params: unavailable ACP session"),
        );
        return;
      }
      if (
        !isAcpSessionKey(requestedSessionKeyRaw) &&
        !isSystemRuntimeAgent &&
        !isRegisteredAgentId(cfg, sessionAgentId)
      ) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `invalid agent params: unknown agent id "${sessionAgentId}"`),
        );
        return;
      }
    }
    // AN AGENT THAT RUNS ELSEWHERE IS REFUSED HERE, before session loading,
    // owner-authority inheritance, spawn admission and delivery-plan
    // resolution. `isRegisteredAgentId` above answers true for an imported
    // agent -- registration and dispatch eligibility are separate claims -- so
    // this was the one entry point where the refusal came late, from
    // `prepareAgentCommandExecution`, as "Session agent is not registered or
    // its ACP runtime is unavailable", which is neither the cause nor
    // something a caller can act on. Channels, flows, cron, webhooks and the
    // two HTTP surfaces all arrive through this method, so it is worth more
    // here than anywhere else. Same resolver as `chat.send` and the teammate
    // tool, with the token in `details.reason` so a page can branch on it.
    for (const candidate of [
      agentId,
      requestedSessionKeyRaw && classifySessionKeyShape(requestedSessionKeyRaw) === "agent"
        ? resolveAgentIdFromSessionKey(requestedSessionKeyRaw)
        : undefined,
    ]) {
      if (!candidate) {
        continue;
      }
      const a2aExecution = resolveA2aExecution(candidate);
      if (a2aExecution.kind !== "local") {
        // `direct_chat_only` and not `no_transport`: a reachable imported agent
        // answers in a direct chat, and this surface simply has nowhere to send
        // a turn. Saying the instance cannot reach it would send a person after
        // a connection that is working.
        const reason = a2aExecution.kind === "refused" ? a2aExecution.reason : ("direct_chat_only" as const);
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, describeA2aExecutionRefusal(reason, candidate), {
            details: { reason },
          }),
        );
        return;
      }
    }

    // A HOSTED CONVERSATION'S CHAT TAKES A TURN FROM ITS PEER AND FROM NOBODY
    // ELSE. `chat.send` already refuses a person typing into the chat another
    // instance opened (`no_return_channel`: there is no way to push their
    // words back, and with a task stream open those words leave anyway inside
    // the AGENT's next projected reply). This method had no such guard, and it
    // is the one every other local entry arrives through -- the CLI's
    // `agent-via-gateway`, a channel, a flow, cron, a webhook -- so the same
    // words leaked the same way, and an admin-scoped turn ALSO stamped the
    // session's sticky owner authority on the way past. Two facts are allowed
    // through: the peer's own message, which is what the conversation is, and
    // the platform's own re-entry into a turn it started (a job callback, a
    // needs-input prompt), which is this agent's own work finishing rather
    // than a second participant.
    //
    // The shape check runs before the store read, so an ordinary chat pays a
    // string split.
    //
    // AND "FROM THE PEER" IS THE DOOR, NOT THE DECLARATION. The guard admitted
    // any turn that SAID `inputProvenance: { kind: "remote_peer" }`, and that
    // kind is on the wire schema with no privilege check of its own, so any
    // write-scoped connection that knew a hosted session key could take a turn
    // in a chat a peer opened by adding one field. Provenance on the wire is a
    // claim; the privileged fact is `allowRemoteAuthorAttribution`, which only
    // a validated durable session-input row carries (`gateway/server-plugins.ts`)
    // -- the same fact F4 moved this boundary onto next door. The peer's own
    // message and the queue's retry of it both arrive through that row, so both
    // still pass. Found by the independent re-review of chunk B (R3).
    //
    // A THIRD FACT, 2026-09-21: THE OWNER, PRIVATELY. The owner of the agent
    // talks to it inside the chat another instance opened. The owner's MESSAGE
    // never crosses, by construction: it is a user row, and the one reader of
    // what crosses sends no user row (`a2a/conversation/reply-source.ts`). What
    // becomes of the agent's REPLY is that side's to decide, and nothing here
    // decides per reply who it is for (operator, 2026-09-21: tracking replies
    // "will never really work"). What this guard does is keep the ways in to
    // ONE: the owner's turn is admitted on the owner's block, under the same
    // rule as the peer's, the door and not the declaration. That block is
    // refused above from any connection but the durable queue's, and the one
    // door that writes such a row is `chat.appendMessage`'s. A CLI, a channel,
    // a flow, cron and a webhook are refused as before.
    //
    // A FOURTH FACT, 2026-09-23: A LOCAL TEAMMATE, IN A TEAM CHAT. In a `send`
    // chat the agent may consult a teammate on this instance, and the
    // teammate's answer comes back as a team-chat delivery: a durable row
    // carrying an incoming `TeamChatRecord` with no remote author and
    // `inter_session` provenance (`agents/team-chat/runtime-thread.ts`). It was
    // refused here, dropped after three attempts, and the agent never heard the
    // answer it asked for. It is safe because nothing crosses in a `send` chat
    // unless the agent sends it with `teammate`, so the teammate's words stay
    // on this instance like the owner's. The same rule holds: the queue's own
    // dispatch, never a connection declaring the record. In a `capture` chat
    // the agent's reply to the teammate would itself cross, so there it is
    // still refused.
    if (requestedSessionKeyRaw && isA2aHostedChat(requestedSessionKeyRaw)) {
      const fromQueue = resolveAllowRemoteAuthorFromClient(client);
      const fromPeer = declaredInputProvenance?.kind === "remote_peer" && fromQueue;
      const fromOwner = declaredInputProvenance?.localAuthor?.kind === "owner" && fromQueue;
      const fromLocalTeammate =
        fromQueue &&
        declaredInputProvenance?.kind === "inter_session" &&
        teamChat?.record.direction === "incoming" &&
        teamChat.record.remoteAuthor === undefined &&
        a2aHostedCrossing(requestedSessionKeyRaw) === "send";
      const platformReEntry = inputSystemEntry !== undefined && allowInternalSystemEntry;
      if (!fromPeer && !fromOwner && !fromLocalTeammate && !platformReEntry) {
        const hostedAgentId = resolveAgentIdFromSessionKey(requestedSessionKeyRaw) ?? "";
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, describeA2aExecutionRefusal("no_return_channel", hostedAgentId), {
            details: { reason: "no_return_channel" },
          }),
        );
        return;
      }
    }

    const isSoftwareCaller = isPlatformCallerClient(client);
    const softwareActor = client?.internal?.platformCaller?.actor;
    if (isSoftwareCaller && !requestedSessionKeyRaw && request.sessionId?.trim()) {
      respond(
        false,
        undefined,
        platformCallerManageWsError(
          "Software callers must specify a software-owned sessionKey rather than a bare sessionId.",
        ),
      );
      return;
    }

    const requestedSessionKey =
      requestedSessionKeyRaw ??
      (isSoftwareCaller
        ? buildPlatformCallerSessionKey(agentId ?? resolveDefaultAgentId(cfg))
        : resolveExplicitAgentSessionKey({
            cfg,
            agentId,
          }));
    if (agentId && requestedSessionKeyRaw) {
      const sessionAgentId = resolveAgentIdFromSessionKey(requestedSessionKeyRaw);
      if (sessionAgentId !== agentId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid agent params: agent "${request.agentId}" does not match session key agent "${sessionAgentId}"`,
          ),
        );
        return;
      }
    }

    const engramAdmission = client?.internal?.engramAdmission;
    const runtimeAgentId = agentId ?? resolveAgentIdFromSessionKey(requestedSessionKey);
    if (request.lane?.trim() === CommandLane.Engram && !isEngramAgentId(runtimeAgentId)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "The Engram execution lane is reserved for coordinator-admitted Engram runs.",
        ),
      );
      return;
    }
    try {
      preflightEngramRunAdmission({
        agentId: runtimeAgentId,
        sessionKey: requestedSessionKey ?? "",
        capability: engramAdmission,
      });
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, error instanceof Error ? error.message : String(error)),
      );
      return;
    }

    // Fail fast for software callers BEFORE paid audio transcription / attachment parsing when
    // targeting a disallowed session or already over the per-actor turn cap (T-b491e53fd0ad).
    if (isSoftwareCaller && requestedSessionKey) {
      const preflightLoaded = loadSessionEntry(requestedSessionKey);
      const preflightAccess = checkPlatformCallerSessionAccess({
        cfg: preflightLoaded.cfg,
        actor: softwareActor,
        sessionKey: requestedSessionKey,
        canonicalKey: preflightLoaded.canonicalKey,
        entry: preflightLoaded.entry,
      });
      if (!preflightAccess.ok) {
        respond(false, undefined, platformCallerManageWsError(preflightAccess.message));
        return;
      }
      const preflightBudget = peekPlatformCallerAgentTurnBudget(softwareActor);
      if (!preflightBudget.allowed) {
        respond(false, undefined, platformCallerRateLimitWsError(preflightBudget));
        return;
      }
    }

    const isSessionInputDispatch = resolveAllowRemoteAuthorFromClient(client);
    if (requestedSessionKey && !isSessionInputDispatch) {
      const loadedPreflight = loadSessionEntry(requestedSessionKey);
      const subagentRefusal = harnessSubagentSendRefusal(loadedPreflight.entry);
      if (subagentRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, subagentRefusal));
        return;
      }
      const duplicate = await findDuplicateClientMessageId({
        sessionKey: loadedPreflight.canonicalKey,
        aliasSessionKeys: [requestedSessionKey],
        candidateIds: [idem, clientMessageId],
        transcriptPath: resolveIdempotencyTranscriptPath({
          sessionId: loadedPreflight.entry?.sessionId,
          storePath: loadedPreflight.storePath,
          sessionFile: loadedPreflight.entry?.sessionFile,
          agentId: runtimeAgentId,
        }),
      });
      if (duplicate) {
        respond(false, undefined, duplicateMessageIdErrorShape());
        return;
      }
    }

    // Idle webchat sends use `agent`, but if another device or turn started
    // concurrently (or the server composer queue is non-empty/paused), hand
    // off into the durable composer queue and return `{ runId, status: "queued" }`
    // so the browser drops its transient timeline preview cleanly (T-1214).
    if (
      !inlineUserTurnRejection &&
      chatUiClient &&
      !isSessionInputDispatch &&
      !inputSystemEntry &&
      requestedSessionKey &&
      getGatewayComposerQueueService()
    ) {
      const loadedForRace = loadSessionEntry(requestedSessionKey);
      const raceCanonicalKey = loadedForRace.canonicalKey;
      const raceSessionId = loadedForRace.entry?.sessionId;
      let hasActiveController = false;
      for (const active of context.chatAbortControllers.values()) {
        if (
          active.sessionKey === requestedSessionKey ||
          active.sessionKey === raceCanonicalKey ||
          loadSessionEntry(active.sessionKey).canonicalKey === raceCanonicalKey
        ) {
          hasActiveController = true;
          break;
        }
      }
      const hasActiveRace =
        Boolean(raceSessionId && isEmbeddedPiRunActive(raceSessionId)) ||
        hasActiveController ||
        hasPendingComposerQueueOrPaused(raceCanonicalKey);
      if (hasActiveRace) {
        const queuedRace = await enqueueComposerQueueMessage({
          sessionKey: requestedSessionKey,
          idempotencyKey: idem,
          text: message,
          ...(request.attachments?.length ? { attachments: request.attachments } : {}),
          ...(request.extraSystemPrompt ? { extraSystemPrompt: request.extraSystemPrompt } : {}),
          ...(request.sessionOverrides
            ? { sessionOverrides: request.sessionOverrides as Record<string, unknown> }
            : {}),
          ...(request.uiResponse ? { uiResponse: request.uiResponse } : {}),
          client,
        });
        if (!queuedRace.ok) {
          respond(false, undefined, queuedRace.error);
          return;
        }
        const queuedPayload = { runId: idem, status: "queued" as const, queue: queuedRace.queue };
        context.dedupe.set(`agent:${idem}`, { ts: Date.now(), ok: true, payload: queuedPayload });
        respond(true, queuedPayload, undefined, { runId: idem });
        return;
      }
    }

    // Webchat recordings arrive as base64 RPC attachments. Route them through
    // the same provider-aware media-understanding service used by channels and
    // extensions, then let the ordinary attachment parser handle images.
    if (!inlineUserTurnRejection) {
      const transcriptionAgentId = agentId ?? resolveAgentIdFromSessionKey(requestedSessionKey);
      // A recording uploaded to the workspace arrives as a reference, so give
      // the transcriber the root it should resolve that against.
      let transcriptionWorkspaceRoot: string | undefined;
      try {
        transcriptionWorkspaceRoot = resolveRunWorkspaceDir({
          workspaceDir: undefined,
          sessionKey: requestedSessionKey,
          config: cfg,
        }).workspaceDir;
      } catch {
        // No resolvable workspace: reference audio passes through untouched.
      }
      // Read the request's own attachments, not `rawAttachments`: despite the
      // name, that has already been through chat-attachment normalisation,
      // which keeps only `content` and discards every workspace reference. A
      // voice note carries a reference and no bytes, so normalising first threw
      // it away and the recording arrived as a silent file.
      const audioResult = await transcribeAudioAttachments({
        message,
        attachments: webchatTranscribableAttachments(request.attachments ?? []),
        cfg,
        agentId: transcriptionAgentId,
        sessionKey: requestedSessionKey,
        workspaceRoot: transcriptionWorkspaceRoot,
        log: context.logGateway,
        // The recording's turn, by the dictation door's rule: the connection's owner authority and the chat (T-1207).
        turnContext: resolveDictationTurnUseContext({
          client,
          sessionKey: requestedSessionKey,
          agentId: transcriptionAgentId,
        }),
      });
      if (audioResult.voiceTranscriptionFailed) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, RECORDING_TRANSCRIPTION_FAILED));
        return;
      }
      message = audioResult.message;
      // Drop audio from the parser's list rather than taking the transcriber's
      // return value, which is now raw-shaped. Inline audio must not also be
      // attached as a file once transcribed; reference audio was never in this
      // list to begin with.
      normalizedAttachments = rawAttachments.filter((attachment) => !attachment.mimeType?.startsWith("audio/"));

      if (normalizedAttachments.length > 0) {
        try {
          const parsed = await parseMessageWithAttachments(message, normalizedAttachments, {
            maxBytes: 5_000_000,
            log: context.logGateway,
          });
          message = parsed.message.trim();
          images = parsed.images;
        } catch (err) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
          return;
        }
      }
    }

    let resolvedSessionId = request.sessionId?.trim() || undefined;
    let sessionEntry: SessionEntry | undefined;
    let sessionOverridesError: ReturnType<typeof errorShape> | undefined;
    let sessionOverridesChanges: SessionSettingsDelta | undefined;
    let sessionOverridesModelRefused: SessionPatchModelRefusal | undefined;
    let bestEffortDeliver = requestedBestEffortDeliver ?? false;
    let cfgForAgent: ReturnType<typeof loadConfig> | undefined;
    let resolvedSessionKey = requestedSessionKey;
    let isNewSession = false;

    // There is no typed reset: `/new` and `/reset` are words to the model like
    // any other text, from anybody (operator ruling, 2026-09-24). A chat is
    // reset through `sessions.reset`, which the UI's own controls call.

    // Inject timestamp into user-authored messages that don't already have one.
    // Channel messages (Discord, Telegram, etc.) get timestamps via envelope
    // formatting in a separate code path — they never reach this handler.
    if (!inlineUserTurnRejection) {
      message = injectTimestamp(message, timestampOptsFromConfig(cfg));
    }

    if (requestedSessionKey) {
      const { cfg, storePath, entry, canonicalKey } = loadSessionEntry(requestedSessionKey);
      let softwareSessionStarter: string | undefined;
      if (isSoftwareCaller) {
        const sessionAccess = checkPlatformCallerSessionAccess({
          cfg,
          actor: softwareActor,
          sessionKey: requestedSessionKey,
          canonicalKey,
          entry,
        });
        if (!sessionAccess.ok) {
          respond(false, undefined, platformCallerManageWsError(sessionAccess.message));
          return;
        }
        softwareSessionStarter = sessionAccess.starter;
        const turnBudget = consumePlatformCallerAgentTurnBudget(softwareActor);
        if (!turnBudget.allowed) {
          respond(false, undefined, platformCallerRateLimitWsError(turnBudget));
          return;
        }
      }
      // A harness's own subagent runs only under the harness chat that started it (`harness-subagent-session.ts`).
      const subagentRefusal = harnessSubagentSendRefusal(entry);
      if (subagentRefusal) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, subagentRefusal));
        return;
      }
      const chatSend = chatHandlers["chat.send"];
      if (
        chatSend &&
        agentRequestJoinsRunningTurn({
          request: p,
          client,
          sessionKey: canonicalKey,
          runActive: Boolean(entry?.sessionId && isEmbeddedPiRunActive(entry.sessionId)),
          agentIsPassthrough: resolveAgentIdFromSessionKey(canonicalKey) === FALLBACK_AGENT_ID,
          senderIsOwner,
        })
      ) {
        // The operator's words to a running session join its current turn
        // through the web chat's own mid-turn door: steered in at the next
        // tool-call seam, or a turn of their own right after when the run
        // cannot take them (agent-joins-running-turn.ts). Nothing above has
        // written anything for this request. Its answer is kept as this
        // request's `agent:` record, so a retry gets the same answer from the
        // check above, not a second turn once the run has ended; a failure
        // after the acknowledgement replaces it. A refusal keeps nothing, so a
        // retry is decided afresh.
        let acknowledged = false;
        await chatSend({
          params: {
            sessionKey: canonicalKey,
            message: request.message,
            idempotencyKey: idem,
            ...(request.deliver === false ? { deliver: false } : {}),
            ...(request.extraSystemPrompt?.trim() ? { extraSystemPrompt: request.extraSystemPrompt } : {}),
          },
          respond: (ok, payload, error, meta) => {
            if (ok || acknowledged) {
              setGatewayDedupeEntry({
                dedupe: context.dedupe,
                key: `agent:${idem}`,
                entry: ok ? { ts: Date.now(), ok: true, payload } : { ts: Date.now(), ok: false, payload, error },
              });
              acknowledged = true;
            }
            respondToClient(ok, payload, error, meta);
          },
          context,
          client,
          isWebchatConnect,
          req,
        });
        return;
      }
      // This request starts a run of its own: its turn's timing starts here (turn-timing.ts), not at an earlier
      // message's entry.
      markGatewayEntry(canonicalKey);
      cfgForAgent = cfg;
      isNewSession = !entry;
      const now = Date.now();
      const sessionId = entry?.sessionId ?? randomUUID();
      const labelValue = request.label?.trim() || entry?.label;
      const sessionAgent = resolveAgentIdFromSessionKey(canonicalKey);
      spawnedByValue = canonicalizeSpawnedByForAgent(cfg, sessionAgent, entry?.spawnedBy);
      let inheritedGroup: { groupId?: string; groupChannel?: string; groupSpace?: string } | undefined;
      if (spawnedByValue && (!resolvedGroupId || !resolvedGroupChannel || !resolvedGroupSpace)) {
        try {
          const parentEntry = loadSessionEntry(spawnedByValue)?.entry;
          inheritedGroup = {
            groupId: parentEntry?.groupId,
            groupChannel: parentEntry?.groupChannel,
            groupSpace: parentEntry?.space,
          };
        } catch {
          inheritedGroup = undefined;
        }
      }
      resolvedGroupId = resolvedGroupId || inheritedGroup?.groupId;
      resolvedGroupChannel = resolvedGroupChannel || inheritedGroup?.groupChannel;
      resolvedGroupSpace = resolvedGroupSpace || inheritedGroup?.groupSpace;
      // Owner authority for this run, through the one resolver every ingress
      // shares. A session that has run under owner authority keeps it for
      // platform-initiated re-entries, so a job callback or needs-input turn can
      // still reach `oc_cron` and friends -- which `nano-follow-through` requires
      // of every agent. Every internal re-entry (subagent control, orphan
      // recovery, ACP spawn, `agent-via-gateway`, announce and system-entry
      // turns) dispatches through this handler on `callGateway`, so converting
      // it converts them; the write-scoped connection they all share carries no
      // authority of its own and never mints the stamp.
      //
      // Only a caller that DECLARES an external user suppresses the stamp: a
      // public ingress added here must say so, exactly as it must today. The
      // operator-write default no longer decides -- that classification is what
      // stripped the owner-only tools mid-conversation in the 0.3.208 shakedown
      // (planning/oc-cron-owner-only-flip.md).
      ownerAuthority = resolveSessionOwnerAuthority({
        sessionOwnerAuthority: entry?.ownerAuthority,
        connection: ownerAuthorityConnection,
        senderIsExternalUser: declaredExternalUser,
        // A peer on another instance is never this session's owner, whatever
        // the stamp says and whatever connection carried the turn; a harness
        // is, only under a live owner switch. The rule is the resolver's;
        // these are the facts it needs.
        ...declaredSender,
        mcpOwnerDelegationLive,
        // The owner's own message in a chat another instance opened, for this
        // one turn: the queue's dispatch of a row the owner's door stamped,
        // never a declaration (`deliverA2aHostedOwnerSessionInput`).
        ownerTurnAuthorized:
          resolveAllowRemoteAuthorFromClient(client) &&
          client?.internal?.ownerTurnAuthority === true &&
          declaredInputProvenance?.localAuthor?.kind === "owner" &&
          requestedSessionKeyRaw !== undefined &&
          isA2aHostedChat(requestedSessionKeyRaw),
      });
      senderIsOwner = ownerAuthority.isOwner;
      const deliveryFields = normalizeSessionDeliveryFields(entry);
      const nextEntryPatch: SessionEntry = {
        sessionId,
        updatedAt: now,
        thinkingLevel: entry?.thinkingLevel,
        fastMode: entry?.fastMode,
        verboseLevel: entry?.verboseLevel,
        reasoningLevel: entry?.reasoningLevel,
        systemSent: entry?.systemSent,
        sendPolicy: entry?.sendPolicy,
        skillsSnapshot: entry?.skillsSnapshot,
        deliveryContext: deliveryFields.deliveryContext,
        lastChannel: deliveryFields.lastChannel ?? entry?.lastChannel,
        lastTo: deliveryFields.lastTo ?? entry?.lastTo,
        lastAccountId: deliveryFields.lastAccountId ?? entry?.lastAccountId,
        modelOverride: entry?.modelOverride,
        providerOverride: entry?.providerOverride,
        label: labelValue,
        ownerAuthority: shouldStampSessionOwnerAuthority(ownerAuthority) ? true : entry?.ownerAuthority,
        spawnedBy: spawnedByValue,
        spawnedWorkspaceDir: entry?.spawnedWorkspaceDir,
        spawnDepth: entry?.spawnDepth,
        channel: entry?.channel ?? request.channel?.trim(),
        groupId: resolvedGroupId ?? entry?.groupId,
        groupChannel: resolvedGroupChannel ?? entry?.groupChannel,
        space: resolvedGroupSpace ?? entry?.space,
        cliSessionIds: entry?.cliSessionIds,
        claudeCliSessionId: entry?.claudeCliSessionId,
      };
      sessionEntry = mergeSessionEntry(entry, nextEntryPatch);
      const sendPolicy = resolveSendPolicy({
        cfg,
        entry,
        sessionKey: canonicalKey,
        channel: entry?.channel,
        chatType: entry?.chatType,
      });
      if (sendPolicy === "deny") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "send blocked by session policy"));
        return;
      }
      // Load-governor spawn admission (#138 Phase 3). This handler is the one
      // funnel every embedded background-spawn path crosses (sessions_spawn,
      // the subagent runtime seam, the loopback backend); interactive user
      // messages never reach the predicate. Targets NEW background work only:
      // lane=subagent without a registered run is a spawn (steer and announce
      // hit sessions that HAVE a registered run — those are how load gets
      // shed, never gate them). The second arm catches seam spawns (which
      // pass no lane) by key shape, and is scoped to the runtime seam client
      // so an operator UI send into a pruned-but-reopened subagent session is
      // never misread as a spawn. Denial happens before markAcceptPending and
      // before any dedupe entry, so a retry after pressure clears
      // re-evaluates cleanly. (ACP spawns pre-create their session and are
      // gated in spawnAcpDirect instead.)
      if (!inlineUserTurnRejection) {
        const hasRegisteredRun =
          request.lane === CommandLane.Subagent && Boolean(getSubagentRunByChildSessionKey(canonicalKey));
        const isSeamClient = client?.connect?.client?.id === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT;
        // A durable session-input row is input for a session that already
        // exists (its dispatch refuses a missing one), never a spawn. A team
        // worker's wake takes the subagent lane (session-input/turn-lane.ts)
        // and has no registry run, so without this the first arm would read it
        // as one and the governor would refuse it under pressure, dropping a
        // teammate's message after its retries. The second arm still sees it.
        const isSessionInputRow = resolveAllowRemoteAuthorFromClient(client);
        const looksLikeSpawn =
          (request.lane === CommandLane.Subagent && !hasRegisteredRun && !isSessionInputRow) ||
          (isNewSession && isSeamClient && /:(subagent|acp):/.test(canonicalKey));
        if (looksLikeSpawn) {
          const admission = checkGovernor("subagent-spawn", {
            sessionKey: canonicalKey,
            idempotencyKey: idem,
            requesterSessionKey: spawnedByValue,
          });
          if (!admission.allow) {
            respond(
              false,
              undefined,
              errorShape(ErrorCodes.UNAVAILABLE, admission.reason ?? "spawn paused by the load governor", {
                retryable: true,
                ...(admission.retryAfterMs != null && {
                  retryAfterMs: admission.retryAfterMs,
                }),
              }),
            );
            return;
          }
        } else if (hasRegisteredRun && !isSessionInputRow) {
          // Control messages (steer/announce to a live child) must not starve
          // behind the narrowed subagent lane while the governor is shedding:
          // they are how load gets reduced. Reroute them to the nested lane
          // (exempt from narrowing) only while actively enforcing. A queued
          // row for a helper (a teammate's message, a wake) is its ordinary
          // work and stays on the subagent lane, narrowed like the rest.
          const governor = getResourceGovernorStatus();
          if (
            governor.enabled &&
            governor.mode === "enforce" &&
            (governor.posture === "shed" || governor.posture === "halt")
          ) {
            dispatchLane = CommandLane.Nested;
          }
        }
      }
      resolvedSessionId = sessionId;
      const canonicalSessionKey = canonicalKey;
      resolvedSessionKey = canonicalSessionKey;
      // Mark the turn accepted-but-not-yet-started as soon as the canonical key
      // is known -- BEFORE the updateSessionStore await below and the delivery
      // resolution -- so chat.activity / chat.history / the lifecycle push report
      // it as active "queued" work for the WHOLE accept->lifecycle:start window,
      // including this server-side processing time. (The stale-run watchdog
      // reconciles ~300ms after a send and would otherwise see the previous
      // turn's "stopped" during this window.) Every respond(false) early-return
      // below clears it so a rejected send leaves no marker; it is also cleared
      // on lifecycle:start/end, with a TTL backstop. See accept-pending.ts.
      if (!inlineUserTurnRejection) {
        markAcceptPending({ sessionKey: canonicalSessionKey, runId: idem });
      }
      const agentId = resolveAgentIdFromSessionKey(canonicalSessionKey);
      const mainSessionKey = resolveAgentMainSessionKey({ cfg, agentId });
      if (storePath) {
        // Bounded, not whole-map (#735). Multi-key because of the
        // migrate-and-prune. The patch applier is told the store path so its
        // label-uniqueness check is indexed rather than a scan of the map.
        const sendTarget = resolveGatewaySessionStoreTarget({
          cfg,
          key: requestedSessionKey,
        });
        let softwareSessionRaceRefusal: string | undefined;
        const persisted = await updateSessionStoreKeys({
          storePath,
          caller: "gateway:agent-send",
          sessionKeys: sendTarget.storeKeys,
          mutate: async (store) => {
            const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
              cfg,
              key: requestedSessionKey,
              store,
            });
            const existingStoreEntry = store[primaryKey];
            if (isSoftwareCaller && existingStoreEntry) {
              if (
                existingStoreEntry.ownerAuthority === true ||
                existingStoreEntry.messageOrigin !== "api" ||
                existingStoreEntry.startedBy !== softwareSessionStarter
              ) {
                softwareSessionRaceRefusal = "Software callers may only target sessions they started.";
                return existingStoreEntry;
              }
            }
            const nonOwnerAppNewSession = !existingStoreEntry && appIsTheOperator(client) === false;
            const patchForWrite =
              isSoftwareCaller && !existingStoreEntry && softwareSessionStarter
                ? {
                    ...nextEntryPatch,
                    messageOrigin: "api" as const,
                    startedBy: softwareSessionStarter,
                  }
                : nonOwnerAppNewSession
                  ? {
                      ...nextEntryPatch,
                      messageOrigin: "api" as const,
                    }
                  : nextEntryPatch;
            const patched = mergeSessionEntry(existingStoreEntry, patchForWrite);
            const withSkills =
              startSkills && !inlineUserTurnRejection
                ? { ...patched, loadedSkills: pinStartSkills(patched.loadedSkills, startSkills) }
                : patched;
            // Auto chooses only for a chat with no pin: a chat already pinned keeps it.
            // The operator's own start is theirs, so an agent's unspent start no longer speaks for the chat.
            const merged =
              startOnAuto && !inlineUserTurnRejection && !withSkills.modelOverride
                ? (() => {
                    const { autoModelStartedByAgent: _agentStart, ...operatorStart } = withSkills;
                    return { ...operatorStart, autoModelPending: true as const };
                  })()
                : withSkills;
            store[primaryKey] = merged;
            // Bake start-time session overrides into the (possibly brand-new)
            // entry via the same validated applier sessions.patch uses, so the
            // first turn -- and every later turn -- runs in the chosen mode. No
            // /model command turn, no second round-trip. On a bad value we leave
            // the merged entry and surface the error after persistence.
            if (sessionOverridesPatch && !inlineUserTurnRejection) {
              const applied = await applySessionsPatchToStore({
                cfg,
                store,
                storePath,
                storeKey: primaryKey,
                patch: { key: primaryKey, ...sessionOverridesPatch },
                loadGatewayModelCatalog: context.loadGatewayModelCatalog,
              });
              if (!applied.ok) {
                sessionOverridesError = applied.error;
                return merged;
              }
              sessionOverridesChanges = applied.changes;
              // A refused model switch is not a hard failure: the applier kept
              // the current model, so let the turn run after recording the
              // refusal in transcript order instead of dropping the send.
              if (applied.modelRefused) {
                sessionOverridesModelRefused = applied.modelRefused;
              }
              return applied.entry;
            }
            return merged;
          },
        });
        if (softwareSessionRaceRefusal) {
          clearAcceptPending({ sessionKey: canonicalSessionKey, runId: idem });
          respond(false, undefined, platformCallerManageWsError(softwareSessionRaceRefusal));
          return;
        }
        sessionEntry = persisted;
      }
      if (inlineUserTurnRejection) {
        try {
          const result = await appendInlineUserTurnRejectionSystemEntry({
            sessionKey: canonicalSessionKey,
            rejection: inlineUserTurnRejection,
            idempotencyKey: `${idem}:inline-user-turn-rejected`,
            ...(sessionEntry ? { sessionEntry } : {}),
            ...(storePath ? { storePath } : {}),
            agentId,
          });
          if (!result.ok) {
            context.logGateway.warn(
              `inline user-turn rejection persistence failed: ${result.error ?? "unknown error"}`,
            );
          } else {
            if (isNewSession) {
              emitSessionsChanged(context, {
                sessionKey: canonicalSessionKey,
                reason: "create",
              });
            }
            emitSessionsChanged(context, {
              sessionKey: canonicalSessionKey,
              reason: "send",
            });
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
      if (sessionOverridesError) {
        clearAcceptPending({ sessionKey: canonicalSessionKey, runId: idem });
        respond(false, undefined, sessionOverridesError);
        return;
      }
      if (sessionOverridesChanges) {
        announceSessionSettingsChange({
          sessionKey: canonicalSessionKey,
          delta: sessionOverridesChanges,
        });
      }
      if (sessionOverridesModelRefused) {
        const appended = await appendModelFitRefusalSystemEntry({
          sessionKey: canonicalSessionKey,
          refusal: sessionOverridesModelRefused,
          idempotencyKey: `${idem}:model-refused:${sessionOverridesModelRefused.candidate}`,
          ...(sessionEntry ? { sessionEntry } : {}),
          ...(storePath ? { storePath } : {}),
          agentId,
        });
        if (!appended.ok) {
          clearAcceptPending({ sessionKey: canonicalSessionKey, runId: idem });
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
      if (sessionEntry?.sessionId) {
        recordChatGeneration({
          sessionKey: canonicalSessionKey,
          agentId,
          sessionId: sessionEntry.sessionId,
          playerOneSessionVersion: sessionEntry.playerOneSessionVersion,
          warn: (message) => context.logGateway.warn(message),
        });
      }
      if (canonicalSessionKey === mainSessionKey || canonicalSessionKey === "global") {
        context.addChatRun(idem, {
          sessionKey: canonicalSessionKey,
          clientRunId: idem,
        });
        if (requestedBestEffortDeliver === undefined) {
          bestEffortDeliver = true;
        }
      }
      registerAgentRunContext(idem, {
        sessionKey: canonicalSessionKey,
        ...(initiatorConnId ? { initiatorConnId } : {}),
        ...(inputProvenance ? { inputProvenance } : {}),
        ...(inputSystemEntry ? { inputSystemEntry } : {}),
        ...(request.queuedAt !== undefined ? { queuedAt: request.queuedAt } : {}),
        ...(teamChat
          ? {
              teamChat: {
                ...teamChat,
                runId: teamChatRunId,
                sessionKey: canonicalSessionKey,
              },
            }
          : {}),
      });
    }

    const runId = idem;
    const connId = typeof client?.connId === "string" ? client.connId : undefined;
    const wantsToolEvents = hasGatewayClientCap(client?.connect?.caps, GATEWAY_CLIENT_CAPS.TOOL_EVENTS);
    if (connId && wantsToolEvents) {
      context.registerToolEventRecipient(runId, connId);
      // Register for any other active runs *in the same session* so
      // late-joining clients (e.g. page refresh mid-response) receive
      // in-progress tool events without leaking cross-session data.
      for (const [activeRunId, active] of context.chatAbortControllers) {
        if (activeRunId !== runId && active.sessionKey === requestedSessionKey) {
          context.registerToolEventRecipient(activeRunId, connId);
        }
      }
    }

    const wantsDelivery = request.deliver === true;
    const explicitTo =
      typeof request.replyTo === "string" && request.replyTo.trim()
        ? request.replyTo.trim()
        : typeof request.to === "string" && request.to.trim()
          ? request.to.trim()
          : undefined;
    const explicitThreadId =
      typeof request.threadId === "string" && request.threadId.trim() ? request.threadId.trim() : undefined;
    const turnSourceChannel =
      typeof request.channel === "string" && request.channel.trim() ? request.channel.trim() : undefined;
    const turnSourceTo = typeof request.to === "string" && request.to.trim() ? request.to.trim() : undefined;
    const turnSourceAccountId =
      typeof request.accountId === "string" && request.accountId.trim() ? request.accountId.trim() : undefined;
    const deliveryPlan = resolveAgentDeliveryPlan({
      cfg,
      sessionKey: requestedSessionKey,
      sessionEntry,
      requestedChannel: request.replyChannel ?? request.channel,
      explicitTo,
      explicitThreadId,
      accountId: request.replyAccountId ?? request.accountId,
      wantsDelivery,
      turnSourceChannel,
      turnSourceTo,
      turnSourceAccountId,
      turnSourceThreadId: explicitThreadId,
    });

    let resolvedChannel = deliveryPlan.resolvedChannel;
    let deliveryTargetMode = deliveryPlan.deliveryTargetMode;
    let resolvedAccountId = deliveryPlan.resolvedAccountId;
    let resolvedTo = deliveryPlan.resolvedTo;
    let effectivePlan = deliveryPlan;

    if (wantsDelivery && resolvedChannel === INTERNAL_MESSAGE_CHANNEL) {
      const cfgResolved = cfgForAgent ?? cfg;
      try {
        const selection = await resolveMessageChannelSelection({
          cfg: cfgResolved,
        });
        resolvedChannel = selection.channel;
        deliveryTargetMode = deliveryTargetMode ?? "implicit";
        effectivePlan = {
          ...deliveryPlan,
          resolvedChannel,
          deliveryTargetMode,
          resolvedAccountId,
        };
      } catch (err) {
        if (resolvedSessionKey) {
          clearAcceptPending({ sessionKey: resolvedSessionKey, runId: idem });
        }
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, String(err)));
        return;
      }
    }

    if (!resolvedTo && isDeliverableMessageChannel(resolvedChannel)) {
      const cfgResolved = cfgForAgent ?? cfg;
      const fallback = resolveAgentOutboundTarget({
        cfg: cfgResolved,
        plan: effectivePlan,
        targetMode: deliveryTargetMode ?? "implicit",
        validateExplicitTarget: false,
      });
      if (fallback.resolvedTarget?.ok) {
        resolvedTo = fallback.resolvedTo;
      }
    }

    if (wantsDelivery && resolvedChannel === INTERNAL_MESSAGE_CHANNEL) {
      if (resolvedSessionKey) {
        clearAcceptPending({ sessionKey: resolvedSessionKey, runId: idem });
      }
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "delivery channel is required: pass --channel/--reply-channel or use a main session with a previous channel",
        ),
      );
      return;
    }

    const normalizedTurnSource = normalizeMessageChannel(turnSourceChannel);
    const turnSourceMessageChannel =
      normalizedTurnSource && isGatewayMessageChannel(normalizedTurnSource) ? normalizedTurnSource : undefined;
    // The turn happens where the person wrote it. A message typed in the web
    // chat is a web chat turn even in a chat whose replies are pinned to a
    // channel (the main chat a Telegram DM lands in): the delivery route above
    // stays the channel's, but the run is told it is on the web, so it loads
    // the web chat's skill, may speak with `audio_say` and write progress
    // notes, and its reply is drawn where it was asked. The Player One chat page is
    // a chat UI by its client id, not by the legacy webchat mode, so the check
    // is the same one the provenance above makes; without it every web turn
    // in such a chat ran as the channel's (mai, 2026-10-02).
    const originMessageChannel =
      turnSourceMessageChannel ??
      (chatUiClient || (client?.connect && isWebchatConnect(client.connect))
        ? INTERNAL_MESSAGE_CHANNEL
        : resolvedChannel);

    const deliver = request.deliver === true && resolvedChannel !== INTERNAL_MESSAGE_CHANNEL;
    const resolvedThreadId = explicitThreadId ?? deliveryPlan.resolvedThreadId;
    if (resolvedSessionKey) {
      registerAgentRunContext(idem, {
        sessionKey: resolvedSessionKey,
        ...(initiatorConnId ? { initiatorConnId } : {}),
        ...(inputSystemEntry ? { inputSystemEntry } : {}),
        delivery: {
          deliver,
          channel: resolvedChannel,
          ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
          ...(resolvedTo ? { to: resolvedTo } : {}),
          ...(resolvedThreadId !== undefined ? { threadId: resolvedThreadId } : {}),
          ...(resolvedGroupId ? { groupId: resolvedGroupId } : {}),
          ...(resolvedGroupChannel ? { groupChannel: resolvedGroupChannel } : {}),
          ...(resolvedGroupSpace ? { groupSpace: resolvedGroupSpace } : {}),
        },
      });
    }

    let primaryOperatorTurn = false;
    if (resolvedSessionKey && inputProvenance?.kind === "external_user") {
      try {
        const externalAgentId = resolveAgentIdFromSessionKey(resolvedSessionKey);
        await recordExternalUserActivity({
          sessionKey: resolvedSessionKey,
          agentId: externalAgentId,
        });
        if (
          shouldRecordAgentParticipation({
            inputProvenanceKind: inputProvenance?.kind,
            ownerAuthoritySource: ownerAuthority.source,
          })
        ) {
          try {
            await recordOperatorParticipation({
              sessionKey: resolvedSessionKey,
              agentId: externalAgentId,
              client,
            });
            primaryOperatorTurn = isPrimaryOwnerClient(client);
          } catch (error) {
            context.logGateway.warn(
              `operator participation index failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        // File the session under the Project its binding names. Inbound channel
        // messages carry no Project of their own, so without this they resolve
        // to the default one -- which is not somewhere a customer-facing agent
        // usually belongs, leaving its conversations listed nowhere the operator
        // looks. Stamp only when unset: an operator or agent who has since moved
        // the chat keeps that decision.
        if (!hasSessionProjectAssignment(resolvedSessionKey)) {
          const projectId = resolveInboundSessionProjectId({
            cfg,
            agentId: externalAgentId,
            channel: resolvedChannel,
            accountId: resolvedAccountId,
          });
          if (projectId !== DEFAULT_PROJECT_ID) {
            setSessionProjectId(resolvedSessionKey, projectId);
          }
        }
      } catch (error) {
        context.logGateway.warn(
          `external-user activity index failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const accepted = {
      runId,
      status: "accepted" as const,
      acceptedAt: Date.now(),
    };
    traceChat("agent.send.acknowledged", {
      sessionKey: resolvedSessionKey,
      requestedSessionKey,
      clientId: idem,
      runId,
    });
    // Store an in-flight ack so retries do not spawn a second run.
    setGatewayDedupeEntry({
      dedupe: context.dedupe,
      key: `agent:${idem}`,
      entry: {
        ts: Date.now(),
        ok: true,
        payload: accepted,
      },
    });
    if (resolvedSessionKey && !isSessionInputDispatch) {
      recordAcceptedClientMessageIds({
        sessionKey: resolvedSessionKey,
        candidateIds: [idem, clientMessageId],
      });
    }
    respond(true, accepted, undefined, { runId });

    // Nested-lane requests are internal A2A/agent-step deliveries (sessions_send,
    // ping-pong replies); they must not re-arm a completed child's completion
    // announces by re-registering its run.
    if (resolvedSessionKey && request.lane !== CommandLane.Nested) {
      reactivateCompletedSubagentSession({
        sessionKey: resolvedSessionKey,
        runId,
      });
    }

    if (requestedSessionKey && resolvedSessionKey && isNewSession) {
      emitSessionsChanged(context, {
        sessionKey: resolvedSessionKey,
        reason: "create",
      });
    }
    if (resolvedSessionKey) {
      emitSessionsChanged(context, {
        sessionKey: resolvedSessionKey,
        reason: "send",
      });
    }

    // A capability-routed subagent keeps its logical role across idle wakes and
    // later runs. A caller can still supply a scope for this run explicitly.
    const routingScope = request.routingScope?.trim() || sessionEntry?.subagentRoutingScope?.trim() || undefined;
    const routingSurface = request.routing?.surface?.trim() || undefined;
    const routingVoiceMode = request.routing?.voiceMode;
    const routingAccount = request.routingAccount?.provider?.trim() ? request.routingAccount : undefined;
    const hasExplicitRouting =
      routingScope !== undefined ||
      routingSurface !== undefined ||
      typeof routingVoiceMode === "boolean" ||
      routingAccount !== undefined;

    if (resolvedSessionKey && chatUiClient && !uiPress) {
      // A jailed agent's chat: the operator's web uploads move into the chat's
      // own folder, where its run can read them. Only the chat UI's own send:
      // a card press never carries an upload, and a channel's press reaches
      // this door too.
      message = await placeJailedChatWebUploads({ cfg, sessionKey: resolvedSessionKey, message });
    }
    dispatchAgentRunFromGateway({
      client,
      ingressOpts: {
        message,
        images,
        provider: providerOverride,
        model: modelOverride,
        to: resolvedTo,
        sessionId: resolvedSessionId,
        sessionKey: resolvedSessionKey,
        thinking: request.thinking,
        deliver,
        deliveryTargetMode,
        channel: resolvedChannel,
        accountId: resolvedAccountId,
        threadId: resolvedThreadId,
        runContext: {
          messageChannel: originMessageChannel,
          accountId: resolvedAccountId,
          turnSource: {
            provider: originMessageChannel,
            ...(turnSourceAccountId ? { accountId: turnSourceAccountId } : {}),
            ...(turnSourceTo ? { to: turnSourceTo } : {}),
            ...(explicitThreadId !== undefined ? { threadId: explicitThreadId } : {}),
          },
          groupId: resolvedGroupId,
          groupChannel: resolvedGroupChannel,
          groupSpace: resolvedGroupSpace,
          currentThreadTs: resolvedThreadId != null ? String(resolvedThreadId) : undefined,
          // An explicit run scope beats the stored subagent capability, which
          // beats session-key derivation in the agent command.
          ...(hasExplicitRouting
            ? {
                routing: {
                  ...(routingScope ? { scope: routingScope } : {}),
                  ...(routingAccount ? { account: routingAccount } : {}),
                  ...(routingSurface ? { surface: routingSurface } : {}),
                  ...(typeof routingVoiceMode === "boolean" ? { voiceMode: routingVoiceMode } : {}),
                },
              }
            : {}),
        },
        groupId: resolvedGroupId,
        groupChannel: resolvedGroupChannel,
        groupSpace: resolvedGroupSpace,
        spawnedBy: spawnedByValue,
        timeout: request.timeout?.toString(),
        bestEffortDeliver,
        messageChannel: originMessageChannel,
        runId,
        lane: dispatchLane,
        extraSystemPrompt: request.extraSystemPrompt,
        internalEvents: request.internalEvents,
        inputSystemEntry,
        inputSystemEntries: request.inputSystemEntries,
        suppressAssistantDisplay: request.suppressAssistantDisplay,
        clientMessageId,
        ...(request.queuedAt !== undefined ? { queuedAt: request.queuedAt } : {}),
        inputProvenance,
        engramAdmission,
        teamChat: teamChat
          ? {
              ...teamChat,
              runId: teamChatRunId,
              sessionKey: resolvedSessionKey,
            }
          : undefined,
        // Internal-only: allow workspace override for spawned subagent runs.
        workspaceDir: resolveIngressWorkspaceOverrideForSpawnedRun({
          spawnedBy: spawnedByValue,
          workspaceDir: sessionEntry?.spawnedWorkspaceDir,
        }),
        senderIsOwner,
        ownerAuthoritySource: ownerAuthority.source,
        ...(primaryOperatorTurn ? { primaryOperatorTurn: true } : {}),
        // Nor an inline directive: inter-session, internal-system, system-entry,
        // team-chat, remote-peer, non-owner app, and card-press turns are words
        // to the model, never operator slash directives (T-1205).
        ...(textMayCommand &&
        !uiPress &&
        !internalSystemEntryTurn &&
        !teamChat &&
        inputProvenanceAllowsCommands(inputProvenance)
          ? {}
          : { parseInlineDirectives: false }),
        // The press, as the user entry records it (`__playerOne.uiResponse`).
        ...(uiPress ? { uiResponse: uiPress.stamp } : {}),
        allowModelOverride,
        allowPassthroughSession: runtimeAgentId === FALLBACK_AGENT_ID,
        // Agent RPC runs execute inside the runtime and must use its pinned
        // plugin tool registry, even if provider discovery ran more recently.
        allowGatewaySubagentBinding: true,
      },
      runId,
      idempotencyKey: idem,
      respond,
      context,
      // A press whose turn is completed without a dispatch never reached the
      // agent: the card goes back to open. A dispatch that fails answers
      // false, which the wrapper above already turns into a release.
      ...(uiPress ? { onDropped: () => uiPress?.release() } : {}),
    });
  },
  "agent.identity.get": ({ params, respond }) => {
    if (!validateAgentIdentityParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid agent.identity.get params: ${formatValidationErrors(validateAgentIdentityParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    const agentIdRaw = typeof p.agentId === "string" ? p.agentId.trim() : "";
    const sessionKeyRaw = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    let agentId = agentIdRaw ? normalizeAgentId(agentIdRaw) : undefined;
    if (sessionKeyRaw) {
      if (classifySessionKeyShape(sessionKeyRaw) === "malformed_agent") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid agent.identity.get params: malformed session key "${sessionKeyRaw}"`,
          ),
        );
        return;
      }
      const resolved = resolveAgentIdFromSessionKey(sessionKeyRaw);
      if (agentId && resolved !== agentId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid agent.identity.get params: agent "${agentIdRaw}" does not match session key agent "${resolved}"`,
          ),
        );
        return;
      }
      agentId = resolved;
    }
    const cfg = loadConfig();
    // An agent the caller ASKED ABOUT must exist. `resolveAssistantIdentity`
    // is a renderer: given an unknown id it falls through to
    // DEFAULT_ASSISTANT_IDENTITY, so without this guard the RPC answered a
    // fabricated `{ name: "Assistant", avatar: "A" }` for an agent that had
    // never existed, or had been deleted (verify-44's refusal audit). That is
    // right for the resolver -- a chat with no agent still needs a name to
    // paint -- and wrong for a lookup.
    //
    // Only when the caller NAMED one. With neither `agentId` nor `sessionKey`
    // this method answers for the default agent, and on a config with no
    // agents.list that default is "main" and is legitimately unregistered, so
    // a blanket check would refuse a fresh install its own identity.
    //
    // The two exemptions are the ones the agent RPCs above already make:
    // the fallback and Engram agents are system runtime ids that are not in
    // agents.list, and an ACP session key names an agent the ACP layer owns.
    if (agentId) {
      const isSystemRuntimeAgent = agentId === FALLBACK_AGENT_ID || isEngramAgentId(agentId);
      const isAcpOwned = Boolean(sessionKeyRaw) && isAcpSessionKey(sessionKeyRaw);
      if (!isSystemRuntimeAgent && !isAcpOwned && !isRegisteredAgentId(cfg, agentId)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `invalid agent.identity.get params: unknown agent id "${agentId}"`),
        );
        return;
      }
    }
    const identity = resolveAssistantIdentity({ cfg, agentId });
    const avatarValue =
      resolveAssistantAvatarUrl({
        avatar: identity.avatar,
        agentId: identity.agentId,
        basePath: cfg.gateway?.controlUi?.basePath,
      }) ?? identity.avatar;
    respond(true, { ...identity, avatar: avatarValue }, undefined);
  },
  "agent.wait": async ({ params, respond, context }) => {
    if (!validateAgentWaitParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid agent.wait params: ${formatValidationErrors(validateAgentWaitParams.errors)}`,
        ),
      );
      return;
    }
    const p = params;
    const runId = (p.runId ?? "").trim();
    const timeoutMs =
      typeof p.timeoutMs === "number" && Number.isFinite(p.timeoutMs) ? Math.max(0, Math.floor(p.timeoutMs)) : 30_000;
    // Agent RPC runs register in chatAbortControllers too (so chat.abort can
    // stop them) -- the origin marker tells the two kinds apart. Guarding on
    // bare .has(runId) here made an in-flight AGENT run read as "chat run
    // active", which flipped the dedupe reader into serving a stale completed
    // chat: snapshot while the agent run was still executing.
    const activeRun = context.chatAbortControllers.get(runId);
    const hasActiveAgentRun = activeRun?.origin === "agent";
    const hasActiveChatRun = Boolean(activeRun) && !hasActiveAgentRun;

    const cachedGatewaySnapshot = readTerminalSnapshotFromGatewayDedupe({
      dedupe: context.dedupe,
      runId,
      ignoreAgentTerminalSnapshot: hasActiveChatRun,
      ignoreChatTerminalSnapshot: hasActiveAgentRun,
    });
    if (cachedGatewaySnapshot) {
      respond(true, {
        runId,
        status: cachedGatewaySnapshot.status,
        waitExpired: false,
        startedAt: cachedGatewaySnapshot.startedAt,
        endedAt: cachedGatewaySnapshot.endedAt,
        error: cachedGatewaySnapshot.error,
        ...(cachedGatewaySnapshot.failoverReason ? { failoverReason: cachedGatewaySnapshot.failoverReason } : {}),
        ...(cachedGatewaySnapshot.cooldownResetAt !== undefined
          ? { cooldownResetAt: cachedGatewaySnapshot.cooldownResetAt }
          : {}),
        ...(cachedGatewaySnapshot.errorCode ? { errorCode: cachedGatewaySnapshot.errorCode } : {}),
      });
      return;
    }

    const lifecycleAbortController = new AbortController();
    const dedupeAbortController = new AbortController();
    const lifecyclePromise = waitForAgentJob({
      runId,
      timeoutMs,
      signal: lifecycleAbortController.signal,
      // When ANY run is active with the same runId (chat.send or agent RPC),
      // ignore cached lifecycle snapshots: they describe a PREVIOUS run that
      // reused the id (an in-flight agent run may not have emitted its
      // lifecycle start yet, so the registry can still hold the old terminal
      // snapshot). Wait for fresh lifecycle events instead.
      ignoreCachedSnapshot: hasActiveChatRun || hasActiveAgentRun,
    });
    const dedupePromise = waitForTerminalGatewayDedupe({
      dedupe: context.dedupe,
      runId,
      timeoutMs,
      signal: dedupeAbortController.signal,
      ignoreAgentTerminalSnapshot: hasActiveChatRun,
      ignoreChatTerminalSnapshot: hasActiveAgentRun,
    });

    const first = await Promise.race([
      lifecyclePromise.then((snapshot) => ({
        source: "lifecycle" as const,
        snapshot,
      })),
      dedupePromise.then((snapshot) => ({
        source: "dedupe" as const,
        snapshot,
      })),
    ]);

    let snapshot: AgentWaitTerminalSnapshot | Awaited<ReturnType<typeof waitForAgentJob>> = first.snapshot;
    if (snapshot) {
      if (first.source === "lifecycle") {
        dedupeAbortController.abort();
      } else {
        lifecycleAbortController.abort();
      }
    } else {
      snapshot = first.source === "lifecycle" ? await dedupePromise : await lifecyclePromise;
      lifecycleAbortController.abort();
      dedupeAbortController.abort();
    }

    if (!snapshot) {
      // A run still waiting in a lane to start says so, and behind how many:
      // without this the wait expired with no reason (protocol test 3, 91 s).
      const queued = readQueuedRun(runId);
      respond(true, {
        runId,
        status: "timeout",
        waitExpired: true,
        ...(queued ? { queued } : {}),
      });
      return;
    }
    respond(true, {
      runId,
      status: snapshot.status,
      waitExpired: false,
      startedAt: snapshot.startedAt,
      endedAt: snapshot.endedAt,
      error: snapshot.error,
      ...(snapshot.failoverReason ? { failoverReason: snapshot.failoverReason } : {}),
      ...(snapshot.cooldownResetAt !== undefined ? { cooldownResetAt: snapshot.cooldownResetAt } : {}),
      ...(snapshot.errorCode ? { errorCode: snapshot.errorCode } : {}),
    });
  },
};
