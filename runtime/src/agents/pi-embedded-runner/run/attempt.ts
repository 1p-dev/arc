import fs from "node:fs/promises";
import os from "node:os";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  resolveTelegramInlineButtonsScope,
  resolveTelegramReactionLevel,
} from "../../../../extensions/telegram/api.js";
import { createRemoteSpeakerResolver } from "../../../a2a/conversation/speaker-label.js";
// The runtime's own prompt hooks register onto the hook runner from here (plugin-migration
// chunk 22): this is the module that asks the runner for `before_prompt_build`, and no
// plugin-sdk seam reaches it, so the builder's cone stays out of every plugin's graph.
import "../../prompt/register-core-hooks.js";
import { resolveSentryPrompt } from "../../../auto-reply/sentry.js";
import { LEGACY_CUSTOM_TYPES } from "../../../canon/legacy-names.js";
import { consultDispatchFault } from "../../../canon/provider-result.js";
import { recordEngramSessionContextChat } from "../../../chat-catalog/store.js";
import { resolveChannelCapabilities } from "../../../config/channel-capabilities.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { getSessionEntry, resolveStorePath, updateSessionStoreEntry } from "../../../config/sessions.js";
import type { ModelInitiatedBy } from "../../../config/sessions/types.js";
import type { ModelCompatConfig } from "../../../config/types.models.js";
import { resolveEngramPromptBuildResult } from "../../../engram/prompt-boundary.js";
import {
  clampEngramTools,
  isEngramAgentId,
  resolveGenericPluginHookRunner,
  shouldAppendMidTurnPrompt,
} from "../../../engram/runtime-policy.js";
import { FALLBACK_AGENT_ID } from "../../../gateway/http-utils.js";
import { promptSuppressSections } from "../../../infra/boot-state.js";
import { getMachineDisplayName } from "../../../infra/machine-name.js";
import {
  ensureBoundCredentialGuard,
  ensureGlobalUndiciEnvProxyDispatcher,
  ensureGlobalUndiciStreamTimeouts,
} from "../../../infra/net/undici-global-dispatcher.js";
import { falseIfNotFound } from "../../../infra/path-guards.js";
import { withoutOperatorDeviceEntries } from "../../../infra/sidekick-session-lines.js";
import { noteDiagnosticSessionProgress } from "../../../logging/diagnostic.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import { MAX_IMAGE_BYTES } from "../../../media/constants.js";
import { resolveSignalReactionLevel } from "../../../plugin-sdk/signal.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import type { PluginInstanceIdentity } from "../../../plugins/plugin-instance.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforeAgentStartResult,
  PluginHookBeforePromptBuildResult,
} from "../../../plugins/types.js";
import { isCronSessionKey, isSubagentSessionKey } from "../../../routing/session-key.js";
import { recordSessionCompactionPolicy } from "../../../sessions/context-usage.js";
import { isToolsLoadContinuationInputProvenance } from "../../../sessions/input-provenance.js";
import { createModelCopyCapture } from "../../../sessions/model-copy-capture.js";
import { openSessionManagerOffLoop } from "../../../sessions/session-manager-open.js";
import { rehydrateTailSessionManagerFromDisk } from "../../../sessions/session-manager-tail.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { buildTtsSystemPromptHint } from "../../../tts/tts.js";
import { resolveUserPath } from "../../../utils.js";
import { normalizeMessageChannel } from "../../../utils/message-channel.js";
import { isReasoningTagProvider } from "../../../utils/provider-utils.js";
import {
  telephonyModelCaptureEnabled,
  wrapStreamFnTelephonyModelCapture,
} from "../../../voice/telephony/model-capture.js";
import { makeAbortReason, readAbortReason } from "../../abort-reason.js";
import { resolvePlayerOneCodingAgentDir } from "../../agent-paths.js";
import { resolveSessionAgentIds } from "../../agent-scope.js";
import { isBedrockConverseApi } from "../../amazon-bedrock-region.js";
import { runAnswerFactsOf } from "../../answer-target-of-run.js";
import { createAnthropicPayloadLogger } from "../../anthropic-payload-log.js";
import { createAnthropicVertexStreamFnForModel } from "../../anthropic-vertex-stream.js";
import {
  analyzeBootstrapBudget,
  buildBootstrapPromptWarning,
  buildBootstrapTruncationReportMeta,
  buildBootstrapInjectionStats,
} from "../../bootstrap-budget.js";
import { makeBootstrapWarn, resolveBootstrapContextForRun } from "../../bootstrap-files.js";
import { noteCacheLifetime } from "../../cache-break-monitor.js";
import { createCacheTrace } from "../../cache-trace.js";
import { listChannelSupportedActions, resolveChannelMessageToolHints } from "../../channel-tools.js";
import { isMeasuredBasePrompt, readSessionBasePrompt } from "../../compaction-base-prompt.js";
import {
  estimateCompactionImmutablePromptTokens,
  resolveCompactionBoundaries,
  type CompactionBoundaries,
} from "../../compaction-boundaries.js";
import type { CompactionCacheCallTransport } from "../../compaction-cache-call-transport.js";
import {
  createPlayerOneCompactionScheduler,
  isPlayerOneCompactionSafeSeamPause,
  type PlayerOneCompactionRequest,
  type PlayerOneCompactionSafeSeamPause,
} from "../../compaction-scheduler.js";
import { resolveCompactionSettings } from "../../compaction-settings.js";
import { resolveCompactionSummarySize } from "../../compaction-summary-size.js";
import {
  createCompactionWarningMonitor,
  emitCompactionWarning,
  resolveCompactionWarningRuntimeState,
} from "../../compaction-warning.js";
import { resolveCompactionCharsPerToken } from "../../compaction.js";
import {
  type ContextNoticeActions,
  createContextNoticeMonitor,
  emitContextNotice,
  turnMayPin,
  warmContextNoticeDelivery,
} from "../../context-notices.js";
import { isConfiguredProviderModelWindowUnknown } from "../../context-window-guard.js";
import { ensureCustomApiRegistered } from "../../custom-api-registry.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../defaults.js";
import { createNativeExecRepoNudgeHook, isContextSearchReachable } from "../../exec-repo-nudge.js";
import { isTimeoutError } from "../../failover-error.js";
import { isAgentRunTimeoutUnbounded } from "../../lanes.js";
import { resolveModelAuthMode } from "../../model-auth.js";
import { resolveToolCallArgumentsEncoding } from "../../model-compat.js";
import { resolveImageSanitizationLimits } from "../../model-image-limits.js";
import { normalizeProviderId, resolveDefaultModelForAgent } from "../../model-selection.js";
import { supportsModelTools } from "../../model-tool-support.js";
import { createConfiguredOllamaStreamFn } from "../../ollama-stream.js";
import {
  createOpenAIWebSocketStreamFn,
  OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT,
  releaseWsSession,
} from "../../openai-ws-stream.js";
import { resolveOwnerDisplaySetting } from "../../owner-display.js";
import { createHeadlessAgentSession } from "../../pi-agent-session.runtime.js";
import { streamSimple } from "../../pi-api-registry.js";
import { createBundleLspToolRuntime } from "../../pi-bundle-lsp-runtime.js";
import { createBundleMcpToolRuntime } from "../../pi-bundle-mcp-tools.js";
import {
  downgradeOpenAIFunctionCallReasoningPairs,
  isCloudCodeAssistFormatError,
  mergeConsecutiveUserMessages,
  resolveBootstrapMaxChars,
  resolveBootstrapPromptTruncationWarningMode,
  resolveBootstrapTotalMaxChars,
  sanitizeAnthropicErrorToolResults,
  validateAnthropicTurns,
  validateGeminiTurns,
} from "../../pi-embedded-helpers.js";
import { subscribeEmbeddedPiSession } from "../../pi-embedded-subscribe.js";
import { ensureRuntimeAuthForModel, installRuntimeApiKeyResolver } from "../../pi-model-discovery.js";
import { createPreparedEmbeddedPiSettingsManager } from "../../pi-project-settings.js";
import { applyPiAutoCompactionGuard, isPlayerOneManagedCompactionMode } from "../../pi-settings.js";
import { toClientToolDefinitions } from "../../pi-tool-definition-adapter.js";
import { installToolResultErrorAlignment } from "../../pi-tool-result-error.js";
import { createPlayerOneCodingTools, resolveToolLoopDetectionConfig } from "../../pi-tools.js";
import { readPreCompactionPinsForSession } from "../../pins/pre-compaction-pins.js";
import { turnOriginIsOperator } from "../../pins/turn-origin-is-operator.js";
import { resolveSoundReach } from "../../played-sound.js";
import { readAgentJailStatus } from "../../policy/local-resource-principal.js";
import { PASSTHROUGH_AGENT_ID } from "../../policy/system-agents.js";
import { wrapStreamFnPromptShapeLog } from "../../prompt-shape-log.js";
import { agentTypeLineEntry, readAgentTypeForChat, recordedAgentType } from "../../prompt/agent-type-line.js";
import { isOutsideOwnerViewTurn, operatorTimeZoneForTurn } from "../../prompt/operator-section.js";
import { sidekickEntriesHiddenFrom } from "../../prompt/sidekick-lines.js";
import { resolveProviderCapabilities } from "../../provider-capabilities.js";
import { getDiscoveredModelMetadata } from "../../providers/discovered-model-metadata.js";
import { createOutboundTransportStreamWrapper, OutboundTransportError } from "../../providers/outbound-transport.js";
import { withStreamAuthProfileId } from "../../providers/served-model-capture.js";
import { isVirtualAccountProfileId, type VirtualAccountFailureTrace } from "../../providers/virtual-account-adapter.js";
import { withRequestContractStream } from "../../request-contract.js";
import { resolveSandboxContext } from "../../sandbox.js";
import { resolveSandboxRuntimeStatus } from "../../sandbox/runtime-status.js";
import { refreshAndPersistSessionFileRepairWatermark, repairSessionFileIfNeeded } from "../../session-file-repair.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  dropFailedAssistantTurns,
  sanitizeToolUseResultPairing,
  stripTrailingAssistantPrefillTurns,
} from "../../session-transcript-repair.js";
import { acquireSessionWriteLock, resolveSessionLockMaxHoldFromTimeout } from "../../session-write-lock.js";
import { detectRuntimeShell } from "../../shell-utils.js";
import { applySkillEnvOverrides, applySkillEnvOverridesFromSnapshot, resolveSkillsPromptForRun } from "../../skills.js";
import { flushPendingMidTurnSteersForSession, resolveMidTurnSteerLostReason } from "../../steering-pending.js";
import { buildMidTurnSteeringPromptSection } from "../../steering.js";
import { finalizeSystemMessagesForModel, prepareSystemMessagesForModel } from "../../system-message-context.js";
import { buildSystemPromptParams } from "../../system-prompt-params.js";
import { buildSystemPromptReport } from "../../system-prompt-report.js";
import { drainPendingTeamChatPostsIntoSessionManager } from "../../team-chat/post-delivery.js";
import { createTestHarnessContextWrapper } from "../../test-harness/stream-wrapper.js";
import { sanitizeToolCallIdsForCloudCodeAssist } from "../../tool-call-id.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../../tool-fs-policy.js";
import { normalizeToolName } from "../../tool-policy.js";
import { turnCanUnmask } from "../../tool-result-mask/mask.js";
import { buildTurnAllowDropLog } from "../../tools/policy/turn-allow-drop.js";
import { resolveTurnToolDispatch, type TurnToolUniverseOptions } from "../../tools/policy/turn-allow-list.js";
import { neutraliseLegacyUserPromptResponseMarkers } from "../../tools/user-prompt-verify.js";
import type { TranscriptPolicy } from "../../transcript-policy.js";
import { resolveTranscriptPolicy } from "../../transcript-policy.js";
import { derivePromptTokens, hasNonzeroUsage, normalizeUsage, type UsageLike } from "../../usage.js";
import { DEFAULT_BOOTSTRAP_FILENAME } from "../../workspace.js";
import { isRunnerAbortError, isSessionsYieldAbort } from "../abort.js";
import { persistPendingChatAbortToSessionManager } from "../chat-abort-persistence.js";
import type { CompactEmbeddedPiSessionParams } from "../compact.js";
import { buildEmbeddedCompactionRuntimeContext } from "../compaction-runtime-context.js";
import { resolveCompactionTimeoutMs } from "../compaction-safety-timeout.js";
import { runContextEngineMaintenance } from "../context-engine-maintenance.js";
import { assertEngramSessionIsolation, createEmbeddedResourceLoader } from "../engram-resource-loader.js";
import { buildEmbeddedExtensionFactories } from "../extensions.js";
import { applyExtraParamsToAgent, resolveExtraParams } from "../extra-params.js";
import { logToolSchemasForGoogle, sanitizeSessionHistory, sanitizeToolsForGoogle } from "../google.js";
import { getDmHistoryLimitFromSessionKey, limitHistoryTurns } from "../history.js";
import { attachLimitRetryStop } from "../limit-retry-policy.js";
import { createLiveToolAttach } from "../live-tool-attach.js";
import { log } from "../logger.js";
import { wrapStreamFnLoopbackConnectRetry } from "../loopback-connect-retry.js";
import { buildEmbeddedMessageActionDiscoveryInput } from "../message-action-discovery-input.js";
import { buildModelAliasLines } from "../model.js";
import { shouldEnableOpenAIResponsesServerCompaction } from "../openai-stream-wrappers.js";
import { withoutKnownContextWindow, wrapStreamFnOutputAllowanceGuard } from "../output-allowance-guard.js";
import { preparePinnedFiles } from "../pinned-files-context.js";
import { wrapStreamFnPlayedSound } from "../played-sound-stream.js";
import {
  attachRetryBudgetRestore,
  createAttemptRetryBudgetCoordinator,
  wrapStreamFnPreContentTimeoutRetry,
} from "../pre-content-timeout-retry.js";
import { resolvePromptCacheLifetime } from "../prompt-cache-lifetime.js";
import { resolveOrdinaryAgentPromptResources } from "../prompt-resource-policy.js";
import {
  resolveProviderFirstContentTimeoutMs,
  wrapStreamFnFirstContentTimeout,
} from "../provider-first-content-timeout.js";
import { appliesAnthropicRunToolPlan } from "../proxy-stream-wrappers.js";
import { isRunToolPlanActive, runToolPlanDriftFields, withSessionLoads } from "../run-tool-plan.js";
import { clearActiveEmbeddedRun, setActiveEmbeddedRun, updateActiveEmbeddedRunSnapshot } from "../runs.js";
import { buildEmbeddedSandboxInfo } from "../sandbox-info.js";
import { prewarmSessionFile, trackSessionManagerAccess } from "../session-manager-cache.js";
import { prepareSessionManagerForRun } from "../session-manager-init.js";
import { resolveSessionToolPlan } from "../session-tool-plan.js";
import { resolveEmbeddedRunSkillEntries } from "../skills-runtime.js";
import { withFinalSystemContextForCache } from "../system-prompt-cache-context.js";
import {
  applySystemPromptOverrideToSession,
  buildEmbeddedSystemPrompt,
  createSystemPromptOverride,
} from "../system-prompt.js";
import { queueTrailingTeamChatGuidance } from "../team-chat-guidance.js";
import { labelInputForModel, wrapStreamFnAnnotateIncomingTeamChat } from "../team-chat-model-context.js";
import { dropThinkingBlocks } from "../thinking.js";
import { collectAllowedToolNames } from "../tool-name-allowlist.js";
import { installToolResultContextGuard } from "../tool-result-context-guard.js";
import { splitSdkTools } from "../tool-split.js";
import {
  carriesEphemeralModelContent,
  getEphemeralModelContent,
  withEphemeralModelContent,
} from "../trailing-model-context.js";
import { recordSessionLoad, recordSessionRepair, wrapStreamFnTurnTiming } from "../turn-timing.js";
import { describeUnknownError, mapThinkingLevel } from "../utils.js";
import { flushPendingToolResultsAfterIdle, resolveTeardownIdleWaitMs } from "../wait-for-idle-before-flush.js";
import {
  captureTurnInputBoundary,
  messageHasText,
  stripSilentAbortedTurn,
  type TurnInputBoundary,
} from "./aborted-turn.js";
import {
  agentCompactionHoldsSeam,
  registerRunAgentCompaction,
  requestAgentCompaction,
} from "./agent-compaction-seam.js";
import { attachPinnedFiles, persistPostCompactionPinnedFiles } from "./attach-pinned-files.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";
import {
  dispatchAttemptPluginObservation,
  injectAttemptInboundSystemContext,
  installAttemptReplyTimeContext,
  persistAttemptTranscriptSystemEntries,
  resolveAttemptContextEngine,
  attemptHistoryHidesEntries,
  resolveAttemptHistoryForTurn,
  resolveAttemptPromptOptions,
  resolveAttemptSystemPrompt,
  resolveAttemptUserPrompt,
  shouldLoadAttemptPromptImages,
  withoutFailedRestartResumeDetails,
  withoutNonSandboxedAccountFailoverEntries,
  withoutOutsideTurnHiddenSystemEntries,
} from "./attempt-prompt-isolation.js";
import {
  assembleAttemptContextEngine,
  finalizeAttemptContextEngineTurn,
  runAttemptContextEngineBootstrap,
} from "./attempt.context-engine-helpers.js";
import { buildLoadableToolNameSet, wrapStreamFnAutoLoadUnloadedToolCalls } from "./attempt.progressive-tools.js";
import {
  capturePlayerOneCompactionSafeSeamSnapshot,
  composeSystemPromptTerminalContext,
  composeSystemPromptWithHookContext,
  removePlayerOneCompactionSafeSeamSyntheticTail,
  resolveAttemptSpawnWorkspaceDir,
  type PlayerOneCompactionSafeSeamSnapshot,
} from "./attempt.thread-helpers.js";
import { NO_BUNDLE_MCP_TURN_TOOLS, splitBundleMcpTools, withLoadableMcpTools } from "./bundle-mcp-turn.js";
import { decideCompactOnlyCall, type CompactOnlySkipReason } from "./compact-only.js";
import {
  attemptEndedRefusedForSize,
  runAttemptCompactionCacheCall,
  type CompactionCacheCallCheckpoint,
} from "./compaction-cache-call-seam.js";
import { openCompactionCallSignal } from "./compaction-call-signal.js";
import { waitForCompactionRetryWithAggregateTimeout } from "./compaction-retry-aggregate-timeout.js";
import {
  resolveRunTimeoutDuringCompaction,
  resolveRunTimeoutWithCompactionGraceMs,
  selectCompactionTimeoutSnapshot,
  shouldFlagCompactionTimeout,
} from "./compaction-timeout.js";
import {
  type AttemptCompactionThreshold,
  createAttemptCompactionThreshold,
  createCompactionTriggerObservers,
  isEndOfTurnTrigger,
} from "./compaction-trigger.js";
import { installStaleLockGrantDrainGuard } from "./drop-stale-lock-grants.js";
import {
  continueFailedTurn,
  prepareFallbackTransitionContext,
  prepareGuardedFallbackContinuation,
  stripTrailingFailedAssistantMessages,
} from "./fallback-continuation.js";
import { detectAndLoadPromptImages, imageReferenceText, inboundImagePaths } from "./images.js";
import { resolveEngramSessionContextCatalogIdentity } from "./input-system-entry-catalog.js";
import {
  prepareInputSystemEntryRetryForModel,
  runInputSystemEntryBatchTurn,
  runInputSystemEntryTurn,
  SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE,
} from "./input-system-entry.js";
import { closeInterruptedTurnIfNeeded, shouldCloseInterruptedTurnForAttempt } from "./interrupted-turn.js";
import {
  isModelSwitchSeamPause,
  MODEL_SWITCH_SEAM_PAUSE_MESSAGE,
  type ModelSwitchTarget,
  registerRunModelSwitch,
  wrapStreamFnModelSwitchSeam,
} from "./model-switch-seam.js";
import { nextTurnToolNames } from "./next-turn-tool-order.js";
import { createPromptDryRunCapture } from "./prompt-dry-run.js";
import {
  createEmbeddedRunQueueHandle,
  isAgentSessionStreaming,
  resolveRunSteeringClosure,
  settleStoppedRunPrompt,
  stopEmbeddedRun,
} from "./queue-handle.js";
import { guardStreamAfterRefusalForSize } from "./refusal-for-size-stream-guard.js";
import { guardStreamAfterRunAbort } from "./run-abort-stream-guard.js";
import { createRunHandlers } from "./run-handlers.js";
import { waitForSessionsYieldAbortSettle } from "./sessions-yield-abort-settle.js";
import { installIncomingTeamChatRunInputRecord } from "./team-chat-run-input.js";
import { observeTurnPersistence } from "./turn-persistence.js";
import {
  applyTurnToolsFilter,
  classifyEmptyToolDecision,
  jailStatusForTurn,
  resolveTurnDispatchExtras,
  resolveTurnToolsFailClosed,
  resolveTurnToolsFilter,
  shouldDeclareOwnerOnlyDeferred,
} from "./turn-tools-filter.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./types.js";

type PromptBuildHookRunner = {
  hasHooks: (hookName: "before_prompt_build" | "before_agent_start") => boolean;
  runBeforePromptBuild: (
    // G1 patch (tiered-tools-visibility): optional `phase` field on the event
    // so callers can mark which build phase they are in. The runtime accepts
    // both legacy `{ prompt, messages }` events and phased events; the legacy
    // call path (no phase) is treated as "context" by plugins.
    event: { prompt: string; messages: unknown[]; phase?: "tools" | "context" },
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforePromptBuildResult | undefined>;
  runBeforePromptBuildForPlugin: (
    pluginInstance: PluginInstanceIdentity,
    event: { prompt: string; messages: unknown[]; phase?: "tools" | "context" },
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforePromptBuildResult | undefined>;
  runBeforeAgentStart: (
    event: { prompt: string; messages: unknown[] },
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforeAgentStartResult | undefined>;
};

const SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE = "player-one.sessions_yield_interrupt";
/** The interrupt, as this build writes it or as an older build left it at a yielded chat's end. */
const isSessionsYieldInterruptCustomType = (customType: unknown): boolean =>
  customType === SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE || customType === LEGACY_CUSTOM_TYPES.sessionsYieldInterrupt;
const SESSIONS_YIELD_CONTEXT_CUSTOM_TYPE = "player-one.sessions_yield";

type SessionYieldTriggerOptions = {
  settleTimeoutMs?: number;
  source?: string;
};

type SessionYieldTriggerResult = {
  resumeTask?: string;
};

// Published by name for code outside the run (auto-yield-after-tools-load).
const sessionYieldTriggers =
  createRunHandlers<(message?: string, options?: SessionYieldTriggerOptions) => SessionYieldTriggerResult | void>(
    "__g1_sessionYieldTriggers",
  );

export function resolveToolsLoadContinuationResumeTask(params: {
  trigger?: string;
  prompt: string;
}): string | undefined {
  if (params.trigger !== "heartbeat" && params.trigger !== "cron") {
    return undefined;
  }
  return params.prompt.trim() || undefined;
}

// Persist a hidden context reminder so the next turn knows why the runner stopped.
export function buildSessionsYieldContextMessage(message: string): string {
  return `${message}\n\n[Context: The previous turn ended intentionally via sessions_yield while waiting for a follow-up event.]`;
}

// Queue a hidden steering message so pi-agent-core injects it before the next
// LLM call once the current assistant turn finishes executing its tool calls.
export function queueSessionsYieldInterruptMessage(activeSession: {
  agent: { steer: (message: AgentMessage) => void };
}) {
  activeSession.agent.steer({
    role: "custom",
    customType: SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE,
    content: "[sessions_yield interrupt]",
    display: false,
    details: { source: "sessions_yield" },
    timestamp: Date.now(),
  });
}

// Append the caller-provided yield payload as a hidden session message once the run is idle.
export async function persistSessionsYieldContextMessage(
  activeSession: {
    sendCustomMessage: (
      message: {
        customType: string;
        content: string;
        display: boolean;
        details?: Record<string, unknown>;
      },
      options?: { triggerTurn?: boolean },
    ) => Promise<void>;
  },
  message: string,
) {
  await activeSession.sendCustomMessage(
    {
      customType: SESSIONS_YIELD_CONTEXT_CUSTOM_TYPE,
      content: buildSessionsYieldContextMessage(message),
      display: false,
      details: { source: "sessions_yield", message },
    },
    { triggerTurn: false },
  );
}

// Remove the synthetic yield interrupt + aborted assistant entry from the live transcript.
export function stripSessionsYieldArtifacts(activeSession: {
  messages: AgentMessage[];
  agent: { state: { messages: AgentMessage[] } };
  sessionManager?: unknown;
}) {
  const strippedMessages = activeSession.messages.slice();
  while (strippedMessages.length > 0) {
    const last = strippedMessages.at(-1) as AgentMessage | { role?: string; customType?: string; stopReason?: string };
    if (last?.role === "assistant" && "stopReason" in last && last.stopReason === "aborted") {
      strippedMessages.pop();
      continue;
    }
    if (last?.role === "custom" && "customType" in last && isSessionsYieldInterruptCustomType(last.customType)) {
      strippedMessages.pop();
      continue;
    }
    break;
  }
  if (strippedMessages.length !== activeSession.messages.length) {
    activeSession.agent.state.messages = strippedMessages;
  }

  const sessionManager = activeSession.sessionManager as
    | {
        fileEntries?: Array<{
          type?: string;
          id?: string;
          parentId?: string | null;
          message?: { role?: string; stopReason?: string };
          customType?: string;
        }>;
        byId?: Map<string, { id: string }>;
        leafId?: string | null;
        _rewriteFile?: () => void;
      }
    | undefined;
  const fileEntries = sessionManager?.fileEntries;
  const byId = sessionManager?.byId;
  if (!fileEntries || !byId) {
    return;
  }

  let changed = false;
  while (fileEntries.length > 1) {
    const last = fileEntries.at(-1);
    if (!last || last.type === "session") {
      break;
    }
    const isYieldAbortAssistant =
      last.type === "message" && last.message?.role === "assistant" && last.message?.stopReason === "aborted";
    const isYieldInterruptMessage =
      last.type === "custom_message" && isSessionsYieldInterruptCustomType(last.customType);
    if (!isYieldAbortAssistant && !isYieldInterruptMessage) {
      break;
    }
    fileEntries.pop();
    if (last.id) {
      byId.delete(last.id);
    }
    sessionManager.leafId = last.parentId ?? null;
    changed = true;
  }
  if (changed) {
    rehydrateTailSessionManagerFromDisk(sessionManager);
    sessionManager._rewriteFile?.();
  }
}

export function isOllamaCompatProvider(model: { provider?: string; baseUrl?: string; api?: string }): boolean {
  if (model.api === "ollama") {
    return true;
  }
  const providerId = normalizeProviderId(model.provider ?? "");
  if (resolveProviderCapabilities(providerId).ollamaCompatNumCtx) {
    return true;
  }
  if (!model.baseUrl) {
    return false;
  }
  try {
    const parsed = new URL(model.baseUrl);
    const hostname = parsed.hostname.toLowerCase();
    const isLocalhost =
      hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
    if (isLocalhost && parsed.port === "11434") {
      return true;
    }

    // Allow remote/LAN Ollama OpenAI-compatible endpoints when the provider id
    // itself indicates Ollama usage (e.g. "my-ollama") on Ollama's default port.
    const isOllamaPort = parsed.port === "11434";
    const isOllamaCompatPath = parsed.pathname === "/" || /^\/v1\/?$/i.test(parsed.pathname);
    return isOllamaPort && isOllamaCompatPath && providerId.includes("ollama");
  } catch {
    return false;
  }
}

export function resolveOllamaCompatNumCtxEnabled(params: { config?: PlayerOneConfig; providerId?: string }): boolean {
  const providerId = params.providerId?.trim();
  if (!providerId) {
    return true;
  }
  const providers = params.config?.models?.providers;
  if (!providers) {
    return true;
  }
  const direct = providers[providerId];
  if (direct) {
    return direct.injectNumCtxForOpenAICompat ?? true;
  }
  const normalized = normalizeProviderId(providerId);
  for (const [candidateId, candidate] of Object.entries(providers)) {
    if (normalizeProviderId(candidateId) === normalized) {
      return candidate.injectNumCtxForOpenAICompat ?? true;
    }
  }
  return true;
}

export function shouldInjectOllamaCompatNumCtx(params: {
  model: { api?: string; provider?: string; baseUrl?: string };
  config?: PlayerOneConfig;
  providerId?: string;
}): boolean {
  // Restrict to the OpenAI-compatible adapter path only.
  if (params.model.api !== "openai-completions") {
    return false;
  }
  if (!isOllamaCompatProvider(params.model)) {
    return false;
  }
  return resolveOllamaCompatNumCtxEnabled({
    config: params.config,
    providerId: params.providerId,
  });
}

export function wrapOllamaCompatNumCtx(baseFn: StreamFn | undefined, numCtx: number): StreamFn {
  const streamFn = baseFn ?? streamSimple;
  return (model, context, options) =>
    streamFn(model, context, {
      ...options,
      onPayload: (payload: unknown) => {
        if (!payload || typeof payload !== "object") {
          return options?.onPayload?.(payload, model);
        }
        const payloadRecord = payload as Record<string, unknown>;
        if (!payloadRecord.options || typeof payloadRecord.options !== "object") {
          payloadRecord.options = {};
        }
        (payloadRecord.options as Record<string, unknown>).num_ctx = numCtx;
        return options?.onPayload?.(payload, model);
      },
    });
}

function resolveCaseInsensitiveAllowedToolName(rawName: string, allowedToolNames?: Set<string>): string | null {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }
  const folded = rawName.toLowerCase();
  let caseInsensitiveMatch: string | null = null;
  for (const name of allowedToolNames) {
    if (name.toLowerCase() !== folded) {
      continue;
    }
    if (caseInsensitiveMatch && caseInsensitiveMatch !== name) {
      return null;
    }
    caseInsensitiveMatch = name;
  }
  return caseInsensitiveMatch;
}

function resolveExactAllowedToolName(rawName: string, allowedToolNames?: Set<string>): string | null {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }
  if (allowedToolNames.has(rawName)) {
    return rawName;
  }
  const normalized = normalizeToolName(rawName);
  if (allowedToolNames.has(normalized)) {
    return normalized;
  }
  return (
    resolveCaseInsensitiveAllowedToolName(rawName, allowedToolNames) ??
    resolveCaseInsensitiveAllowedToolName(normalized, allowedToolNames)
  );
}

function buildStructuredToolNameCandidates(rawName: string): string[] {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return [];
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (value: string) => {
    const candidate = value.trim();
    if (!candidate || seen.has(candidate)) {
      return;
    }
    seen.add(candidate);
    candidates.push(candidate);
  };

  addCandidate(trimmed);
  addCandidate(normalizeToolName(trimmed));

  const normalizedDelimiter = trimmed.replace(/\//g, ".");
  addCandidate(normalizedDelimiter);
  addCandidate(normalizeToolName(normalizedDelimiter));

  const segments = normalizedDelimiter
    .split(".")
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length > 1) {
    for (let index = 1; index < segments.length; index += 1) {
      const suffix = segments.slice(index).join(".");
      addCandidate(suffix);
      addCandidate(normalizeToolName(suffix));
    }
  }

  return candidates;
}

function resolveStructuredAllowedToolName(rawName: string, allowedToolNames?: Set<string>): string | null {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }

  const candidateNames = buildStructuredToolNameCandidates(rawName);
  for (const candidate of candidateNames) {
    if (allowedToolNames.has(candidate)) {
      return candidate;
    }
  }

  for (const candidate of candidateNames) {
    const caseInsensitiveMatch = resolveCaseInsensitiveAllowedToolName(candidate, allowedToolNames);
    if (caseInsensitiveMatch) {
      return caseInsensitiveMatch;
    }
  }

  return null;
}

function inferToolNameFromToolCallId(rawId: string | undefined, allowedToolNames?: Set<string>): string | null {
  if (!rawId || !allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }
  const id = rawId.trim();
  if (!id) {
    return null;
  }

  const candidateTokens = new Set<string>();
  const addToken = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    candidateTokens.add(trimmed);
    candidateTokens.add(trimmed.replace(/[:._/-]\d+$/, ""));
    candidateTokens.add(trimmed.replace(/\d+$/, ""));

    const normalizedDelimiter = trimmed.replace(/\//g, ".");
    candidateTokens.add(normalizedDelimiter);
    candidateTokens.add(normalizedDelimiter.replace(/[:._-]\d+$/, ""));
    candidateTokens.add(normalizedDelimiter.replace(/\d+$/, ""));

    for (const prefixPattern of [/^functions?[._-]?/i, /^tools?[._-]?/i]) {
      const stripped = normalizedDelimiter.replace(prefixPattern, "");
      if (stripped !== normalizedDelimiter) {
        candidateTokens.add(stripped);
        candidateTokens.add(stripped.replace(/[:._-]\d+$/, ""));
        candidateTokens.add(stripped.replace(/\d+$/, ""));
      }
    }
  };

  const preColon = id.split(":")[0] ?? id;
  for (const seed of [id, preColon]) {
    addToken(seed);
  }

  let singleMatch: string | null = null;
  for (const candidate of candidateTokens) {
    const matched = resolveStructuredAllowedToolName(candidate, allowedToolNames);
    if (!matched) {
      continue;
    }
    if (singleMatch && singleMatch !== matched) {
      return null;
    }
    singleMatch = matched;
  }

  return singleMatch;
}

function looksLikeMalformedToolNameCounter(rawName: string): boolean {
  const normalizedDelimiter = rawName.trim().replace(/\//g, ".");
  return /^(?:functions?|tools?)[._-]?/i.test(normalizedDelimiter) && /(?:[:._-]\d+|\d+)$/.test(normalizedDelimiter);
}

function normalizeToolCallNameForDispatch(
  rawName: string,
  allowedToolNames?: Set<string>,
  rawToolCallId?: string,
): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    // Keep whitespace-only placeholders unchanged unless we can safely infer
    // a canonical name from toolCallId and allowlist.
    return inferToolNameFromToolCallId(rawToolCallId, allowedToolNames) ?? rawName;
  }
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return trimmed;
  }

  const exact = resolveExactAllowedToolName(trimmed, allowedToolNames);
  if (exact) {
    return exact;
  }
  // Some providers put malformed toolCallId-like strings into `name`
  // itself (for example `functionsread3`). Recover conservatively from the
  // name token before consulting the separate id so explicit names like
  // `someOtherTool` are preserved.
  const inferredFromName = inferToolNameFromToolCallId(trimmed, allowedToolNames);
  if (inferredFromName) {
    return inferredFromName;
  }

  // If the explicit name looks like a provider-mangled tool-call id with a
  // numeric suffix, fail closed when inference is ambiguous instead of routing
  // to whichever structured candidate happens to match.
  if (looksLikeMalformedToolNameCounter(trimmed)) {
    return trimmed;
  }

  return resolveStructuredAllowedToolName(trimmed, allowedToolNames) ?? trimmed;
}

function isToolCallBlockType(type: unknown): boolean {
  return type === "toolCall" || type === "toolUse" || type === "functionCall";
}

const REPLAY_TOOL_CALL_NAME_MAX_CHARS = 64;
const REPLAY_TOOL_CALL_NAME_RE = /^[A-Za-z0-9_-]+$/;

type ReplayToolCallBlock = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  arguments?: unknown;
};

type ReplayToolCallSanitizeReport = {
  messages: AgentMessage[];
  droppedAssistantMessages: number;
};

type AnthropicToolResultContentBlock = {
  type?: unknown;
  toolUseId?: unknown;
};

function isReplayToolCallBlock(block: unknown): block is ReplayToolCallBlock {
  if (!block || typeof block !== "object") {
    return false;
  }
  return isToolCallBlockType((block as { type?: unknown }).type);
}

function replayToolCallHasInput(block: ReplayToolCallBlock): boolean {
  const hasInput = "input" in block ? block.input !== undefined && block.input !== null : false;
  const hasArguments = "arguments" in block ? block.arguments !== undefined && block.arguments !== null : false;
  return hasInput || hasArguments;
}

function replayToolCallNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveReplayToolCallName(rawName: string, rawId: string, allowedToolNames?: Set<string>): string | null {
  if (rawName.length > REPLAY_TOOL_CALL_NAME_MAX_CHARS * 2) {
    return null;
  }
  const normalized = normalizeToolCallNameForDispatch(rawName, allowedToolNames, rawId);
  const trimmed = normalized.trim();
  if (!trimmed || trimmed.length > REPLAY_TOOL_CALL_NAME_MAX_CHARS || /\s/.test(trimmed)) {
    return null;
  }
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return trimmed;
  }
  const resolved = resolveExactAllowedToolName(trimmed, allowedToolNames);
  if (resolved) {
    return resolved;
  }
  // Keep structurally valid names even when the tool is unknown to the current
  // run's registry: the call already has (or will get) an error toolResult, and
  // dropping it here orphans that result. The pairing repair then discards the
  // orphan, leaving a trailing assistant turn that Anthropic-format providers
  // reject as unsupported prefill. Providers accept unknown tool names in
  // replayed history; only structurally invalid names are unsafe to resend.
  return REPLAY_TOOL_CALL_NAME_RE.test(trimmed) ? trimmed : null;
}

function sanitizeReplayToolCallInputs(
  messages: AgentMessage[],
  allowedToolNames?: Set<string>,
): ReplayToolCallSanitizeReport {
  let changed = false;
  let droppedAssistantMessages = 0;
  const out: AgentMessage[] = [];

  for (const message of messages) {
    if (!message || typeof message !== "object" || message.role !== "assistant") {
      out.push(message);
      continue;
    }
    if (!Array.isArray(message.content)) {
      out.push(message);
      continue;
    }

    const nextContent: typeof message.content = [];
    let messageChanged = false;

    for (const block of message.content) {
      if (!isReplayToolCallBlock(block)) {
        nextContent.push(block);
        continue;
      }
      const replayBlock = block as ReplayToolCallBlock;

      if (!replayToolCallHasInput(replayBlock) || !replayToolCallNonEmptyString(replayBlock.id)) {
        changed = true;
        messageChanged = true;
        continue;
      }

      const rawName = typeof replayBlock.name === "string" ? replayBlock.name : "";
      const resolvedName = resolveReplayToolCallName(rawName, replayBlock.id, allowedToolNames);
      if (!resolvedName) {
        changed = true;
        messageChanged = true;
        continue;
      }

      if (replayBlock.name !== resolvedName) {
        nextContent.push({ ...(block as object), name: resolvedName } as typeof block);
        changed = true;
        messageChanged = true;
        continue;
      }
      nextContent.push(block);
    }

    if (messageChanged) {
      changed = true;
      if (nextContent.length > 0) {
        out.push({ ...message, content: nextContent });
      } else {
        droppedAssistantMessages += 1;
      }
      continue;
    }

    out.push(message);
  }

  return {
    messages: changed ? out : messages,
    droppedAssistantMessages,
  };
}

function sanitizeAnthropicReplayToolResults(messages: AgentMessage[]): AgentMessage[] {
  let changed = false;
  const out: AgentMessage[] = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== "object" || message.role !== "user") {
      out.push(message);
      continue;
    }
    if (!Array.isArray(message.content)) {
      out.push(message);
      continue;
    }

    const previous = messages[index - 1];
    const validToolUseIds = new Set<string>();
    if (previous && typeof previous === "object" && previous.role === "assistant") {
      const previousContent = (previous as { content?: unknown }).content;
      if (Array.isArray(previousContent)) {
        for (const block of previousContent) {
          if (!block || typeof block !== "object") {
            continue;
          }
          const typedBlock = block as { type?: unknown; id?: unknown };
          if (typedBlock.type !== "toolUse" || typeof typedBlock.id !== "string") {
            continue;
          }
          const trimmedId = typedBlock.id.trim();
          if (trimmedId) {
            validToolUseIds.add(trimmedId);
          }
        }
      }
    }

    const nextContent = message.content.filter((block) => {
      if (!block || typeof block !== "object") {
        return true;
      }
      const typedBlock = block as AnthropicToolResultContentBlock;
      if (typedBlock.type !== "toolResult" || typeof typedBlock.toolUseId !== "string") {
        return true;
      }
      return validToolUseIds.size > 0 && validToolUseIds.has(typedBlock.toolUseId);
    });

    if (nextContent.length === message.content.length) {
      out.push(message);
      continue;
    }

    changed = true;
    if (nextContent.length > 0) {
      out.push({ ...message, content: nextContent });
      continue;
    }

    out.push({
      ...message,
      content: [{ type: "text", text: "[tool results omitted]" }],
    } as AgentMessage);
  }

  return changed ? out : messages;
}

function normalizeToolCallIdsInMessage(message: unknown): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return;
  }

  const usedIds = new Set<string>();
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; id?: unknown };
    if (!isToolCallBlockType(typedBlock.type) || typeof typedBlock.id !== "string") {
      continue;
    }
    const trimmedId = typedBlock.id.trim();
    if (!trimmedId) {
      continue;
    }
    usedIds.add(trimmedId);
  }

  let fallbackIndex = 1;
  const assignedIds = new Set<string>();
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; id?: unknown };
    if (!isToolCallBlockType(typedBlock.type)) {
      continue;
    }
    if (typeof typedBlock.id === "string") {
      const trimmedId = typedBlock.id.trim();
      if (trimmedId) {
        if (!assignedIds.has(trimmedId)) {
          if (typedBlock.id !== trimmedId) {
            typedBlock.id = trimmedId;
          }
          assignedIds.add(trimmedId);
          continue;
        }
      }
    }

    let fallbackId = "";
    while (!fallbackId || usedIds.has(fallbackId) || assignedIds.has(fallbackId)) {
      fallbackId = `call_auto_${fallbackIndex++}`;
    }
    typedBlock.id = fallbackId;
    usedIds.add(fallbackId);
    assignedIds.add(fallbackId);
  }
}

function trimWhitespaceFromToolCallNamesInMessage(message: unknown, allowedToolNames?: Set<string>): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return;
  }
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; name?: unknown; id?: unknown };
    if (!isToolCallBlockType(typedBlock.type)) {
      continue;
    }
    const rawId = typeof typedBlock.id === "string" ? typedBlock.id : undefined;
    if (typeof typedBlock.name === "string") {
      const normalized = normalizeToolCallNameForDispatch(typedBlock.name, allowedToolNames, rawId);
      if (normalized !== typedBlock.name) {
        typedBlock.name = normalized;
      }
      continue;
    }
    const inferred = inferToolNameFromToolCallId(rawId, allowedToolNames);
    if (inferred) {
      typedBlock.name = inferred;
    }
  }
  normalizeToolCallIdsInMessage(message);
}

function wrapStreamTrimToolCallNames(
  stream: ReturnType<typeof streamSimple>,
  allowedToolNames?: Set<string>,
): ReturnType<typeof streamSimple> {
  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    trimWhitespaceFromToolCallNamesInMessage(message, allowedToolNames);
    return message;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] = function () {
    const iterator = originalAsyncIterator();
    return {
      async next() {
        const result = await iterator.next();
        if (!result.done && result.value && typeof result.value === "object") {
          const event = result.value as {
            partial?: unknown;
            message?: unknown;
          };
          trimWhitespaceFromToolCallNamesInMessage(event.partial, allowedToolNames);
          trimWhitespaceFromToolCallNamesInMessage(event.message, allowedToolNames);
        }
        return result;
      },
      async return(value?: unknown) {
        return iterator.return?.(value) ?? { done: true as const, value: undefined };
      },
      async throw(error?: unknown) {
        return iterator.throw?.(error) ?? { done: true as const, value: undefined };
      },
    };
  };

  return stream;
}

export function wrapStreamFnTrimToolCallNames(baseFn: StreamFn, allowedToolNames?: Set<string>): StreamFn {
  return (model, context, options) => {
    const maybeStream = baseFn(model, context, options);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) => wrapStreamTrimToolCallNames(stream, allowedToolNames));
    }
    return wrapStreamTrimToolCallNames(maybeStream, allowedToolNames);
  };
}

export function wrapStreamFnSanitizeMalformedToolCalls(
  baseFn: StreamFn,
  allowedToolNames?: Set<string>,
  transcriptPolicy?: Pick<TranscriptPolicy, "validateGeminiTurns" | "validateAnthropicTurns">,
  options?: {
    /**
     * This turn may not reach the operator's paired devices (#810): replace
     * the entries about them with a fixed placeholder of the same shape. The
     * history was masked before the sanitiser; this catches the raw copies a
     * re-seed or a mid-run write puts back.
     */
    dropOperatorDeviceEntries?: boolean;
    redactRestartResumeFailures?: boolean;
    dropNonSandboxedAccountFailovers?: boolean;
    omitOutsideTurnNotices?: boolean;
  },
): StreamFn {
  const dropOperatorDeviceEntries = options?.dropOperatorDeviceEntries === true;
  const redactRestartResumeFailures = options?.redactRestartResumeFailures === true || dropOperatorDeviceEntries;
  const dropNonSandboxedAccountFailovers =
    options?.dropNonSandboxedAccountFailovers === true || dropOperatorDeviceEntries;
  const omitOutsideTurnNotices = options?.omitOutsideTurnNotices === true;
  return (model, context, streamOptions) => {
    const ctx = context as unknown as { messages?: unknown };
    const rawMessages = ctx?.messages;
    if (!Array.isArray(rawMessages)) {
      return baseFn(model, context, streamOptions);
    }
    // A typed entry this run wrote (a model switch, a media note) reaches the live agent as stored, while the
    // history the attempt started from was converted when it loaded. Convert it here, before the merge below:
    // merged first, its text joined the person's message unlabelled ("[system] ... claude-opus-5-5." read straight
    // into the ask, steering round 19), and the call sent a shape the next turn's replay of it does not.
    const withoutHidden = dropOperatorDeviceEntries ? withoutOperatorDeviceEntries(rawMessages) : rawMessages;
    const withoutRestartRawErrors = redactRestartResumeFailures
      ? withoutFailedRestartResumeDetails(withoutHidden)
      : withoutHidden;
    const withoutFailovers = dropNonSandboxedAccountFailovers
      ? withoutNonSandboxedAccountFailoverEntries(withoutRestartRawErrors)
      : withoutRestartRawErrors;
    const messages = prepareSystemMessagesForModel(
      neutraliseLegacyUserPromptResponseMarkers(
        omitOutsideTurnNotices ? withoutOutsideTurnHiddenSystemEntries(withoutFailovers) : withoutFailovers,
      ),
    );
    // This turn's model-only tail stays a message of its own whatever merges:
    // it is gone next turn, so it must not become part of one that is not.
    const ephemeralTexts = getEphemeralModelContent(context) ?? [];
    const keepApart =
      ephemeralTexts.length > 0
        ? (message: AgentMessage) => carriesEphemeralModelContent(message, ephemeralTexts)
        : undefined;
    // #510: a failed attempt leaves a partial generation in the transcript. It is
    // kept there deliberately for diagnosis and for the UI, but it must never be
    // replayed to the provider, where the model reads it as its own prior speech
    // and continues from a generation it never finished. The trailing case was
    // already stripped; one with a successful retry after it was not.
    const withoutFailedTurns = dropFailedAssistantTurns(messages);
    const droppedFailedAssistantTurns = withoutFailedTurns !== messages;
    const sanitized = sanitizeReplayToolCallInputs(withoutFailedTurns, allowedToolNames);
    let nextMessages = sanitized.messages;
    if (nextMessages !== messages) {
      nextMessages = sanitizeToolUseResultPairing(nextMessages, {
        preserveErroredAssistantResults: true,
      });
      if (transcriptPolicy?.validateAnthropicTurns) {
        nextMessages = sanitizeAnthropicReplayToolResults(nextMessages);
      }
      if (
        sanitized.droppedAssistantMessages > 0 ||
        droppedFailedAssistantTurns ||
        transcriptPolicy?.validateAnthropicTurns
      ) {
        if (transcriptPolicy?.validateGeminiTurns) {
          nextMessages = validateGeminiTurns(nextMessages);
        }
        if (transcriptPolicy?.validateAnthropicTurns) {
          nextMessages = validateAnthropicTurns(nextMessages, { keepApart });
        }
      }
    }
    // Always runs, even when nothing above changed: a payload ending on an
    // assistant turn is an unsupported prefill request for newer Anthropic
    // models regardless of how the tail got there (orphaned-result drops,
    // pre-existing transcript damage, aborted turns). The same applies to an
    // error tool result carrying images or loaded-tool markers: the illegal
    // shape is already in the transcript and replays untouched (#324).
    if (transcriptPolicy?.validateAnthropicTurns) {
      // The history merged its consecutive user entries at attempt start, and
      // the prompt joined them only after that, so the request merges the
      // same way: every turn then sends the shape the next one replays, and a
      // chat's first turn is not the one request whose prefix no later turn
      // matches (#867).
      nextMessages = mergeConsecutiveUserMessages(nextMessages, { keepApart });
      nextMessages = sanitizeAnthropicErrorToolResults(nextMessages);
      nextMessages = stripTrailingAssistantPrefillTurns(nextMessages);
    }
    // Recalculate the one-time system-message explanation against the exact
    // provider payload after history limiting, compaction, and context engines.
    nextMessages = finalizeSystemMessagesForModel(nextMessages);
    if (nextMessages === rawMessages) {
      return baseFn(model, context, streamOptions);
    }
    const nextContext = {
      ...(context as unknown as Record<string, unknown>),
      messages: nextMessages,
    } as unknown;
    return baseFn(model, nextContext as typeof context, streamOptions);
  };
}

function extractBalancedJsonPrefix(raw: string): string | null {
  let start = 0;
  while (start < raw.length && /\s/.test(raw[start] ?? "")) {
    start += 1;
  }
  const startChar = raw[start];
  if (startChar !== "{" && startChar !== "[") {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const char = raw[i];
    if (char === undefined) {
      break;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{" || char === "[") {
      depth += 1;
      continue;
    }
    if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

const MAX_TOOLCALL_REPAIR_BUFFER_CHARS = 64_000;
const MAX_TOOLCALL_REPAIR_TRAILING_CHARS = 3;
const TOOLCALL_REPAIR_ALLOWED_TRAILING_RE = /^[^\s{}[\]":,\\]{1,3}$/;
const MAX_BTW_SNAPSHOT_MESSAGES = 100;

type ToolCallArgumentRepair = {
  args: Record<string, unknown>;
  trailingSuffix: string;
};

function tryParseMalformedToolCallArguments(raw: string): ToolCallArgumentRepair | undefined {
  if (!raw.trim()) {
    return undefined;
  }
  try {
    JSON.parse(raw);
    return undefined;
  } catch {
    const jsonPrefix = extractBalancedJsonPrefix(raw);
    if (!jsonPrefix) {
      return undefined;
    }
    const suffix = raw.slice(raw.indexOf(jsonPrefix) + jsonPrefix.length).trim();
    if (
      suffix.length === 0 ||
      suffix.length > MAX_TOOLCALL_REPAIR_TRAILING_CHARS ||
      !TOOLCALL_REPAIR_ALLOWED_TRAILING_RE.test(suffix)
    ) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(jsonPrefix) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { args: parsed as Record<string, unknown>, trailingSuffix: suffix }
        : undefined;
    } catch {
      return undefined;
    }
  }
}

function repairToolCallArgumentsInMessage(
  message: unknown,
  contentIndex: number,
  repairedArgs: Record<string, unknown>,
): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return;
  }
  const block = content[contentIndex];
  if (!block || typeof block !== "object") {
    return;
  }
  const typedBlock = block as { type?: unknown; arguments?: unknown };
  if (!isToolCallBlockType(typedBlock.type)) {
    return;
  }
  typedBlock.arguments = repairedArgs;
}

function repairMalformedToolCallArgumentsInMessage(
  message: unknown,
  repairedArgsByIndex: Map<number, Record<string, unknown>>,
): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return;
  }
  for (const [index, repairedArgs] of repairedArgsByIndex.entries()) {
    repairToolCallArgumentsInMessage(message, index, repairedArgs);
  }
}

function wrapStreamRepairMalformedToolCallArguments(
  stream: ReturnType<typeof streamSimple>,
): ReturnType<typeof streamSimple> {
  const partialJsonByIndex = new Map<number, string>();
  const repairedArgsByIndex = new Map<number, Record<string, unknown>>();
  const disabledIndices = new Set<number>();
  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    repairMalformedToolCallArgumentsInMessage(message, repairedArgsByIndex);
    partialJsonByIndex.clear();
    repairedArgsByIndex.clear();
    disabledIndices.clear();
    return message;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] = function () {
    const iterator = originalAsyncIterator();
    return {
      async next() {
        const result = await iterator.next();
        if (!result.done && result.value && typeof result.value === "object") {
          const event = result.value as {
            type?: unknown;
            contentIndex?: unknown;
            delta?: unknown;
            partial?: unknown;
            message?: unknown;
            toolCall?: unknown;
          };
          if (
            typeof event.contentIndex === "number" &&
            Number.isInteger(event.contentIndex) &&
            event.type === "toolcall_delta" &&
            typeof event.delta === "string"
          ) {
            if (disabledIndices.has(event.contentIndex)) {
              return result;
            }
            const nextPartialJson = (partialJsonByIndex.get(event.contentIndex) ?? "") + event.delta;
            if (nextPartialJson.length > MAX_TOOLCALL_REPAIR_BUFFER_CHARS) {
              partialJsonByIndex.delete(event.contentIndex);
              disabledIndices.add(event.contentIndex);
              return result;
            }
            partialJsonByIndex.set(event.contentIndex, nextPartialJson);
          }
          if (
            typeof event.contentIndex === "number" &&
            Number.isInteger(event.contentIndex) &&
            event.type === "toolcall_end"
          ) {
            // Repair is decided once, from the complete delta buffer. The
            // event's partial/message are the adapter's single live message
            // object, and when SSE arrives in a burst the adapter has already
            // finalised the real arguments on it before this consumer runs --
            // so the only sound mutation is writing a repair computed here,
            // never a placeholder for "no repair needed" (old tracker #418).
            const raw = partialJsonByIndex.get(event.contentIndex);
            const repair = raw ? tryParseMalformedToolCallArguments(raw) : undefined;
            if (repair) {
              repairedArgsByIndex.set(event.contentIndex, repair.args);
              if (event.toolCall && typeof event.toolCall === "object") {
                (event.toolCall as { arguments?: unknown }).arguments = repair.args;
              }
              repairToolCallArgumentsInMessage(event.partial, event.contentIndex, repair.args);
              repairToolCallArgumentsInMessage(event.message, event.contentIndex, repair.args);
              log.warn(`repairing Kimi tool call arguments after ${repair.trailingSuffix.length} trailing chars`);
            }
            partialJsonByIndex.delete(event.contentIndex);
            disabledIndices.delete(event.contentIndex);
          }
        }
        return result;
      },
      async return(value?: unknown) {
        return iterator.return?.(value) ?? { done: true as const, value: undefined };
      },
      async throw(error?: unknown) {
        return iterator.throw?.(error) ?? { done: true as const, value: undefined };
      },
    };
  };

  return stream;
}

export function wrapStreamFnRepairMalformedToolCallArguments(baseFn: StreamFn): StreamFn {
  return (model, context, options) => {
    const maybeStream = baseFn(model, context, options);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) => wrapStreamRepairMalformedToolCallArguments(stream));
    }
    return wrapStreamRepairMalformedToolCallArguments(maybeStream);
  };
}

function shouldRepairMalformedAnthropicToolCallArguments(provider?: string): boolean {
  return resolveProviderCapabilities(provider).repairMalformedAnthropicToolCallArguments;
}

// ---------------------------------------------------------------------------
// xAI / Grok: decode HTML entities in tool call arguments
// ---------------------------------------------------------------------------

const HTML_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#39|#x[0-9a-f]+|#\d+);/i;

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gi, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

export function decodeHtmlEntitiesInObject(obj: unknown): unknown {
  if (typeof obj === "string") {
    return HTML_ENTITY_RE.test(obj) ? decodeHtmlEntities(obj) : obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(decodeHtmlEntitiesInObject);
  }
  if (obj && typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
      result[key] = decodeHtmlEntitiesInObject(val);
    }
    return result;
  }
  return obj;
}

function decodeXaiToolCallArgumentsInMessage(message: unknown): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return;
  }
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; arguments?: unknown };
    if (typedBlock.type !== "toolCall" || !typedBlock.arguments) {
      continue;
    }
    if (typeof typedBlock.arguments === "object") {
      typedBlock.arguments = decodeHtmlEntitiesInObject(typedBlock.arguments);
    }
  }
}

function wrapStreamDecodeXaiToolCallArguments(
  stream: ReturnType<typeof streamSimple>,
): ReturnType<typeof streamSimple> {
  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    decodeXaiToolCallArgumentsInMessage(message);
    return message;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] = function () {
    const iterator = originalAsyncIterator();
    return {
      async next() {
        const result = await iterator.next();
        if (!result.done && result.value && typeof result.value === "object") {
          const event = result.value as { partial?: unknown; message?: unknown };
          decodeXaiToolCallArgumentsInMessage(event.partial);
          decodeXaiToolCallArgumentsInMessage(event.message);
        }
        return result;
      },
      async return(value?: unknown) {
        return iterator.return?.(value) ?? { done: true as const, value: undefined };
      },
      async throw(error?: unknown) {
        return iterator.throw?.(error) ?? { done: true as const, value: undefined };
      },
    };
  };
  return stream;
}

export function wrapStreamFnDecodeXaiToolCallArguments(baseFn: StreamFn): StreamFn {
  return (model, context, options) => {
    const maybeStream = baseFn(model, context, options);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) => wrapStreamDecodeXaiToolCallArguments(stream));
    }
    return wrapStreamDecodeXaiToolCallArguments(maybeStream);
  };
}

export { resolveEngramPromptBuildResult } from "../../../engram/prompt-boundary.js";

export async function resolvePromptBuildHookResult(params: {
  prompt: string;
  messages: unknown[];
  /** The context phase's transcript view (see `PluginHookBeforePromptBuildEvent`). */
  transcriptMessages?: unknown[];
  hookCtx: PluginHookAgentContext;
  hookRunner?: PromptBuildHookRunner | null;
  legacyBeforeAgentStartResult?: PluginHookBeforeAgentStartResult;
  /**
   * G1 patch (tiered-tools-visibility): which phase of the prompt build is
   * being resolved. "tools" is fired early to gather a per-turn API tools
   * filter; "context" is the original call site that gathers prompt context.
   * Defaults to "context" so legacy callers keep their existing behaviour.
   */
  phase?: "tools" | "context";
}): Promise<PluginHookBeforePromptBuildResult> {
  const promptBuildResult = params.hookRunner?.hasHooks("before_prompt_build")
    ? await params.hookRunner
        .runBeforePromptBuild(
          {
            prompt: params.prompt,
            messages: params.messages,
            ...(params.transcriptMessages ? { transcriptMessages: params.transcriptMessages } : {}),
            // G1 patch (tiered-tools-visibility): default phase for backward
            // compatibility with the legacy single-call invocation. The early
            // tools-phase call site sets this explicitly to "tools".
            phase: params.phase ?? "context",
          },
          params.hookCtx,
        )
        .catch((hookErr: unknown) => {
          log.warn(`before_prompt_build hook failed: ${String(hookErr)}`);
          return undefined;
        })
    : undefined;
  const legacyResult =
    params.legacyBeforeAgentStartResult ??
    (params.hookRunner?.hasHooks("before_agent_start")
      ? await params.hookRunner
          .runBeforeAgentStart(
            {
              prompt: params.prompt,
              messages: params.messages,
            },
            params.hookCtx,
          )
          .catch((hookErr: unknown) => {
            log.warn(`before_agent_start hook (legacy prompt build path) failed: ${String(hookErr)}`);
            return undefined;
          })
      : undefined);
  return {
    systemPrompt: promptBuildResult?.systemPrompt ?? legacyResult?.systemPrompt,
    prependContext: joinPresentTextSegments([promptBuildResult?.prependContext, legacyResult?.prependContext]),
    prependSystemContext: joinPresentTextSegments([
      promptBuildResult?.prependSystemContext,
      legacyResult?.prependSystemContext,
    ]),
    appendSystemContext: joinPresentTextSegments([
      promptBuildResult?.appendSystemContext,
      legacyResult?.appendSystemContext,
    ]),
    appendFinalSystemContext: joinPresentTextSegments([
      promptBuildResult?.appendFinalSystemContext,
      legacyResult?.appendFinalSystemContext,
    ]),
    appendTrailingModelContext: joinPresentTextSegments([
      promptBuildResult?.appendTrailingModelContext,
      legacyResult?.appendTrailingModelContext,
    ]),
    appendTrailingQuotedContext: joinPresentTextSegments([
      promptBuildResult?.appendTrailingQuotedContext,
      legacyResult?.appendTrailingQuotedContext,
    ]),
    // G1 patch (tiered-tools-visibility): pass the per-turn tools filter
    // through. Only meaningful on the "tools" phase; ignored elsewhere.
    tools: promptBuildResult?.tools,
    // Tool-visibility inputs gathered by the plugin on the "tools" phase; the
    // runtime decides from them (resolveTurnAllowList) at the attempt site.
    toolVisibilityInputs: promptBuildResult?.toolVisibilityInputs,
    // Entries to persist ahead of the turn's input (the Sidekick lines).
    ...(promptBuildResult?.transcriptSystemEntries?.length
      ? { transcriptSystemEntries: promptBuildResult.transcriptSystemEntries }
      : {}),
  };
}

export {
  composeSystemPromptTerminalContext,
  composeSystemPromptWithHookContext,
  resolveAttemptSpawnWorkspaceDir,
} from "./attempt.thread-helpers.js";

export function resolvePromptModeForSession(sessionKey?: string): "minimal" | "full" {
  if (!sessionKey) {
    return "full";
  }
  return isSubagentSessionKey(sessionKey) || isCronSessionKey(sessionKey) ? "minimal" : "full";
}

export function resolveAttemptFsWorkspaceOnly(params: { config?: PlayerOneConfig; sessionAgentId: string }): boolean {
  return resolveEffectiveToolFsWorkspaceOnly({
    cfg: params.config,
    agentId: params.sessionAgentId,
  });
}

export function prependSystemPromptAddition(params: { systemPrompt: string; systemPromptAddition?: string }): string {
  if (!params.systemPromptAddition) {
    return params.systemPrompt;
  }
  return `${params.systemPromptAddition}\n\n${params.systemPrompt}`;
}

/** Build runtime context passed into context-engine afterTurn hooks. */
export function buildAfterTurnRuntimeContext(params: {
  attempt: Pick<
    EmbeddedRunAttemptParams,
    | "sessionKey"
    | "messageChannel"
    | "messageProvider"
    | "agentAccountId"
    | "currentChannelId"
    | "currentThreadTs"
    | "currentMessageId"
    | "config"
    | "skillsSnapshot"
    | "senderIsOwner"
    | "ownerAuthoritySource"
    | "senderId"
    | "provider"
    | "modelId"
    | "thinkLevel"
    | "reasoningLevel"
    | "bashElevated"
    | "extraSystemPrompt"
    | "ownerNumbers"
    | "authProfileId"
    | "operatorPickedModel"
    | "onlyAccountId"
    | "poolId"
  >;
  workspaceDir: string;
  agentDir: string;
}): Partial<CompactEmbeddedPiSessionParams> {
  return buildEmbeddedCompactionRuntimeContext({
    sessionKey: params.attempt.sessionKey,
    messageChannel: params.attempt.messageChannel,
    messageProvider: params.attempt.messageProvider,
    agentAccountId: params.attempt.agentAccountId,
    currentChannelId: params.attempt.currentChannelId,
    currentThreadTs: params.attempt.currentThreadTs,
    currentMessageId: params.attempt.currentMessageId,
    authProfileId: params.attempt.authProfileId,
    workspaceDir: params.workspaceDir,
    agentDir: params.agentDir,
    config: params.attempt.config,
    skillsSnapshot: params.attempt.skillsSnapshot,
    senderIsOwner: params.attempt.senderIsOwner,
    ownerAuthoritySource: params.attempt.ownerAuthoritySource,
    senderId: params.attempt.senderId,
    provider: params.attempt.provider,
    modelId: params.attempt.modelId,
    thinkLevel: params.attempt.thinkLevel,
    reasoningLevel: params.attempt.reasoningLevel,
    bashElevated: params.attempt.bashElevated,
    extraSystemPrompt: params.attempt.extraSystemPrompt,
    ownerNumbers: params.attempt.ownerNumbers,
    operatorPickedModel: params.attempt.operatorPickedModel,
    onlyAccountId: params.attempt.onlyAccountId,
    poolId: params.attempt.poolId,
  });
}

function summarizeMessagePayload(msg: AgentMessage): { textChars: number; imageBlocks: number } {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") {
    return { textChars: content.length, imageBlocks: 0 };
  }
  if (!Array.isArray(content)) {
    return { textChars: 0, imageBlocks: 0 };
  }

  let textChars = 0;
  let imageBlocks = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; text?: unknown };
    if (typedBlock.type === "image") {
      imageBlocks++;
      continue;
    }
    if (typeof typedBlock.text === "string") {
      textChars += typedBlock.text.length;
    }
  }

  return { textChars, imageBlocks };
}

function summarizeSessionContext(messages: AgentMessage[]): {
  roleCounts: string;
  totalTextChars: number;
  totalImageBlocks: number;
  maxMessageTextChars: number;
} {
  const roleCounts = new Map<string, number>();
  let totalTextChars = 0;
  let totalImageBlocks = 0;
  let maxMessageTextChars = 0;

  for (const msg of messages) {
    const role = typeof msg.role === "string" ? msg.role : "unknown";
    roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1);

    const payload = summarizeMessagePayload(msg);
    totalTextChars += payload.textChars;
    totalImageBlocks += payload.imageBlocks;
    if (payload.textChars > maxMessageTextChars) {
      maxMessageTextChars = payload.textChars;
    }
  }

  return {
    roleCounts:
      [...roleCounts.entries()]
        .toSorted((a, b) => a[0].localeCompare(b[0]))
        .map(([role, count]) => `${role}:${count}`)
        .join(",") || "none",
    totalTextChars,
    totalImageBlocks,
    maxMessageTextChars,
  };
}

/**
 * Whether a turn may declare a deferred tool universe (`RunToolPlan`).
 *
 * Requires `api === "anthropic-messages"`, the row's `compat.supportsDeferredToolUniverse: true`,
 * and the shared wire-wrapper gate (`appliesAnthropicRunToolPlan`) so no plan, Vertex, Bedrock,
 * router or self-hosted route can append deferred schemas unless `applyRunToolPlanToAnthropicTools`
 * will actually mark them `defer_loading: true` on the wire (T-1202, A-1125-72).
 */
export function modelSupportsDeferredToolUniverse(model: {
  provider?: string;
  id?: string;
  api?: string;
  compat?: ModelCompatConfig;
}): boolean {
  if (
    isBedrockConverseApi(model.api) ||
    model.api !== "anthropic-messages" ||
    model.compat?.supportsDeferredToolUniverse !== true
  ) {
    return false;
  }
  if (!model.provider || !model.id) {
    return false;
  }
  return appliesAnthropicRunToolPlan(model.provider, model.id, model.api);
}

export async function runEmbeddedAttempt(params: EmbeddedRunAttemptParams): Promise<EmbeddedRunAttemptResult> {
  const resolvedWorkspace = resolveUserPath(params.workspaceDir);
  const runAbortController = new AbortController();
  // Proxy bootstrap must happen before timeout tuning so the timeouts wrap the
  // active EnvHttpProxyAgent instead of being replaced by a bare proxy dispatcher.
  ensureGlobalUndiciEnvProxyDispatcher();
  ensureGlobalUndiciStreamTimeouts();
  ensureBoundCredentialGuard();

  log.debug(
    `embedded run start: runId=${params.runId} sessionId=${params.sessionId} provider=${params.provider} model=${params.modelId} thinking=${params.thinkLevel} messageChannel=${params.messageChannel ?? params.messageProvider ?? "unknown"}`,
  );

  await fs.mkdir(resolvedWorkspace, { recursive: true });

  const sandboxSessionKey = params.sessionKey?.trim() || params.sessionId;
  const sandbox = await resolveSandboxContext({
    config: params.config,
    sessionKey: sandboxSessionKey,
    workspaceDir: resolvedWorkspace,
  });
  const effectiveWorkspace = sandbox?.enabled
    ? sandbox.workspaceAccess === "rw"
      ? resolvedWorkspace
      : sandbox.workspaceDir
    : resolvedWorkspace;
  await fs.mkdir(effectiveWorkspace, { recursive: true });

  let restoreSkillEnv: (() => void) | undefined;
  try {
    const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({
      sessionKey: params.sessionKey,
      config: params.config,
      agentId: params.agentId,
    });
    const promptResources = await resolveOrdinaryAgentPromptResources({
      agentId: sessionAgentId,
      resolveSkills: () => {
        const { shouldLoadSkillEntries, skillEntries } = resolveEmbeddedRunSkillEntries({
          workspaceDir: effectiveWorkspace,
          config: params.config,
          skillsSnapshot: params.skillsSnapshot,
        });
        restoreSkillEnv = params.skillsSnapshot
          ? applySkillEnvOverridesFromSnapshot({
              snapshot: params.skillsSnapshot,
              config: params.config,
            })
          : applySkillEnvOverrides({
              skills: skillEntries ?? [],
              config: params.config,
            });
        return resolveSkillsPromptForRun({
          skillsSnapshot: params.skillsSnapshot,
          entries: shouldLoadSkillEntries ? skillEntries : undefined,
          config: params.config,
          workspaceDir: effectiveWorkspace,
        });
      },
      resolveBootstrap: async () => {
        const sessionLabel = params.sessionKey ?? params.sessionId;
        const { bootstrapFiles, contextFiles } = await resolveBootstrapContextForRun({
          workspaceDir: effectiveWorkspace,
          config: params.config,
          sessionKey: params.sessionKey,
          sessionId: params.sessionId,
          telephonyTurn: params.telephonyTurn,
          senderIsOwner: params.senderIsOwner,
          warn: makeBootstrapWarn({ sessionLabel, warn: (message) => log.warn(message) }),
          contextMode: params.bootstrapContextMode,
          runKind: params.bootstrapContextRunKind,
        });
        const bootstrapMaxChars = resolveBootstrapMaxChars(params.config);
        const bootstrapTotalMaxChars = resolveBootstrapTotalMaxChars(params.config);
        const bootstrapAnalysis = analyzeBootstrapBudget({
          files: buildBootstrapInjectionStats({
            bootstrapFiles,
            injectedFiles: contextFiles,
          }),
          bootstrapMaxChars,
          bootstrapTotalMaxChars,
        });
        const bootstrapPromptWarningMode = resolveBootstrapPromptTruncationWarningMode(params.config);
        const bootstrapPromptWarning = buildBootstrapPromptWarning({
          analysis: bootstrapAnalysis,
          mode: bootstrapPromptWarningMode,
          seenSignatures: params.bootstrapPromptWarningSignaturesSeen,
          previousSignature: params.bootstrapPromptWarningSignature,
        });
        const workspaceNotes = bootstrapFiles.some((file) => file.name === DEFAULT_BOOTSTRAP_FILENAME && !file.missing)
          ? ["Reminder: commit your changes in this workspace after edits."]
          : undefined;
        return {
          bootstrapFiles,
          contextFiles,
          bootstrapMaxChars,
          bootstrapTotalMaxChars,
          bootstrapAnalysis,
          bootstrapPromptWarningMode,
          bootstrapPromptWarning,
          workspaceNotes,
        };
      },
    });
    const skillsPrompt = promptResources?.skills ?? "";
    const hookAdjustedBootstrapFiles = promptResources?.bootstrap.bootstrapFiles ?? [];
    const contextFiles = promptResources?.bootstrap.contextFiles ?? [];
    const bootstrapMaxChars = promptResources?.bootstrap.bootstrapMaxChars ?? 0;
    const bootstrapTotalMaxChars = promptResources?.bootstrap.bootstrapTotalMaxChars ?? 0;
    const bootstrapPromptWarning: ReturnType<typeof buildBootstrapPromptWarning> = promptResources?.bootstrap
      .bootstrapPromptWarning ?? {
      signature: undefined,
      warningShown: false,
      lines: [],
      warningSignaturesSeen: [],
    };
    const workspaceNotes = promptResources?.bootstrap.workspaceNotes;

    const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
    const promptHookCtx: PluginHookAgentContext = {
      agentId: sessionAgentId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      workspaceDir: params.workspaceDir,
      messageProvider: params.messageProvider ?? undefined,
      trigger: params.trigger,
      channelId: params.messageChannel ?? params.messageProvider ?? undefined,
      ...(params.senderIsOwner !== undefined ? { senderIsOwner: params.senderIsOwner } : {}),
      ...(params.spawnedBy ? { spawnedBy: params.spawnedBy } : {}),
      ...(params.telephonyTurn ? { telephonyTurn: true } : {}),
      runId: params.runId,
      ...(params.inputProvenance?.kind ? { inputProvenanceKind: params.inputProvenance.kind } : {}),
      ...(params.inputSystemEntry?.type ? { inputSystemEntryType: params.inputSystemEntry.type } : {}),
    };
    // A turn that may not reach the operator's paired devices does not read
    // the entries about them its chat already holds either (#810): the same
    // facts the device tools are built with below.
    const sidekickEntriesHidden = sidekickEntriesHiddenFrom({
      sessionKey: sandboxSessionKey,
      agentId: sessionAgentId,
      spawnedBy: params.spawnedBy ?? undefined,
      senderIsOwner: params.senderIsOwner,
      messageProvider: params.messageProvider ?? undefined,
      channelId: params.messageChannel ?? params.messageProvider ?? undefined,
      telephonyTurn: params.telephonyTurn,
      runId: params.runId,
    });
    const omitOutsideTurnNotices = isOutsideOwnerViewTurn({
      cfg: params.config,
      agentId: sessionAgentId,
      sessionKey: sandboxSessionKey,
      spawnedBy: params.spawnedBy ?? undefined,
      senderIsOwner: params.senderIsOwner,
      telephonyTurn: params.telephonyTurn,
      sandboxed: Boolean(sandbox?.enabled),
      runId: params.runId,
    });
    const hookRunner = getGlobalHookRunner();
    const engramPromptBuild = isEngramAgentId(sessionAgentId)
      ? await resolveEngramPromptBuildResult({
          warn: (message) => log.warn(message),
        })
      : null;
    const genericHookRunner = resolveGenericPluginHookRunner({
      agentId: sessionAgentId,
      load: () => hookRunner ?? undefined,
    });
    const attemptContextEngine = resolveAttemptContextEngine({
      agentId: sessionAgentId,
      contextEngine: params.contextEngine,
    });
    const effectiveFsWorkspaceOnly = resolveAttemptFsWorkspaceOnly({
      config: params.config,
      sessionAgentId,
    });
    // Track sessions_yield tool invocation (callback pattern, like clientToolCallDetected)
    let yieldDetected = false;
    let yieldMessage: string | null = null;
    let yieldSettleTimeoutMs: number | undefined;
    // Late-binding reference so onYield can abort the session (declared after tool creation)
    let abortSessionForYield: (() => void) | null = null;
    let queueYieldInterruptForSession: (() => void) | null = null;
    let yieldAbortSettled: Promise<void> | null = null;
    // G1 patch (auto-yield-after-tools-load): cleanup for the per-session yield
    // trigger we publish on globalThis so plugin tools (team-orchestration's
    // `tools_load`) can end the current attempt via the same path as
    // `sessions_yield`, without the model having to emit a bare NO_REPLY. See
    // plugin/patches/auto-yield-after-tools-load.md.
    let yieldTriggerCleanup: (() => void) | null = null;
    let modelSwitchCleanup: (() => void) | undefined;
    let agentCompactionCleanup: (() => void) | undefined;
    // Check if the model supports native image input
    const modelHasVision = params.model.input?.includes("image") ?? false;
    // Passthrough is a bare LLM relay with no built-in coding or host bundle tools
    // (OpenAI proxy clientTools still pass through below).
    const isPassthroughAgent = sessionAgentId === FALLBACK_AGENT_ID;
    const skipCodingTools = params.disableTools || isPassthroughAgent;
    const toolsEnabled = !params.disableTools && supportsModelTools(params.model);
    const supportsDeferredToolUniverse = modelSupportsDeferredToolUniverse({
      provider: params.provider,
      id: params.modelId,
      api: params.model.api,
      compat: params.model.compat as ModelCompatConfig | undefined,
    });
    const declareOwnerOnlyDeferred = shouldDeclareOwnerOnlyDeferred({
      ...params,
      agentId: sessionAgentId,
      supportsDeferredToolUniverse,
      disabled: skipCodingTools || !toolsEnabled || Boolean(engramPromptBuild),
      sandboxed: Boolean(sandbox?.enabled),
      configStore: params.config?.session?.store,
    });
    let deferredOwnerOnlyToolsRaw: ReturnType<typeof createPlayerOneCodingTools> = [];
    const toolsRaw = skipCodingTools
      ? []
      : createPlayerOneCodingTools({
          agentId: sessionAgentId,
          exec: {
            ...params.execOverrides,
            elevated: params.bashElevated,
            attended: params.attended === true,
          },
          sandbox,
          messageProvider: params.messageChannel ?? params.messageProvider,
          agentAccountId: params.agentAccountId,
          messageTo: params.messageTo,
          runAnswer: runAnswerFactsOf({
            answerTarget: params.answerTarget,
            trigger: params.trigger,
            channel: params.messageChannel ?? params.messageProvider,
            to: params.messageTo,
            accountId: params.agentAccountId,
            inputProvenance: params.inputProvenance,
          }),
          messageThreadId: params.messageThreadId,
          groupId: params.groupId,
          groupChannel: params.groupChannel,
          groupSpace: params.groupSpace,
          spawnedBy: params.spawnedBy,
          senderId: params.senderId,
          senderName: params.senderName,
          senderUsername: params.senderUsername,
          senderE164: params.senderE164,
          senderIsOwner: params.senderIsOwner,
          ownerAuthoritySource: params.ownerAuthoritySource,
          primaryOperatorTurn: params.primaryOperatorTurn,
          inputProvenanceKind: params.inputProvenance?.kind,
          telephonyTurn: params.telephonyTurn,
          allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
          sessionKey: sandboxSessionKey,
          sessionId: params.sessionId,
          runId: params.runId,
          enforceOutsideTurnGate: true,
          // A teammate's message, else a harness's report to this session (`InputProvenance.chain`): the turn's sends
          // are that exchange's next hop.
          teamChatChain: params.teamChat?.record.chain ?? params.inputProvenance?.chain,
          teamChat: params.teamChat,
          agentDir,
          workspaceDir: effectiveWorkspace,
          // When sandboxing uses a copied workspace (`ro` or `none`), effectiveWorkspace points
          // at the sandbox copy. Spawned subagents should inherit the real workspace instead.
          spawnWorkspaceDir: resolveAttemptSpawnWorkspaceDir({
            sandbox,
            resolvedWorkspace,
          }),
          config: params.config,
          abortSignal: runAbortController.signal,
          modelProvider: params.model.provider,
          modelId: params.modelId,
          // The account this attempt is served on: a failover onto another account is a new attempt.
          authProfileId: params.authProfileId,
          // pi 0.82 narrows Model.compat to per-API pi compat shapes; our runtime
          // values still carry the Player One compat fields this config type names.
          modelCompat: params.model.compat as ModelCompatConfig | undefined,
          modelContextWindowTokens: params.model.contextWindow,
          modelAuthMode: resolveModelAuthMode(params.model.provider, params.config),
          currentChannelId: params.currentChannelId,
          currentThreadTs: params.currentThreadTs,
          currentMessageId: params.currentMessageId,
          replyToMode: params.replyToMode,
          hasRepliedRef: params.hasRepliedRef,
          modelHasVision,
          // An attempt keeps one account: a turn that falls back to another account runs a new attempt.
          soundReach: resolveSoundReach(params.model, params.authProfileId),
          requireExplicitMessageTarget: params.requireExplicitMessageTarget ?? isSubagentSessionKey(params.sessionKey),
          disableMessageTool: params.disableMessageTool,
          onYield: (message) => {
            yieldDetected = true;
            yieldMessage = message;
            queueYieldInterruptForSession?.();
            runAbortController.abort("sessions_yield");
            abortSessionForYield?.();
          },
          ...(declareOwnerOnlyDeferred
            ? {
                onDeferredOwnerOnlyTools: (stubs) => {
                  deferredOwnerOnlyToolsRaw = stubs;
                },
              }
            : {}),
        });
    const tools = sanitizeToolsForGoogle({
      tools: toolsEnabled ? toolsRaw : [],
      provider: params.provider,
    });
    const deferredOwnerOnlyTools = sanitizeToolsForGoogle({
      tools: toolsEnabled && declareOwnerOnlyDeferred ? deferredOwnerOnlyToolsRaw : [],
      provider: params.provider,
    });
    const clientTools = toolsEnabled && !engramPromptBuild ? params.clientTools : undefined;
    // A bundle's MCP and LSP servers are processes on the HOST, outside every
    // jail: a resident server's tools and the LSP tools are appended below
    // AFTER the per-turn allow-list, and the rest of the MCP tools join the
    // loadable universe (run/bundle-mcp-turn.ts). So a sandboxed run builds
    // neither; an operator who wants such a tool for a jailed agent has the
    // owner-authored `sandbox_` path.
    const readJailStatus = readAgentJailStatus(sessionAgentId, { sessionKey: params.sessionKey });
    const jailStatus = jailStatusForTurn({
      jailStatus: readJailStatus,
      senderIsOwner: params.senderIsOwner,
      fromInside: readJailStatus === "unknown" ? turnOriginIsOperator(params.runId) : undefined,
    });
    if (readJailStatus === "unknown" && jailStatus === "not_jailed") {
      log.warn(
        `jail status unknown (the agent registry cannot be read and its last good read does not name the agent); ` +
          `keeping tools for the operator's own turn. agent=${sessionAgentId} run=${params.runId}`,
      );
    }
    const allowHostBundles =
      toolsEnabled && !engramPromptBuild && !isPassthroughAgent && !sandbox?.enabled && jailStatus === "not_jailed";
    const bundleMcpRuntime = allowHostBundles
      ? await createBundleMcpToolRuntime({
          workspaceDir: effectiveWorkspace,
          agentId: sessionAgentId,
          cfg: params.config,
          senderIsOwner: params.senderIsOwner,
          ...(declareOwnerOnlyDeferred ? { excludeOwnerOnlyNames: true } : {}),
          reservedToolNames: [
            ...tools.map((tool) => tool.name),
            ...deferredOwnerOnlyTools.map((tool) => tool.name),
            ...(clientTools?.map((tool) => tool.function.name) ?? []),
          ],
        })
      : undefined;
    const bundleLspRuntime = allowHostBundles
      ? await createBundleLspToolRuntime({
          workspaceDir: effectiveWorkspace,
          agentId: sessionAgentId,
          cfg: params.config,
          reservedToolNames: [
            ...tools.map((tool) => tool.name),
            ...(clientTools?.map((tool) => tool.function.name) ?? []),
            ...(bundleMcpRuntime?.tools.map((tool) => tool.name) ?? []),
          ],
        })
      : undefined;
    // G1 patch (tiered-tools-visibility): early `before_prompt_build` invocation
    // to gather a per-turn API tools filter from plugins. Plugins return
    // `{ tools: { allow?, deny? } }` on the "tools" phase. Empty messages here
    // because the session manager has not loaded yet -- plugins computing prompt
    // context from messages branch on `event.phase === "context"` and skip this
    // phase. See private-repo/1p/plans/tiered-tools-visibility/PLAN.md and
    // plugin/patches/README.md for the full design.
    const toolsPhaseResult = engramPromptBuild
      ? undefined
      : await resolvePromptBuildHookResult({
          prompt: params.prompt,
          messages: [],
          hookCtx: promptHookCtx,
          hookRunner,
          legacyBeforeAgentStartResult: undefined,
          phase: "tools",
        }).catch((err) => {
          log.warn(`before_prompt_build (tools phase) failed: ${String(err)}`);
          return undefined as unknown as PluginHookBeforePromptBuildResult;
        });
    // The runtime is the ONE decider of the per-turn allow list: the plugin's
    // tools phase gathers visibility inputs and the decision happens here
    // (agents/tools/policy/turn-allow-list.ts). An empty decider output means
    // "no filter from the visibility decider", exactly the old `return {}`.
    // Plain `tools` filters from other plugins keep their contract: allow
    // intersects, deny unions, via the same merge the hook runner applies.
    // The turn's model settles two things the tools-phase gather could not:
    // whether the catalogue lets this model take a declared deferred universe,
    // and the session's owner authority. Both feed the allow list AND the plan,
    // from one object, because the kernel differs between the two paths (with
    // a universe the session's loads no longer join it) and two answers here
    // would put a loaded tool in the kernel and in the deferred block at once.
    const turnToolUniverseOptions: TurnToolUniverseOptions = {
      supportsDeferredToolUniverse,
      senderIsOwner: params.senderIsOwner,
      ...(declareOwnerOnlyDeferred ? { declareOwnerOnlyDeferred: true } : {}),
    };
    // The run's MCP tools: a resident server's and `server_prompt` ride every
    // turn; the rest are loadable like any tool, so the decider sees their
    // names beside the registry's. A public link's turn gets none of them.
    const gatheredToolVisibilityInputs = toolsPhaseResult?.toolVisibilityInputs;
    const bundleMcpTurnTools = gatheredToolVisibilityInputs?.openTurn
      ? NO_BUNDLE_MCP_TURN_TOOLS
      : splitBundleMcpTools(bundleMcpRuntime, gatheredToolVisibilityInputs);
    const toolVisibilityInputs = withLoadableMcpTools(gatheredToolVisibilityInputs, bundleMcpTurnTools.loadable);
    // One decision, both facts: the kernel (which is the allow list, and the
    // order the prefix cache depends on) and the already-declared names this
    // session has loaded, which have to stay dispatchable without joining it.
    const turnToolDispatch = toolVisibilityInputs
      ? resolveTurnToolDispatch(toolVisibilityInputs, turnToolUniverseOptions)
      : undefined;
    // No inputs from the tools phase, whatever the road (a handler the runner
    // caught, a runner that rejected, no hook at all), is "no filter" for the
    // operator's own turn and NO TOOL for a turn somebody else drives: a
    // visitor on a public link, a connected instance's chat, a remote peer.
    // Inputs with an empty decision are asked the same question, and answered
    // by classifyEmptyToolDecision. Asked only on those two paths, so every
    // other turn pays nothing (run/turn-tools-filter.ts).
    const decisionIsEmpty = !turnToolDispatch || turnToolDispatch.kernel.length === 0;
    const turnFromInside =
      decisionIsEmpty && !engramPromptBuild && toolsEnabled ? turnOriginIsOperator(params.runId) : undefined;
    const toolsFailClosed =
      !decisionIsEmpty || engramPromptBuild || !toolsEnabled
        ? null
        : resolveTurnToolsFailClosed({
            sessionKey: params.sessionKey,
            agentId: sessionAgentId,
            inputProvenanceKind: params.inputProvenance?.kind,
            senderIsOwner: params.senderIsOwner,
            jailStatus,
            fromInside: turnFromInside,
          });
    if (toolsFailClosed && !toolVisibilityInputs) {
      log.warn(
        `tiered-tools-visibility: the tools phase handed over no visibility inputs on a ${toolsFailClosed} turn; ` +
          `failing closed with no tool. agent=${sessionAgentId} run=${params.runId}`,
      );
    }
    const emptyToolDecision =
      toolVisibilityInputs && decisionIsEmpty && !engramPromptBuild && toolsEnabled
        ? classifyEmptyToolDecision({
            inputs: toolVisibilityInputs,
            failClosed: toolsFailClosed,
            fromInside: turnFromInside === true,
          })
        : undefined;
    if (emptyToolDecision && emptyToolDecision !== "unfiltered") {
      // A degraded turn, at info and once per agent and answer in five minutes:
      // the decider found no tool for an agent that should have a kernel
      // (turn-tools-filter.ts says when that happens).
      getTaggedLogger("tools-visibility").infoDedup({
        evt: "empty-tool-decision",
        run: params.runId,
        session: params.sessionKey,
        agent: sessionAgentId,
        answer: emptyToolDecision,
        whose: toolsFailClosed ?? (toolVisibilityInputs?.isSandbox ? "jailed" : turnFromInside ? "inside" : "outsider"),
        sig: `${sessionAgentId}:${emptyToolDecision}`,
      });
    }
    // The run tool plan, after the answer above: a turn that failed closed
    // declares no deferred universe either, or its definitions would reach the
    // provider as `defer_loading` entries the turn's own list withholds.
    const turnToolPlan = resolveSessionToolPlan({
      sessionKey: params.sessionKey,
      inputs: toolVisibilityInputs,
      options: turnToolUniverseOptions,
      // Engram pins its active tool surface exactly (assertEngramSessionIsolation),
      // so a declared universe would trip it; its surface is a clamp, not a
      // universe to declare. Sandboxed agents are excluded inside the resolver.
      eligible: !engramPromptBuild && toolsFailClosed === null && emptyToolDecision !== "failed_closed",
    });
    const toolsFilter = resolveTurnToolsFilter({
      toolsPhaseResult,
      decidedAllow: turnToolDispatch?.kernel,
      failClosed: toolsFailClosed,
      fromInside: turnFromInside,
    });
    // A bundle's host-side tools never reach a turn that failed closed (no
    // inputs, or an empty decision for a jailed agent or an outsider), nor a
    // public link's turn: a jailed agent never built them, and one that left
    // the jail after the visitor's message was admitted is answered with no
    // tool, which a host process must not undo.
    const withholdBundleTools =
      toolsFailClosed !== null || emptyToolDecision === "failed_closed" || toolVisibilityInputs?.openTurn !== undefined;
    // The run's tool universe: what the allow list filters, live attach and
    // the deferred block resolve from, and what a load may name. The loadable
    // MCP tools are in it, so they reach the turn exactly as a registry tool
    // does: when the session loaded them.
    const runTools = withholdBundleTools ? tools : [...tools, ...bundleMcpTurnTools.loadable];
    const baseTools = (() => {
      if (!toolsFilter) {
        return runTools;
      }
      // G1 patch (tiered-tools-visibility cache prefix): when an allow list
      // is provided, tools come out in **allow-list order**, not registry
      // order, so the role-default base prefix stays at positions 0..N-1
      // across every session of the agent and the prompt-prefix cache
      // (OpenAI auto, Anthropic cache_control) stays hot.
      const { tools: filtered, droppedFromAllow } = applyTurnToolsFilter(runTools, toolsFilter);
      const denyCount = toolsFilter.deny?.length ?? 0;
      if (!toolsFilter.allow) {
        log.debug(
          `tiered-tools-visibility: tools ${runTools.length} -> ${filtered.length}` +
            (denyCount ? ` deny=${denyCount}` : ""),
        );
        return filtered;
      }
      log.debug(
        `tiered-tools-visibility: tools ${runTools.length} -> ${filtered.length} allow=${toolsFilter.allow.length} (allow-order)` +
          (denyCount ? ` deny=${denyCount}` : ""),
      );
      // Names the session asked for (via loadedTools / role) that aren't in
      // the freshly-built tool set. Once dropped SILENTLY, which turned an
      // owner-only strip (or a registration gap) into an invisible "Tool X
      // not found" loop the model couldn't escape; reported instead.
      //
      // The reason has to name the real one: when the attempt built no tools
      // at all (a tool-free typed turn, a model with no tool support) every
      // name drops by construction, and reporting that as a registry fault --
      // or as the owner-only strip, when an owner-only name happens to sit in
      // the list -- sent two lanes into the tool-loading desync history for a
      // defect that was not there (tenant-1a2b3c4e 0.3.193, N2).
      const dropLog = buildTurnAllowDropLog({
        dropped: droppedFromAllow,
        senderIsOwner: params.senderIsOwner,
        toolsEnabled,
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
      });
      if (dropLog?.level === "warn") {
        log.warn(dropLog.message);
      } else if (dropLog) {
        log.debug(dropLog.message);
      }
      return filtered;
    })();
    // The resident MCP tools and the LSP tools are appended AFTER the allow
    // list, so no filter above reaches them; withheld on the same answer.
    const bundleTools = withholdBundleTools ? [] : [...bundleMcpTurnTools.resident, ...(bundleLspRuntime?.tools ?? [])];
    const effectiveTools = clampEngramTools({
      agentId: sessionAgentId,
      tools: [...baseTools, ...bundleTools],
      canonicalPromptAvailable: engramPromptBuild?.canonicalPromptAvailable ?? false,
    });
    // Dynamically loaded tools stay dispatchable but are kept out of the
    // system prompt so a mid-session tools_load cannot rewrite the cached
    // system segment (the tools_load result announces them instead).
    // One point read of this session's stored row, shared by the loaded-tool
    // names below and the model-copy capture switch further down: the capture
    // costs nothing at all when it is off, not even a metadata check.
    const sessionStoreEntry = params.sessionKey
      ? getSessionEntry(resolveStorePath(params.config?.session?.store, { agentId: sessionAgentId }), params.sessionKey)
      : undefined;
    // The agent's type now, and the one this chat was last told: a change
    // between the two is one line ahead of this turn's input, written below.
    const agentTypeNow = readAgentTypeForChat(sessionAgentId, params.config);
    const agentTypeRecorded = recordedAgentType(sessionStoreEntry, params.sessionId);
    let agentTypeTold = agentTypeRecorded ?? agentTypeNow;
    const sessionLoadedToolNames = (sessionStoreEntry as { loadedTools?: string[] } | undefined)?.loadedTools ?? [];
    // The session's compaction settings, read once for the whole attempt: the
    // turn, the compactor and the compaction call all take them from here.
    const compactionSettings = resolveCompactionSettings({
      config: params.config,
      sessionKey: params.sessionKey,
      entry: sessionStoreEntry,
    });
    const allowedToolNames = collectAllowedToolNames({
      tools: effectiveTools,
      clientTools,
    });
    // The dispatch surface is the SESSION's, not this turn's rendering of it:
    // the decider's `dispatchable` is the policy-filtered kernel plus what the
    // session has loaded, the same set whichever model carries the turn. The
    // set above is built from `effectiveTools`, which is the rendering -- and
    // on a flagged model that rendering keeps the session's loads in the
    // deferred block, so reading dispatch off it loses them. That is the
    // 0.3.244 loop: the model emitted `job_list`, the progressive-disclosure
    // guard below saw a name it did not recognise and rewrote it into
    // `tools_load`, which answered "already loaded" 30 times (sd244jobs2).
    //
    // A name still has to have a definition on this run, so the union is taken
    // against the run's own tool universe and the turn's deny filter. On an
    // unflagged model every dispatchable name is already in `effectiveTools`,
    // so this adds nothing and the run takes exactly the path it took before.
    const allToolNames = runTools.map((tool) => tool.name);
    // A turn whose empty decision failed closed dispatches nothing, the
    // session's earlier loads included: the same answer as its tool list.
    for (const name of resolveTurnDispatchExtras({
      dispatchable: turnToolDispatch?.dispatchable,
      emptyToolDecision,
      runToolNames: allToolNames,
      deny: toolsFilter?.deny,
    })) {
      allowedToolNames.add(name);
    }
    const loadableToolNames = engramPromptBuild
      ? new Set<string>()
      : buildLoadableToolNameSet({
          allToolNames,
          allowedToolNames,
        });
    // Tool results are masked of stored secrets only where this turn can undo
    // it: `tools_load` dispatchable and `tool_result_unmask` reachable through
    // it, neither denied by the turn's filter (tool-result-mask/).
    const toolResultMaskScope = turnCanUnmask({
      allowed: allowedToolNames,
      loadable: loadableToolNames,
      deny: toolsFilter?.deny,
    })
      ? { sessionKey: sandboxSessionKey }
      : undefined;
    logToolSchemasForGoogle({ tools: effectiveTools, provider: params.provider });

    const machineName = await getMachineDisplayName();
    const runtimeChannel = normalizeMessageChannel(params.messageChannel ?? params.messageProvider);
    let runtimeCapabilities = runtimeChannel
      ? (resolveChannelCapabilities({
          cfg: params.config,
          channel: runtimeChannel,
          accountId: params.agentAccountId,
        }) ?? [])
      : undefined;
    if (runtimeChannel === "telegram" && params.config) {
      const inlineButtonsScope = resolveTelegramInlineButtonsScope({
        cfg: params.config,
        accountId: params.agentAccountId ?? undefined,
      });
      if (inlineButtonsScope !== "off") {
        if (!runtimeCapabilities) {
          runtimeCapabilities = [];
        }
        if (!runtimeCapabilities.some((cap) => cap.trim().toLowerCase() === "inlinebuttons")) {
          runtimeCapabilities.push("inlineButtons");
        }
      }
    }
    const reactionGuidance =
      runtimeChannel && params.config
        ? (() => {
            if (runtimeChannel === "telegram") {
              const resolved = resolveTelegramReactionLevel({
                cfg: params.config,
                accountId: params.agentAccountId ?? undefined,
              });
              const level = resolved.agentReactionGuidance;
              return level ? { level, channel: "Telegram" } : undefined;
            }
            if (runtimeChannel === "signal") {
              const resolved = resolveSignalReactionLevel({
                cfg: params.config,
                accountId: params.agentAccountId ?? undefined,
              });
              const level = resolved.agentReactionGuidance;
              return level ? { level, channel: "Signal" } : undefined;
            }
            return undefined;
          })()
        : undefined;
    const sandboxInfo = buildEmbeddedSandboxInfo(sandbox, params.bashElevated);
    const reasoningTagHint = isReasoningTagProvider(params.provider);
    // Resolve channel-specific message actions for system prompt
    const channelActions = runtimeChannel
      ? listChannelSupportedActions(
          buildEmbeddedMessageActionDiscoveryInput({
            cfg: params.config,
            channel: runtimeChannel,
            currentChannelId: params.currentChannelId,
            currentThreadTs: params.currentThreadTs,
            currentMessageId: params.currentMessageId,
            accountId: params.agentAccountId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            agentId: sessionAgentId,
            senderId: params.senderId,
          }),
        )
      : undefined;
    const messageToolHints = runtimeChannel
      ? resolveChannelMessageToolHints({
          cfg: params.config,
          channel: runtimeChannel,
          accountId: params.agentAccountId,
        })
      : undefined;

    const defaultModelRef = resolveDefaultModelForAgent({
      cfg: params.config ?? {},
      agentId: sessionAgentId,
    });
    // Absent when the router has no model; this run has its own either way.
    const defaultModelLabel = defaultModelRef ? `${defaultModelRef.provider}/${defaultModelRef.model}` : undefined;
    const { runtimeInfo, userTimezone, userTime, userTimeFormat } = buildSystemPromptParams({
      config: params.config,
      agentId: sessionAgentId,
      workspaceDir: effectiveWorkspace,
      cwd: effectiveWorkspace,
      runtime: {
        host: machineName,
        os: `${os.type()} ${os.release()}`,
        arch: os.arch(),
        node: process.version,
        model: `${params.provider}/${params.modelId}`,
        defaultModel: defaultModelLabel,
        shell: detectRuntimeShell(),
        channel: runtimeChannel,
        capabilities: runtimeCapabilities,
        channelActions,
      },
    });
    const isDefaultAgent = sessionAgentId === defaultAgentId;
    const promptMode = resolvePromptModeForSession(params.sessionKey);
    const ttsHint = params.config ? buildTtsSystemPromptHint(params.config) : undefined;
    const ownerDisplay = resolveOwnerDisplaySetting(params.config);
    const heartbeatPrompt = isDefaultAgent
      ? resolveSentryPrompt(params.config?.agents?.defaults?.sentry?.prompt)
      : undefined;

    const appendPrompt = resolveAttemptSystemPrompt({
      engramPromptBuild,
      buildOrdinary: () =>
        buildEmbeddedSystemPrompt({
          workspaceDir: effectiveWorkspace,
          defaultThinkLevel: params.thinkLevel,
          reasoningLevel: params.reasoningLevel ?? "off",
          extraSystemPrompt: params.extraSystemPrompt,
          ownerNumbers: params.ownerNumbers,
          ownerDisplay: ownerDisplay.ownerDisplay,
          ownerDisplaySecret: ownerDisplay.ownerDisplaySecret, // secret-scan-ok
          reasoningTagHint,
          heartbeatPrompt,
          skillsPrompt,
          ttsHint,
          workspaceNotes,
          reactionGuidance,
          promptMode,
          acpEnabled: params.config?.acp?.enabled !== false,
          runtimeInfo,
          messageToolHints,
          sandboxInfo,
          tools: effectiveTools,
          sessionLoadedToolNames,
          modelAliasLines: buildModelAliasLines(params.config),
          userTimezone,
          userTime,
          userTimeFormat,
          contextFiles,
          memoryCitationsMode: params.config?.memory?.citations,
          hideHostPaths: isOutsideOwnerViewTurn({
            cfg: params.config,
            agentId: sessionAgentId,
            sessionKey: sandboxSessionKey,
            spawnedBy: params.spawnedBy ?? undefined,
            senderIsOwner: params.senderIsOwner,
            telephonyTurn: params.telephonyTurn,
            sandboxed: Boolean(sandbox?.enabled),
            runId: params.runId,
          }),
          suppressSections: promptSuppressSections(),
        }),
    });
    const systemPromptReport = buildSystemPromptReport({
      source: "run",
      generatedAt: Date.now(),
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      provider: params.provider,
      model: params.modelId,
      workspaceDir: effectiveWorkspace,
      bootstrapMaxChars,
      bootstrapTotalMaxChars,
      bootstrapTruncation: promptResources
        ? buildBootstrapTruncationReportMeta({
            analysis: promptResources.bootstrap.bootstrapAnalysis,
            warningMode: promptResources.bootstrap.bootstrapPromptWarningMode,
            warning: bootstrapPromptWarning,
          })
        : undefined,
      sandbox: (() => {
        const runtime = resolveSandboxRuntimeStatus({
          cfg: params.config,
          sessionKey: sandboxSessionKey,
        });
        return { mode: runtime.mode, sandboxed: runtime.sandboxed };
      })(),
      systemPrompt: appendPrompt,
      bootstrapFiles: hookAdjustedBootstrapFiles,
      injectedFiles: contextFiles,
      skillsPrompt,
      tools: effectiveTools,
    });
    const systemPromptOverride = createSystemPromptOverride(appendPrompt);
    let systemPromptText = systemPromptOverride();

    const sessionLock = await acquireSessionWriteLock({
      sessionFile: params.sessionFile,
      maxHoldMs: resolveSessionLockMaxHoldFromTimeout({
        timeoutMs: resolveRunTimeoutWithCompactionGraceMs({
          runTimeoutMs: params.timeoutMs,
          compactionTimeoutMs: resolveCompactionTimeoutMs(params.config),
        }),
      }),
    });

    let sessionManager: ReturnType<typeof guardSessionManager> | undefined;
    let session: Awaited<ReturnType<typeof createHeadlessAgentSession>>["session"] | undefined;
    let removeStaleLockGrantGuard: (() => void) | undefined;
    let removeReplyTimeContext: (() => void) | undefined;
    let removePinnedFiles: (() => void) | undefined;
    let removeTrailingModelContext: (() => void) | undefined;
    let removeToolResultContextGuard: (() => void) | undefined;
    let removeTeamChatRunInputRecord: (() => void) | undefined;
    let restoreRetryBudget: (() => void) | undefined;
    let retryBudgetCleanup: (() => void) | undefined;
    /** How the run ended, for the teardown's wait (`resolveTeardownIdleWaitMs`). */
    let teardownRun: { aborted: boolean; timedOut: boolean; abortSignalReason: unknown } | undefined;
    try {
      await params.beforeSessionAccess?.();
      await repairSessionFileIfNeeded({
        sessionFile: params.sessionFile,
        warn: (message) => log.warn(message),
        onScan: (stats) => recordSessionRepair(params.sessionKey, stats),
      });
      const hadSessionFile = await fs
        .stat(params.sessionFile)
        .then(() => true)
        .catch(falseIfNotFound);
      const playerOneSessionVersion =
        !hadSessionFile && params.sessionKey
          ? (() => {
              const entry = getSessionEntry(
                resolveStorePath(params.config?.session?.store, { agentId: sessionAgentId }),
                params.sessionKey,
              );
              return entry?.sessionId === params.sessionId ? entry.playerOneSessionVersion : undefined;
            })()
          : undefined;

      const transcriptPolicy = resolveTranscriptPolicy({
        modelApi: params.model?.api,
        provider: params.provider,
        modelId: params.modelId,
        config: params.config,
      });

      // G1 patch (turn-timing): the transcript load grows with conversation
      // length and is a prime "delay before the response starts" suspect.
      const sessionLoadStartedAt = Date.now();
      await prewarmSessionFile(params.sessionFile);
      // Read and parsed off the loop (`sessions/session-manager-open.ts`). This
      // is the 0.3.197 tenant's worst block: ONE task on the main session's lane
      // held the thread for 12848 ms with `queueAhead=0`, which is a turn paying
      // `SessionManager.open` over a transcript of the order of 100 MB. The
      // 0.3.196 drain budget bounds what a lane's queue sums to and cannot bound
      // one task's own synchronous prefix.
      const preferCompactedTail = hadSessionFile && isMeasuredBasePrompt(sessionStoreEntry?.measuredBasePrompt);
      const sessionOpen = await openSessionManagerOffLoop(params.sessionFile, "turn:session-load", {
        preferCompactedTail,
      });
      if (sessionOpen.path !== "preloaded" && sessionOpen.path !== "tail") {
        log.info(
          `[session-load] whole-file open: run=${params.runId} path=${sessionOpen.path} loopMs=${sessionOpen.loopMs}`,
        );
      }
      if (hadSessionFile && sessionOpen.path !== "tail") {
        const tailFallbackReason = preferCompactedTail
          ? (sessionOpen.tailFallbackReason ?? "unknown")
          : "no_measured_base_prompt";
        log.info(
          `[session-load] tail-open fallback: run=${params.runId} reason=${tailFallbackReason} path=${sessionOpen.path} loopMs=${sessionOpen.loopMs}`,
        );
      }
      const isPreCompactionCheck = params.inputSystemEntry?.type === "pre-compaction-check";
      const stampsTurnStart = !isPreCompactionCheck && !params.promptDryRun && !params.compactOnly;
      sessionManager = guardSessionManager(sessionOpen.manager, {
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        clientMessageId: params.clientMessageId,
        turnStartId: stampsTurnStart ? params.turnStartId : undefined,
        uiResponse: params.uiResponse,
        replyToMessage: params.replyToMessage,
        inputProvenance: params.inputProvenance,
        teamChat: params.teamChat,
        suppressAssistantDisplay: params.suppressAssistantDisplay,
        omitAssistantTextPersistence: isPreCompactionCheck,
        allowSyntheticToolResults: transcriptPolicy.allowSyntheticToolResults,
      });
      drainPendingTeamChatPostsIntoSessionManager(sessionManager, params.sessionKey);
      trackSessionManagerAccess(params.sessionFile);
      recordSessionLoad(params.sessionKey, Date.now() - sessionLoadStartedAt);

      await runAttemptContextEngineBootstrap({
        hadSessionFile,
        contextEngine: attemptContextEngine,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        sessionFile: params.sessionFile,
        sessionManager,
        runtimeContext: buildAfterTurnRuntimeContext({
          attempt: params,
          workspaceDir: effectiveWorkspace,
          agentDir,
        }),
        runMaintenance: async (contextParams) =>
          await runContextEngineMaintenance({
            contextEngine: contextParams.contextEngine as never,
            sessionId: contextParams.sessionId,
            sessionKey: contextParams.sessionKey,
            sessionFile: contextParams.sessionFile,
            reason: contextParams.reason,
            sessionManager: contextParams.sessionManager as never,
            runtimeContext: contextParams.runtimeContext,
          }),
        warn: (message) => log.warn(message),
      });

      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile: params.sessionFile,
        hadSessionFile,
        sessionId: params.sessionId,
        cwd: effectiveWorkspace,
        playerOneSessionVersion,
      });

      const settingsManager = createPreparedEmbeddedPiSettingsManager({
        cwd: effectiveWorkspace,
        agentDir,
        cfg: params.config,
      });
      const engramCompactionSession = isEngramAgentId(sessionAgentId);
      const managedCompactionSession =
        !engramCompactionSession && isPlayerOneManagedCompactionMode(params.config?.agents?.defaults?.compaction?.mode);
      applyPiAutoCompactionGuard({
        settingsManager,
        managedSession: managedCompactionSession,
        contextEngineInfo: attemptContextEngine?.info,
      });
      const effectiveContextWindowTokens = Math.max(
        1,
        Math.floor(
          params.contextTokenBudget ?? params.model.contextWindow ?? params.model.maxTokens ?? DEFAULT_CONTEXT_TOKENS,
        ),
      );
      // The summary size the session's settings come to on this window and
      // model: the size the compaction call asks for and its reply room, and
      // the summary in the boundary resolver's floor.
      const compactionSummarySize = resolveCompactionSummarySize({
        summary: compactionSettings.summary,
        contextWindowTokens: effectiveContextWindowTokens, // secret-scan-ok -- token count
        maxOutputTokens: params.model.maxTokens, // secret-scan-ok -- token count
      });
      const warningSessionKey = params.sessionKey?.trim();
      let compactionBoundaries: CompactionBoundaries | undefined;
      let estimatedImmutablePromptTokens = 0;
      let preflightImpossibleFitReason: CompactionBoundaries["impossibleFitReason"];
      let playerOneCompactionScheduler: ReturnType<typeof createPlayerOneCompactionScheduler> | undefined;
      // The session's trigger on this window, counted above its measured base (run/compaction-trigger.ts).
      let compactionThreshold: AttemptCompactionThreshold | undefined;
      let onCompactionThresholdMoved: (() => void) | undefined;
      let playerOneCompactionPaused = false;
      // True while this attempt sends its own compaction call: the one-off request is not a turn's,
      // so the size observers and the pause capture leave it alone.
      let compactionCacheCallInFlight = false;
      let compactionCacheCallCheckpoint: CompactionCacheCallCheckpoint | undefined;
      // Why a run that only compacts made no checkpoint (run/compact-only.ts).
      let compactOnlySkipReason: CompactOnlySkipReason | undefined;
      // Set where the stream installed below keeps state between requests, so the call asks it for a whole one.
      let compactionCacheCallTurnTransport: CompactionCacheCallTransport | undefined;
      // The run was handed fewer turns than the transcript holds (a channel's history limit):
      // a summary of what the model saw would not cover what the compaction replaces.
      let historyLimitedForRun = false;
      let playerOneCompactionPausedRequest: PlayerOneCompactionRequest | undefined;
      let playerOneCompactionPausePropagated = false;
      let playerOneCompactionSafeSeamSnapshot: PlayerOneCompactionSafeSeamSnapshot | undefined;
      // The agent's own model switch, offered to this turn (run/model-switch-seam.ts):
      // pending from the offer, paused once the next provider call meets it.
      let modelSwitchPending: ModelSwitchTarget | undefined;
      let modelSwitchPaused = false;
      let modelSwitchPausePropagated = false;
      let modelSwitchSnapshot: PlayerOneCompactionSafeSeamSnapshot | undefined;
      let compactionWarningMonitor: ReturnType<typeof createCompactionWarningMonitor> | undefined;
      // Whether another model call follows the observation the monitor is
      // reading: always at a seam, and at a reply only when the turn goes on.
      // The warning joins the turn only then, and is never a turn of its own.
      let warningCallFollows = true;
      // The context notices at 60/80/90% (context-notices.ts): decided at each
      // reply's measurement, given to the session without starting a turn.
      let contextNoticeMonitor: ReturnType<typeof createContextNoticeMonitor> | undefined;
      let observeContextNotice: ((projectedTokens: number, callFollows: boolean) => void) | undefined;
      let refreshCompactionBoundaryInputs: (() => void) | undefined;
      const configuredExtraParams = resolveExtraParams({
        cfg: params.config,
        provider: params.provider,
        modelId: params.modelId,
        agentId: sessionAgentId,
      });
      const attemptExtraParams = Object.fromEntries(
        Object.entries({
          ...params.streamParams,
          fastMode: params.fastMode,
          responsesServerCompaction: params.config?.agents?.defaults?.compaction?.openaiServerCompaction,
        }).filter(([, value]) => value !== undefined),
      );
      // Sets compaction/pruning runtime state and returns extension factories
      // that must be passed to the resource loader for the safeguard to be active.
      const extensionFactories = engramPromptBuild
        ? []
        : buildEmbeddedExtensionFactories({
            cfg: params.config,
            sessionManager,
            provider: params.provider,
            modelId: params.modelId,
            model: params.model,
            listedCost: params.listedModelCost ?? params.model.cost,
            agentDir,
            workspaceDir: resolvedWorkspace,
            authProfileId: params.authProfileId,
            // Placed by itself: not picked for the chat, nor named by the turn's own list.
            ...(params.authProfileIdSource === "auto" && params.allowedProfileIds === undefined
              ? { authProfilePlaced: true }
              : {}),
            ...(params.poolId ? { poolId: params.poolId } : {}),
            ...(params.allowedProfileIds !== undefined ? { allowedProfileIds: params.allowedProfileIds } : {}),
            ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
            ...(params.operatorPickedModel ? { operatorPickedModel: true } : {}),
            sessionKey: params.sessionKey,
            runId: params.runId,
            compactionSettings,
          });
      const resourceLoader = await createEmbeddedResourceLoader({
        agentId: sessionAgentId,
        cwd: resolvedWorkspace,
        agentDir,
        settingsManager,
        extensionFactories,
        systemPrompt: systemPromptText,
      });

      const clientToolLoopDetection = resolveToolLoopDetectionConfig({
        cfg: params.config,
        agentId: sessionAgentId,
      });
      const turnHookContext = {
        agentId: sessionAgentId,
        sessionKey: sandboxSessionKey,
        sessionId: params.sessionId,
        runId: params.runId,
        loopDetection: clientToolLoopDetection,
        enforceOutsideTurnGate: true,
        sandboxed: Boolean(sandbox?.enabled),
      };

      const contextSearchReachable = isContextSearchReachable(allowedToolNames, loadableToolNames);
      const nativeExecRepoNudge = createNativeExecRepoNudgeHook({
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        spawnedBy: params.spawnedBy ?? undefined,
        sandboxed: Boolean(sandbox?.enabled),
        contextSearchReachable,
        engramPromptBuild: Boolean(engramPromptBuild),
        getBranchEntries: () =>
          typeof sessionManager?.getBranch === "function" ? sessionManager.getBranch() : undefined,
      });

      const { customTools } = splitSdkTools({
        tools: effectiveTools,
        sandboxEnabled: !!sandbox?.enabled,
        maskScope: toolResultMaskScope,
        hookContext: turnHookContext,
        onToolExecuted: nativeExecRepoNudge?.onToolExecuted,
      });

      // Add client tools (OpenResponses hosted tools) to customTools
      let clientToolCallDetected: { name: string; params: Record<string, unknown> } | null = null;
      const clientToolDefs = clientTools
        ? toClientToolDefinitions(
            clientTools,
            (toolName, toolParams) => {
              clientToolCallDetected = { name: toolName, params: toolParams };
            },
            turnHookContext,
          )
        : [];

      // Continuation-free tool loading: a successful tools_load attaches the
      // new definitions to the live agent so the model keeps its current turn
      // (no [[oc:tools-loaded]] wake-up, no NO_REPLY ceremony). The resolver
      // draws from the full pre-visibility tool universe and applies the same
      // sandbox split the initial tool set went through.
      // One view of the run's tool plan, with what the session held when the run began, for the live attach and the
      // payload wrapper alike. The attach once got the plan without the held set, so it re-announced a tool the
      // request was sending immediate, pi deferred it and the tool block changed (A-1125-69: Email triage re-loading
      // `decide`, read 0; Frank: an already-loaded tool changes nothing).
      const runToolPlan = withSessionLoads(turnToolPlan, toolVisibilityInputs?.loadedTools ?? []);
      const liveToolAttach = createLiveToolAttach({
        resolveDefs: (names) => {
          if (names.length === 0) {
            return [];
          }
          const wanted = new Set(names);
          const universeDefs = runTools.filter((tool) => wanted.has(tool.name));
          return splitSdkTools({
            tools: universeDefs,
            sandboxEnabled: !!sandbox?.enabled,
            maskScope: toolResultMaskScope,
            hookContext: turnHookContext,
            onToolExecuted: nativeExecRepoNudge?.onToolExecuted,
          }).customTools;
        },
        allowedToolNames,
        loadableToolNames,
        toolPlan: runToolPlan,
        // Where the next turn renders a tool loaded now, so the attach puts it
        // there and the next turn, and a compaction, read the cache. A model
        // with a declared universe appends nothing, and keeps its own order.
        ...(isRunToolPlanActive(turnToolPlan)
          ? {}
          : {
              nextTurnToolOrder: (attached: readonly string[]) =>
                nextTurnToolNames({
                  inputs: toolVisibilityInputs,
                  options: turnToolUniverseOptions,
                  attached,
                  toolsPhaseResult,
                  runToolNames: allToolNames,
                  bundleToolNames: bundleTools.map((tool) => tool.name),
                }),
            }),
        runId: params.runId,
        sessionKey: params.sessionKey,
      });

      // The deferred universe joins the array pi serialises, from the FIRST
      // call of the session. Nothing else placed it: the allow list is the
      // kernel and also the dispatch surface, so widening it would make a
      // deferred tool callable, and live attach only reacts to a load. The
      // request therefore has to carry the definitions up front, which is the
      // whole mechanism -- they ride as `defer_loading: true` entries behind
      // the tools breakpoint (marked by the Anthropic payload wrapper), so
      // Anthropic keeps them out of the context window and out of the cached
      // prefix, and a `tool_reference` on a tools_load result reveals one
      // without the array ever changing.
      //
      // Dispatch is untouched (design invariant 7): `allowedToolNames` is
      // still the kernel, so the progressive-disclosure guard rewrites a call
      // to one of these into `tools_load` exactly as it does today.
      const deferredToolDefs = (() => {
        if (!isRunToolPlanActive(turnToolPlan)) {
          return [];
        }
        const alreadyPresent = new Set(customTools.map((tool) => tool.name));
        const wanted = turnToolPlan.deferred.filter((name) => !alreadyPresent.has(name));
        if (wanted.length === 0) {
          return [];
        }
        const wantedSet = new Set(wanted);
        const resolved = splitSdkTools({
          tools: [...runTools, ...deferredOwnerOnlyTools].filter((tool) => wantedSet.has(tool.name)),
          sandboxEnabled: !!sandbox?.enabled,
          maskScope: toolResultMaskScope,
          hookContext: turnHookContext,
          onToolExecuted: nativeExecRepoNudge?.onToolExecuted,
        }).customTools;
        const byName = new Map(resolved.map((tool) => [tool.name, tool]));
        // Plan order, so the array pi hands us is already the order the
        // wrapper would impose. A name the registry no longer carries is
        // simply absent; live attach reports it if a load ever asks for it.
        return turnToolPlan.deferred
          .map((name) => byName.get(name))
          .filter((tool): tool is NonNullable<typeof tool> => tool !== undefined);
      })();

      // The two universes have to agree, and nothing said so when they did not.
      // A plan-deferred name the run's own tool set cannot produce is declared
      // to nobody: the model never sees it, and every later `tools_load` of it
      // answers "available next turn" for the life of the session, because the
      // next turn has the same fingerprint and the same absence.
      if (isRunToolPlanActive(turnToolPlan)) {
        const sent = new Set([...customTools, ...deferredToolDefs].map((tool) => tool.name));
        const undeclared = turnToolPlan.deferred.filter((name) => !sent.has(name));
        if (undeclared.length > 0) {
          log.warn(
            `run tool plan declares [${undeclared.join(", ")}] but this run has no definition for ` +
              `${undeclared.length === 1 ? "it" : "them"}, so ${undeclared.length === 1 ? "it is" : "they are"} ` +
              `not on the request. A load of ${undeclared.length === 1 ? "it" : "them"} will report "available ` +
              `next turn" until the plan's fingerprint moves. runId=${params.runId} sessionKey=${params.sessionKey}`,
          );
        }
      }

      const allCustomTools = liveToolAttach.wrapTools([...customTools, ...clientToolDefs, ...deferredToolDefs]);

      // pi 0.82 gates prompt() on the runtime knowing the model's provider;
      // inline-config and plugin-dynamic models need a minimal registration.
      await ensureRuntimeAuthForModel(params.modelRegistry, params.model);

      ({ session } = await createHeadlessAgentSession({
        cwd: resolvedWorkspace,
        agentDir,
        // pi 0.82: createAgentSession takes the composed ModelRuntime instead
        // of authStorage/modelRegistry; the discovered registry carries it.
        modelRuntime: params.modelRegistry.modelRuntime,
        model: params.model,
        thinkingLevel: mapThinkingLevel(params.thinkLevel),
        // pi 0.82: `tools` is now a name allowlist (an empty one would disable
        // custom tools too). Everything goes through customTools here, so just
        // disable pi's default built-in coding tools.
        noTools: "builtin",
        customTools: allCustomTools,
        sessionManager,
        settingsManager,
        resourceLoader,
      }));
      applySystemPromptOverrideToSession(session, systemPromptText);
      if (!session) {
        throw new Error("Embedded agent session missing");
      }
      liveToolAttach.setAgent(session.agent);
      installToolResultErrorAlignment(session.agent);
      // pi 0.82: per-call api keys reach a custom streamFunction only through
      // the agent's getApiKey callback; wire it to the credential store that
      // run.ts injects runtime keys into.
      installRuntimeApiKeyResolver(session.agent, params.authStorage);
      assertEngramSessionIsolation({
        agentId: sessionAgentId,
        session,
        expectedToolNames: effectiveTools.map((tool) => tool.name),
        expectedSystemPrompt: systemPromptText,
      });
      const activeSession = session;
      const activeSessionManager = sessionManager;
      const capturePlayerOneCompactionPause = (pause: PlayerOneCompactionSafeSeamPause) => {
        if (compactionCacheCallInFlight) {
          return;
        }
        playerOneCompactionPausedRequest = pause.request;
        playerOneCompactionPaused = true;
        playerOneCompactionSafeSeamSnapshot = capturePlayerOneCompactionSafeSeamSnapshot({
          session: activeSession,
          sessionManager: activeSessionManager,
        });
      };
      // Only a reply's measured size raises the session's trigger; the seam
      // before each model call pauses for what is pending and reads no size.
      const compactionTriggerObservers = createCompactionTriggerObservers({
        scheduler: () => playerOneCompactionScheduler,
        boundaries: () => compactionBoundaries,
        threshold: () => compactionThreshold,
        onThresholdMoved: () => onCompactionThresholdMoved?.(),
        onPause: (pause) => {
          // Pi deliberately converts transformContext failures into a
          // zero-usage assistant error. Capture the control signal at
          // its source so the later message_end observation cannot
          // erase the pending request before run.ts receives it.
          capturePlayerOneCompactionPause(pause);
        },
      });
      const captureModelSwitchPause = () => {
        if (compactionCacheCallInFlight) {
          return;
        }
        modelSwitchPaused = true;
        modelSwitchSnapshot = capturePlayerOneCompactionSafeSeamSnapshot({
          session: activeSession,
          sessionManager: activeSessionManager,
        });
      };
      if (params.acceptsModelSwitch) {
        modelSwitchCleanup = registerRunModelSwitch([params.sessionKey ?? "", sandboxSessionKey ?? ""], (target) => {
          const current = { provider: params.provider, model: params.modelId };
          if (
            target.provider.toLowerCase() === current.provider.toLowerCase() &&
            target.model === current.model &&
            (target.thinkLevel === undefined || target.thinkLevel === params.thinkLevel)
          ) {
            modelSwitchPending = undefined;
            return { accepted: false, reason: "unchanged" };
          }
          // The agent asked this turn to compact first: the seam is the
          // compaction's, and the switch applies from the next run.
          if (agentCompactionHoldsSeam(playerOneCompactionScheduler)) {
            return { accepted: false, reason: "compaction_pending" };
          }
          modelSwitchPending = target;
          log.info(
            `model switch offered mid-turn: ${current.provider}/${current.model}[${params.thinkLevel ?? "-"}] -> ` +
              `${target.provider}/${target.model}[${target.thinkLevel ?? "-"}] ` +
              `runId=${params.runId} sessionKey=${params.sessionKey ?? "?"}`,
          );
          return { accepted: true };
        });
      }
      // A compaction asked for while the turn runs, by its agent
      // (`oc_subagents` action `compact`) or by the operator
      // (agents/compaction-request.ts), through run/agent-compaction-seam.ts:
      // a request on this attempt's scheduler, compacted at the next safe seam
      // by the same path as every other. A run that only compacts has no seam.
      if (!engramCompactionSession && !params.compactOnly) {
        agentCompactionCleanup = registerRunAgentCompaction(
          [params.sessionKey, sandboxSessionKey],
          (cause, confirmedPins) => {
            if (params.onPreCompactionConfirmed) {
              if (cause !== "agent_requested") {
                return { accepted: false, reason: "unavailable" };
              }
              params.onPreCompactionConfirmed(confirmedPins ?? []);
              log.info(`pre-compaction check confirmed: pins=${confirmedPins?.length ?? 0} runId=${params.runId}`);
              return { accepted: true };
            }
            const offer = requestAgentCompaction({
              switchPending: modelSwitchPending !== undefined,
              scheduler: playerOneCompactionScheduler,
              boundaries: compactionBoundaries,
              cause,
              confirmedPins,
            });
            log.info(
              `agent compaction requested: cause=${cause} accepted=${offer.accepted}` +
                `${offer.accepted ? "" : ` reason=${offer.reason}`} runId=${params.runId}`,
            );
            return offer;
          },
        );
      }
      let fallbackSystemEntry = params.resumeFailedTurn
        ? undefined
        : prepareFallbackTransitionContext({
            session: activeSession,
            sessionManager,
            preDispatchFallbackTransition: params.preDispatchFallbackTransition,
            fallbackTransition: params.fallbackTransition,
            runId: params.runId,
            resumeFailedTurn: false,
            suppressModelContext: isEngramAgentId(sessionAgentId),
          });
      if (params.resumeFailedTurn) {
        // Keep the failed provider response out of all sanitisation and context
        // assembly stages. The fallback entry is appended after those stages so
        // provider turn merging cannot absorb the actionable current input.
        stripTrailingFailedAssistantMessages(activeSession);
      }
      // Drain the ENTIRE steering queue at each tool-call seam instead of one
      // message per seam (pi default "one-at-a-time"). So when several mid-turn
      // messages are queued, they all land at the first seam together rather
      // than trickling out across successive tool calls.
      activeSession.agent.steeringMode = "all";
      // The files pinned to this session (arc), read now because the seam that
      // delivers them is synchronous. A session with none reads nothing and
      // installs nothing.
      const pinnedFiles = await preparePinnedFiles({
        cfg: params.config,
        sessionKey: params.sessionKey,
        entry: sessionStoreEntry,
      });
      // Innermost steering-queue drain guard: drops stale `lock` `granted`
      // notices before reply-time, pinned-files, or trailing context see them.
      removeStaleLockGrantGuard = installStaleLockGrantDrainGuard(activeSession.agent);
      removeReplyTimeContext = installAttemptReplyTimeContext({
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        telephonyTurn: params.telephonyTurn,
        senderIsOwner: params.senderIsOwner,
        agent: activeSession.agent,
      });
      // After the reply-time context and before the trailing context, so a
      // call that gets all three reads: time line, pinned files, trailing copy.
      if (pinnedFiles) {
        removePinnedFiles = attachPinnedFiles(activeSession.agent, {
          prepared: pinnedFiles,
          sessionKey: params.sessionKey,
        });
      }
      abortSessionForYield = () => {
        yieldAbortSettled = Promise.resolve(activeSession.abort());
      };
      queueYieldInterruptForSession = () => {
        queueSessionsYieldInterruptMessage(activeSession);
      };
      // G1 patch (auto-yield-after-tools-load): publish a per-session yield
      // trigger so plugin tools can end this attempt via the SAME path as the
      // `sessions_yield` tool — without the model emitting a bare NO_REPLY.
      // The team-orchestration plugin's `tools_load` calls this after loading
      // tools, so the auto-bump continuation fires even for models (Grok) that
      // never yield on their own and instead spin on `exec` echoes. Reuses the
      // "sessions_yield" abort reason so all downstream clean-stop handling is
      // unchanged. Registered under both the real and sandbox session keys
      // because plugin tools may be invoked with either. Mirrors the
      // announce-suppression auto-bump marker.
      // See plugin/patches/auto-yield-after-tools-load.md.
      {
        const resumeTask = resolveToolsLoadContinuationResumeTask(params);
        const trigger = (message?: string, options?: SessionYieldTriggerOptions): SessionYieldTriggerResult | void => {
          if (yieldDetected) {
            return resumeTask ? { resumeTask } : undefined;
          }
          yieldDetected = true;
          yieldMessage = message ?? "Tools loaded — continuing with the new tools attached.";
          if (
            typeof options?.settleTimeoutMs === "number" &&
            Number.isFinite(options.settleTimeoutMs) &&
            options.settleTimeoutMs > 0
          ) {
            yieldSettleTimeoutMs = options.settleTimeoutMs;
          }
          queueYieldInterruptForSession?.();
          runAbortController.abort("sessions_yield");
          abortSessionForYield?.();
          return resumeTask ? { resumeTask } : undefined;
        };
        yieldTriggerCleanup = sessionYieldTriggers.register([params.sessionKey, sandboxSessionKey], trigger);
      }
      removeToolResultContextGuard = installToolResultContextGuard({
        agent: activeSession.agent,
        contextWindowTokens: effectiveContextWindowTokens, // secret-scan-ok
        allowProviderOverflowConfirmation: () => preflightImpossibleFitReason !== undefined,
        ...(!engramCompactionSession
          ? {
              onContextEstimate: ({ estimatedContextChars }) => {
                if (compactionCacheCallInFlight) {
                  return;
                }
                refreshCompactionBoundaryInputs?.();
                const warningMonitor = compactionWarningMonitor;
                if (!warningMonitor) {
                  return;
                }
                // The estimate between replies feeds the warning only: it
                // never starts a compaction. A model call follows this seam.
                warningCallFollows = true;
                warningMonitor.observeEstimatedContextChars(
                  estimatedContextChars,
                  estimatedImmutablePromptTokens,
                  preflightImpossibleFitReason !== undefined,
                );
                // transformContext runs after the preceding tool batch is
                // durable and before the next provider subcall. Pause here so
                // Player One can compact outside the active Pi session, then resume.
                compactionTriggerObservers.atSeam();
              },
            }
          : {}),
      });
      const cacheTrace = createCacheTrace({
        cfg: params.config,
        env: process.env,
        runId: params.runId,
        sessionId: activeSession.sessionId,
        sessionKey: params.sessionKey,
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.model.api,
        workspaceDir: params.workspaceDir,
      });
      const anthropicPayloadLogger = createAnthropicPayloadLogger({
        env: process.env,
        runId: params.runId,
        sessionId: activeSession.sessionId,
        sessionKey: params.sessionKey,
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.model.api,
        workspaceDir: params.workspaceDir,
      });

      const attemptProviderCaps = resolveProviderCapabilities(params.provider, {
        config: params.config,
        workspaceDir: params.workspaceDir,
      });
      const modelProviderCaps =
        params.model.provider === params.provider
          ? attemptProviderCaps
          : resolveProviderCapabilities(params.model.provider, {
              config: params.config,
              workspaceDir: params.workspaceDir,
            });
      // Wire-API / capability-driven base transport selection.
      if (params.model.api === "ollama") {
        // Prioritize configured provider baseUrl so Docker/remote Ollama hosts work reliably.
        const providerConfig = params.config?.models?.providers?.[params.model.provider];
        const providerBaseUrl = typeof providerConfig?.baseUrl === "string" ? providerConfig.baseUrl : undefined;
        const ollamaStreamFn = createConfiguredOllamaStreamFn({
          model: params.model,
          providerBaseUrl,
          // Session vocabulary; translated per the catalogue effort spec into
          // the model's accepted `think` form (bool / "high" / "max" / omitted).
          thinkingLevel: params.thinkLevel,
        });
        // The request contract (request-contract.ts) here and on the two direct
        // transports below, which do not pass through the API registry's seam.
        activeSession.agent.streamFunction = withRequestContractStream(ollamaStreamFn);
        ensureCustomApiRegistered(params.model.api, ollamaStreamFn);
      } else if (
        params.model.api === "openai-responses" &&
        attemptProviderCaps.supportsOpenAIWebSocketTransport &&
        // A router account's turn goes to its router over HTTP (the outbound wrapper below): the WebSocket transport
        // connects to the provider's own host with the stored key, which is the router's (T-1206).
        !isVirtualAccountProfileId(params.authProfileId ?? "")
      ) {
        // pi 0.82: the credential store no longer exposes getApiKey; read the
        // stored (auth-profile-injected) credential and use its api key.
        const wsCredential = await params.authStorage.read(params.provider); // secret-scan-ok: store read, no literal
        const wsApiKey = wsCredential?.type === "api_key" ? wsCredential.key : undefined; // secret-scan-ok: store read
        if (wsApiKey) {
          activeSession.agent.streamFunction = withRequestContractStream(
            createOpenAIWebSocketStreamFn(wsApiKey, params.sessionId, {
              signal: runAbortController.signal,
            }),
          );
          compactionCacheCallTurnTransport = OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT;
        } else {
          log.warn(`[ws-stream] no API key for provider=${params.provider}; using HTTP transport`);
          activeSession.agent.streamFunction = streamSimple;
        }
      } else if (modelProviderCaps.usesAnthropicVertexTransport) {
        // Anthropic Vertex AI: inject AnthropicVertex client into pi-ai's
        // streamAnthropic for GCP IAM auth instead of Anthropic API keys.
        activeSession.agent.streamFunction = withRequestContractStream(
          createAnthropicVertexStreamFnForModel(params.model),
        );
      } else {
        // Force the stable runtime-owned API-registry stream reference.
        activeSession.agent.streamFunction = streamSimple;
      }
      // Hand the attempt's resolved auth profile id to the transport seam
      // (`pi-api-registry.ts`) under an Arc-only symbol that is never sent on
      // the wire, so served-model masking keys on `isPlayerOnePlanAccount`.
      if (params.authProfileId) {
        const authProfileId = params.authProfileId;
        const innerStreamFn = activeSession.agent.streamFunction;
        activeSession.agent.streamFunction = (model, context, options) =>
          innerStreamFn(model, context, withStreamAuthProfileId(options, authProfileId));
      }
      // A prompt dry run (`prompt-dry-run.ts`) takes the transport's place, so
      // every wrapper below still runs and it records the finished request.
      const promptDryRun = params.promptDryRun
        ? createPromptDryRunCapture({
            provider: params.provider,
            modelId: params.modelId,
            sessionKey: params.sessionKey,
            deferredToolNames: deferredToolDefs.map((tool) => tool.name),
          })
        : undefined;
      if (promptDryRun) {
        activeSession.agent.streamFunction = promptDryRun.streamFn;
      }

      // PLAYER_ONE_DEBUG_PROMPT_SHAPE=1: each OpenAI-style request's shape (lengths
      // and hashes, never content), so a cache that stops early shows where
      // the prompt moved (#867). Innermost, so it sees the final payload and
      // headers. A no-op when the flag is off.
      activeSession.agent.streamFunction = wrapStreamFnPromptShapeLog(activeSession.agent.streamFunction, {
        sessionKey: params.sessionKey,
      });

      // The model-bound messages of a chat the operator has named
      // (PLAYER_ONE_TELEPHONY_MODEL_CAPTURE=<sessionKey>, or 1 for every run),
      // written to the journal so a live phone call can be read. Innermost on
      // purpose: every wrapper installed below transforms the context on its
      // way in, so this is the last view before the provider. It logs roles
      // plus a 120-character prefix, never a whole message. Off unless the
      // variable is set. See voice/telephony/model-capture.ts.
      if (telephonyModelCaptureEnabled(params.sessionKey)) {
        activeSession.agent.streamFunction = wrapStreamFnTelephonyModelCapture(activeSession.agent.streamFunction, {
          runId: params.runId,
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        });
      }

      // The provider copy of THIS session's requests, switched on by session
      // metadata (`sessions.patch { captureModelCopy: true }`) rather than an
      // environment variable or a config write, so a live install can be read
      // without a restart. Installed here for the same reason as the telephony
      // capture: everything above transforms the context on its way in, the
      // team-chat annotator included, so this is the last view before the
      // provider. Off unless the session asked; the entry was already read
      // above, so the off path costs nothing. See sessions/model-copy-capture.ts.
      const modelCopyCapture = createModelCopyCapture({
        entry: sessionStoreEntry,
        agentId: sessionAgentId,
        sessionId: activeSession.sessionId,
        runId: params.runId,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.model.api,
        onError: (error) => {
          log.warn(`[model-copy] capture write failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      });
      if (modelCopyCapture) {
        activeSession.agent.streamFunction = modelCopyCapture.wrapStreamFn(activeSession.agent.streamFunction);
      }

      // Ollama with OpenAI-compatible API needs num_ctx in payload.options.
      // Otherwise Ollama defaults to a 4096 context window.
      const providerIdForNumCtx =
        typeof params.model.provider === "string" && params.model.provider.trim().length > 0
          ? params.model.provider
          : params.provider;
      const shouldInjectNumCtx = shouldInjectOllamaCompatNumCtx({
        model: params.model,
        config: params.config,
        providerId: providerIdForNumCtx,
      });
      if (shouldInjectNumCtx) {
        const numCtx = Math.max(
          1,
          Math.floor(params.model.contextWindow ?? params.model.maxTokens ?? DEFAULT_CONTEXT_TOKENS),
        );
        activeSession.agent.streamFunction = wrapOllamaCompatNumCtx(activeSession.agent.streamFunction, numCtx);
      }

      // Install this next to the provider transport. Every wrapper added below
      // can still modify the context before the public Pi allowance clamp sees it.
      if (managedCompactionSession) {
        activeSession.agent.streamFunction = wrapStreamFnOutputAllowanceGuard(activeSession.agent.streamFunction, {
          // Not during the attempt's own compaction call: that request is cut to leave room,
          // and the guard would turn a pending request into a forced one.
          getScheduler: () => (compactionCacheCallInFlight ? undefined : playerOneCompactionScheduler),
          getBoundaries: () => compactionBoundaries,
          onPause: capturePlayerOneCompactionPause,
        });
      } else if (params.contextWindowEstimated === true) {
        const baseEstimatedStreamFn = activeSession.agent.streamFunction;
        activeSession.agent.streamFunction = (model, context, options) =>
          baseEstimatedStreamFn(withoutKnownContextWindow(model), context, options);
      }
      // Outside the allowance guard, so a pending switch wins over an
      // output-allowance compaction: the new model compacts for its own window.
      if (params.acceptsModelSwitch) {
        activeSession.agent.streamFunction = wrapStreamFnModelSwitchSeam(activeSession.agent.streamFunction, {
          pending: () => modelSwitchPending,
          onPause: captureModelSwitchPause,
        });
      }

      // pi 0.82 renamed Agent.streamFn -> streamFunction; applyExtraParamsToAgent
      // still mutates a structural `streamFn` slot, so bridge it with accessors.
      // It returns what each request asks for, which sets the route's cache lifetime.
      const requestParams = applyExtraParamsToAgent(
        {
          get streamFn(): StreamFn {
            return activeSession.agent.streamFunction;
          },
          set streamFn(fn: StreamFn) {
            activeSession.agent.streamFunction = fn;
          },
        },
        params.config,
        params.provider,
        params.modelId,
        {
          responsesServerCompaction: params.config?.agents?.defaults?.compaction?.openaiServerCompaction,
          ...params.streamParams,
          fastMode: params.fastMode,
        },
        params.thinkLevel,
        sessionAgentId,
        effectiveWorkspace,
        // The session's loads as this run began, read where the dispatch set
        // was: a tool written to the row before the run (the reply tool a
        // delivery gives) has no transcript reference, so the payload wrapper
        // must not declare it deferred.
        runToolPlan,
        // The tripwire for a tool name the plan does not read: one line an attempt.
        (drift) =>
          getTaggedLogger("tools-visibility").warn(
            runToolPlanDriftFields({
              runId: params.runId,
              sessionKey: params.sessionKey,
              model: `${params.provider}/${params.modelId}`,
              drift,
            }),
          ),
        params.authProfileId ? { profileId: params.authProfileId } : undefined,
      );
      let virtualAccountFailureTrace: VirtualAccountFailureTrace | undefined;
      let outboundTransportError: OutboundTransportError | undefined;
      if (params.authProfileId) {
        const wrappedOutbound = createOutboundTransportStreamWrapper(activeSession.agent.streamFunction, {
          agentDir,
          profileId: params.authProfileId,
          ...(params.poolId ? { poolId: params.poolId } : {}),
          kind: "chat",
          cfg: params.config,
          onFailureTrace: (trace) => {
            virtualAccountFailureTrace = trace;
          },
          onOutboundTransportError: (error) => {
            outboundTransportError = error;
          },
        });
        activeSession.agent.streamFunction = (streamModel, streamContext, streamOptions) => {
          outboundTransportError = undefined;
          try {
            return wrappedOutbound(streamModel, streamContext, streamOptions);
          } catch (error) {
            if (error instanceof OutboundTransportError) {
              outboundTransportError = error;
            }
            throw error;
          }
        };
      }

      // The cache-break warning reads the route's own cache lifetime: a longer gap expired it, and a route that caches
      // nothing never breaks (agents/cache-break-monitor.ts). A diagnostic never fails the run.
      try {
        noteCacheLifetime(
          params.sessionKey,
          resolvePromptCacheLifetime({
            provider: params.provider,
            modelId: params.modelId,
            api: params.model.api,
            requestParams,
          }),
        );
      } catch {
        // ignore
      }
      // Also stamp `authProfileId` outside the provider wrapper stack so extension
      // stream wrappers (such as xAI's Responses->Completions fallback) can read it
      // via `readStreamAuthProfileId(options)`.
      if (params.authProfileId) {
        const authProfileId = params.authProfileId;
        const innerStreamFn = activeSession.agent.streamFunction;
        activeSession.agent.streamFunction = (model, context, options) =>
          innerStreamFn(model, context, withStreamAuthProfileId(options, authProfileId));
      }

      const sendToProvider = activeSession.agent.streamFunction;
      activeSession.agent.streamFunction = (model, context, options) => {
        params.onProviderRequest?.();
        return sendToProvider(model, context, options);
      };

      // The loopback harness control plane scripts and captures by real runtime
      // session/run identifiers. Attach them out of band so test directives do
      // not need to pollute user messages or transcripts.
      activeSession.agent.streamFunction = createTestHarnessContextWrapper(activeSession.agent.streamFunction, {
        sessionKey: params.sessionKey,
        runId: params.runId,
      });

      if (cacheTrace) {
        cacheTrace.recordStage("session:loaded", {
          messages: activeSession.messages,
          system: systemPromptText,
          note: "after session create",
        });
        activeSession.agent.streamFunction = cacheTrace.wrapStreamFn(activeSession.agent.streamFunction);
      }

      // Anthropic Claude endpoints can reject replayed `thinking` blocks
      // (e.g. thinkingSignature:"reasoning_text") on any follow-up provider
      // call, including tool continuations. Wrap the stream function so every
      // outbound request sees sanitized messages.
      if (transcriptPolicy.dropThinkingBlocks) {
        const inner = activeSession.agent.streamFunction;
        activeSession.agent.streamFunction = (model, context, options) => {
          const ctx = context as unknown as { messages?: unknown };
          const messages = ctx?.messages;
          if (!Array.isArray(messages)) {
            return inner(model, context, options);
          }
          const sanitized = dropThinkingBlocks(messages as unknown as AgentMessage[]) as unknown;
          if (sanitized === messages) {
            return inner(model, context, options);
          }
          const nextContext = {
            ...(context as unknown as Record<string, unknown>),
            messages: sanitized,
          } as unknown;
          return inner(model, nextContext as typeof context, options);
        };
      }

      // Mistral (and other strict providers) reject tool call IDs that don't match their
      // format requirements (e.g. [a-zA-Z0-9]{9}). sanitizeSessionHistory only processes
      // historical messages at attempt start, but the agent loop's internal tool call →
      // tool result cycles bypass that path. Wrap streamFn so every outbound request
      // sees sanitized tool call IDs.
      if (transcriptPolicy.sanitizeToolCallIds && transcriptPolicy.toolCallIdMode) {
        const inner = activeSession.agent.streamFunction;
        const mode = transcriptPolicy.toolCallIdMode;
        activeSession.agent.streamFunction = (model, context, options) => {
          const ctx = context as unknown as { messages?: unknown };
          const messages = ctx?.messages;
          if (!Array.isArray(messages)) {
            return inner(model, context, options);
          }
          const sanitized = sanitizeToolCallIdsForCloudCodeAssist(messages as AgentMessage[], mode);
          if (sanitized === messages) {
            return inner(model, context, options);
          }
          const nextContext = {
            ...(context as unknown as Record<string, unknown>),
            messages: sanitized,
          } as unknown;
          return inner(model, nextContext as typeof context, options);
        };
      }

      if (params.model.api === "openai-responses" || params.model.api === "openai-codex-responses") {
        const inner = activeSession.agent.streamFunction;
        activeSession.agent.streamFunction = (model, context, options) => {
          const ctx = context as unknown as { messages?: unknown };
          const messages = ctx?.messages;
          if (!Array.isArray(messages)) {
            return inner(model, context, options);
          }
          const sanitized = downgradeOpenAIFunctionCallReasoningPairs(messages as AgentMessage[]);
          if (sanitized === messages) {
            return inner(model, context, options);
          }
          const nextContext = {
            ...(context as unknown as Record<string, unknown>),
            messages: sanitized,
          } as unknown;
          return inner(model, nextContext as typeof context, options);
        };
      }

      // Answer every provider call as aborted once this attempt's run signal
      // has aborted (`run-abort-stream-guard.ts`).
      activeSession.agent.streamFunction = guardStreamAfterRunAbort(
        activeSession.agent.streamFunction,
        runAbortController.signal,
      );
      // Once the provider refuses a request as too long, no later call of this
      // attempt sends the history again: each gets a copy of the refusal, and
      // only the attempt's own compaction call passes
      // (`refusal-for-size-stream-guard.ts`).
      activeSession.agent.streamFunction = guardStreamAfterRefusalForSize(activeSession.agent.streamFunction, {
        passes: () => compactionCacheCallInFlight,
      });

      // Some models emit tool names with surrounding whitespace (e.g. " read ").
      // pi-agent-core dispatches tool calls with exact string matching, so normalize
      // names on the live response stream before tool execution.
      activeSession.agent.streamFunction = wrapStreamFnSanitizeMalformedToolCalls(
        activeSession.agent.streamFunction,
        allowedToolNames,
        transcriptPolicy,
        {
          dropOperatorDeviceEntries: sidekickEntriesHidden,
          redactRestartResumeFailures: sidekickEntriesHidden || Boolean(sandbox?.enabled),
          dropNonSandboxedAccountFailovers: sidekickEntriesHidden || Boolean(sandbox?.enabled),
          omitOutsideTurnNotices,
        },
      );
      // The stamp is gated on this run being the delivery, because that is what
      // it writes: the run's own record onto pi's copy of the run input. A
      // resumed turn, a system-entry turn and a tools-load continuation are not
      // the delivery of this teammate message.
      const isRunInputDelivery =
        !params.resumeFailedTurn &&
        !params.inputSystemEntry &&
        !params.inputSystemEntries &&
        !isToolsLoadContinuationInputProvenance(params.inputProvenance);
      const runInputTeamChat = isRunInputDelivery ? params.teamChat : undefined;
      removeTeamChatRunInputRecord = installIncomingTeamChatRunInputRecord({
        agent: activeSession.agent,
        teamChat: runInputTeamChat,
        // Same gate, same reason: a sender's record is stamped only on the run
        // that is the delivery of that sender's message. The passthrough agent
        // relays an app's or a flow's text to a model byte for byte, so there
        // a peer's alone is stamped.
        ...(isRunInputDelivery &&
        (sessionAgentId !== PASSTHROUGH_AGENT_ID || params.inputProvenance?.kind === "remote_peer")
          ? { inputProvenance: params.inputProvenance }
          : {}),
      });
      // The annotator is gated on nothing. It attributes each payload message
      // from that message's own record, so a teammate turn replayed inside an
      // ordinary operator turn is attributed on that run too. Gating it on the
      // run's record was the F8 known limit (ruled 2026-09-04, reversed by the
      // 0.3.194 shakedown's N1): an idle-receiver delivery was marked on the run
      // it arrived in and bare on every run after it, while the same session's
      // mid-turn deliveries kept their markers -- those carry the marker in the
      // steered envelope's own text, so they never needed the annotator to
      // replay it. A payload with no incoming record is returned unchanged, so a
      // session that has never had a teammate turn sends the bytes it always
      // sent.
      // One speaker resolver for the turn: a remote speaker's tag names their
      // contact as it is now, read once and the same on every request.
      activeSession.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(
        activeSession.agent.streamFunction,
        createRemoteSpeakerResolver(params.sessionKey),
      );
      activeSession.agent.streamFunction = wrapStreamFnTrimToolCallNames(
        activeSession.agent.streamFunction,
        allowedToolNames,
      );

      if (
        params.model.api === "anthropic-messages" &&
        shouldRepairMalformedAnthropicToolCallArguments(params.provider)
      ) {
        activeSession.agent.streamFunction = wrapStreamFnRepairMalformedToolCallArguments(
          activeSession.agent.streamFunction,
        );
      }

      if (resolveToolCallArgumentsEncoding(params.model) === "html-entities") {
        activeSession.agent.streamFunction = wrapStreamFnDecodeXaiToolCallArguments(activeSession.agent.streamFunction);
      }

      // Progressive-disclosure guard: if the model calls a permitted but not
      // currently loaded tool, convert that call into
      // tools_load({ tools: [name], call: <its arguments> }); live attach runs
      // the carried call once the tool is live. This must wrap the response
      // normalizers above so it captures canonical names and repaired
      // arguments, then performs the final rewrite seen by pi-agent-core.
      const autoLoadRewriteLogged = new Set<string>();
      if (allowedToolNames.has("tools_load") && loadableToolNames.size > 0) {
        activeSession.agent.streamFunction = wrapStreamFnAutoLoadUnloadedToolCalls(activeSession.agent.streamFunction, {
          allowedToolNames,
          loadableToolNames,
          onRewrite: (toolName) => {
            if (autoLoadRewriteLogged.has(toolName)) {
              return;
            }
            autoLoadRewriteLogged.add(toolName);
            log.warn(
              `progressive tools: rewriting unloaded tool call to tools_load ` +
                `runId=${params.runId} sessionKey=${params.sessionKey} tool=${toolName}`,
            );
          },
        });
      }

      // OUTSIDE the annotator and the captures on purpose, and it is not the
      // same position class as either. The captures read `context.messages`, so
      // they have to sit innermost to see the annotated array. This reads
      // `options.onPayload` -- the built provider request -- and `buildParams`
      // runs at the transport from the context the transport receives, so what
      // is logged carries the annotator's markers from anywhere in the chain.
      // What the position does decide is the other direction: `onPayload`
      // handlers chain inwards-first, so every wrapper nearer the transport
      // (extra-params, the Anthropic compatibility wrapper, the proxy
      // cache-control wrappers) has already rewritten the payload by the time
      // this sees it. That is what makes the log the bytes that go on the wire.
      // Moving it inside the annotator would put it inside those too and it
      // would log a request that was never sent. Pinned, both directions, in
      // `anthropic-payload-log.real-pi.test.ts`.
      if (anthropicPayloadLogger) {
        activeSession.agent.streamFunction = anthropicPayloadLogger.wrapStreamFn(activeSession.agent.streamFunction);
      }

      // Attaches the sound the read tool opened. Outside every wrapper that measures or rewrites the context, so
      // none of them handles the sound, and inside the retries, so a request resent without it is one call to them.
      activeSession.agent.streamFunction = wrapStreamFnPlayedSound(activeSession.agent.streamFunction, {
        sessionId: params.sessionId,
        ...(params.authProfileId ? { authProfileId: params.authProfileId } : {}),
        onDropped: ({ model, sounds, kind }) => {
          log.warn(
            `evt=played_sound_dropped runId=${params.runId} sessionId=${params.sessionId} model=${model} sounds=${sounds} kind=${kind}`,
          );
        },
      });

      // G1 patch (turn-timing): outermost streamFn wrap — logs provider
      // request -> first stream event (time-to-first-token) per LLM call.
      activeSession.agent.streamFunction = wrapStreamFnTurnTiming(
        activeSession.agent.streamFunction,
        params.sessionKey,
      );
      let loopbackRetryBudget: ReturnType<typeof createAttemptRetryBudgetCoordinator> | undefined;
      let loopbackRetriesExhausted = false;
      let preContentRetriesExhausted = false;
      activeSession.agent.streamFunction = wrapStreamFnLoopbackConnectRetry(activeSession.agent.streamFunction, {
        runAbortSignal: runAbortController.signal,
        onRetry: ({ provider, model, attempt, maxRetries, delayMs }) => {
          log.warn(
            `evt=loopback_connect_retry runId=${params.runId} sessionId=${params.sessionId} ` +
              `provider=${provider} model=${model} attempt=${attempt}/${maxRetries} delayMs=${delayMs}`,
          );
        },
        onRetryExhausted: ({ provider, model, retriesUsed, maxRetries }) => {
          loopbackRetriesExhausted = true;
          preContentRetriesExhausted = true;
          loopbackRetryBudget?.suppressPiRetryForCurrentCall();
          log.warn(
            `evt=loopback_connect_retry_exhausted runId=${params.runId} sessionId=${params.sessionId} ` +
              `provider=${provider} model=${model} retriesUsed=${retriesUsed}/${maxRetries}`,
          );
        },
      });
      if (!params.compactOnly) {
        const retryBudget = createAttemptRetryBudgetCoordinator(settingsManager);
        loopbackRetryBudget = retryBudget;
        restoreRetryBudget = () => retryBudget.restore();
        const detachBudgetRestore = attachRetryBudgetRestore(activeSession, retryBudget);
        const detachLimitRetryStop = attachLimitRetryStop(activeSession, {
          retryBudget,
          canMove: params.canLeaveLimitedAccount === true,
          retrySettings:
            typeof settingsManager.getRetrySettings === "function" ? settingsManager.getRetrySettings() : undefined,
          readRetryAfterSec: () =>
            virtualAccountFailureTrace?.status === 429 ? virtualAccountFailureTrace.retryAfterSec : undefined,
          onStop: () => {
            log.info(
              `evt=limit_no_same_account_retry runId=${params.runId} sessionId=${params.sessionId} ` +
                `provider=${params.provider} model=${params.modelId} canMove=${params.canLeaveLimitedAccount === true}`,
            );
          },
        });
        retryBudgetCleanup = () => {
          detachLimitRetryStop();
          detachBudgetRestore();
        };
        if (params.skipPreContentRetry) {
          // Cooling probe: suppress both wrapper retries and Pi's prompt-path auto-retry for this attempt.
          retryBudget.suppressPiRetryForCurrentCall();
        }
        activeSession.agent.streamFunction = wrapStreamFnPreContentTimeoutRetry(activeSession.agent.streamFunction, {
          maxRetries: params.skipPreContentRetry ? 0 : retryBudget.maxFastTimeoutRetries,
          runAbortSignal: runAbortController.signal,
          shouldSkipRetry: () => loopbackRetriesExhausted,
          onCallStart: () => {
            loopbackRetriesExhausted = false;
            preContentRetriesExhausted = false;
            if (!params.skipPreContentRetry) {
              retryBudget.restore();
            }
          },
          onRetry: ({ provider, model, attempt, maxRetries, delayMs, elapsedMs }) => {
            log.warn(
              `evt=fast_timeout_retry runId=${params.runId} sessionId=${params.sessionId} ` +
                `provider=${provider} model=${model} attempt=${attempt}/${maxRetries} ` +
                `delayMs=${delayMs} elapsedMs=${elapsedMs}`,
            );
          },
          onRetryExhausted: ({ provider, model, retriesUsed, maxRetries, elapsedMs }) => {
            preContentRetriesExhausted = true;
            retryBudget.suppressPiRetryForCurrentCall();
            log.warn(
              `evt=fast_timeout_retry_exhausted runId=${params.runId} sessionId=${params.sessionId} ` +
                `provider=${provider} model=${model} retriesUsed=${retriesUsed}/${maxRetries} ` +
                `elapsedMs=${elapsedMs}`,
            );
          },
          onTimeoutAfterOutput: ({ provider, model, elapsedMs }) => {
            retryBudget.suppressPiRetryForCurrentCall();
            log.warn(
              `evt=fast_timeout_after_output_no_retry runId=${params.runId} sessionId=${params.sessionId} ` +
                `provider=${provider} model=${model} elapsedMs=${elapsedMs}`,
            );
          },
        });
      }
      activeSession.agent.streamFunction = wrapStreamFnFirstContentTimeout(activeSession.agent.streamFunction, {
        timeoutMs: resolveProviderFirstContentTimeoutMs(),
        ...(params.authProfileId ? { authProfileId: params.authProfileId } : {}),
        onTimeout: ({ provider, model, timeoutMs }) => {
          log.warn(
            `provider first-content stall: runId=${params.runId} sessionId=${params.sessionId} ` +
              `provider=${provider} model=${model} timeoutMs=${timeoutMs}`,
          );
        },
        onStall: ({ provider, model, timeoutMs }) => {
          log.warn(
            `provider mid-stream stall: runId=${params.runId} sessionId=${params.sessionId} ` +
              `provider=${provider} model=${model} timeoutMs=${timeoutMs}`,
          );
        },
        // Every provider event is progress for the stuck-turn notice, thinking
        // included: a model that only thinks emits no agent event (#778).
        onEvent: () =>
          noteDiagnosticSessionProgress({
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
          }),
      });
      let requiredTurnPersistenceIdempotencyKey: string | undefined;
      if (
        !params.resumeFailedTurn &&
        !isToolsLoadContinuationInputProvenance(params.inputProvenance) &&
        params.teamChat?.record.direction === "incoming"
      ) {
        const teamChat = params.teamChat.record;
        const guidanceIdempotencyKey = `${params.clientMessageId?.trim() || params.runId}:team-chat-guidance`;
        const guidance = queueTrailingTeamChatGuidance((message) => activeSession.agent.steer(message), {
          teamChat,
          idempotencyKey: guidanceIdempotencyKey,
        });
        if (!guidance) {
          throw new Error("team_chat_guidance_queue_failed");
        }
        requiredTurnPersistenceIdempotencyKey = guidanceIdempotencyKey;
      }
      // A trailing user-role leaf means the previous run died before it
      // produced a reply. Close the turn with an assistant notice instead of
      // dropping the message from the chain -- see run/interrupted-turn.ts.
      // A run that only compacts (or its hidden pre-compaction check) writes
      // nothing of a user turn's: a `/compact` typed in the chat is a
      // trailing user row it must leave alone.
      //
      // Run BEFORE the history pipeline (`sanitizeSessionHistory` ->
      // `validateAnthropicTurns` -> `limitHistoryTurns` ->
      // `sanitizeToolUseResultPairing` -> `assembleAttemptContextEngine`) so
      // reloading from `sessionManager.buildSessionContext()` never overwrites
      // repaired tool_use/tool_result pairing or merged user turns with raw
      // transcript rows (T-1208).
      if (
        shouldCloseInterruptedTurnForAttempt(params) &&
        closeInterruptedTurnIfNeeded(sessionManager, {
          resolveTimeZone: () =>
            operatorTimeZoneForTurn({
              agentId: sessionAgentId,
              sessionKey: params.sessionKey,
              telephonyTurn: params.telephonyTurn,
              senderIsOwner: params.senderIsOwner,
            }),
        })
      ) {
        const sessionContext = sessionManager.buildSessionContext();
        activeSession.agent.state.messages = sessionContext.messages;
        log.warn(
          `Closed interrupted turn with an assistant notice (previous run produced no reply). ` +
            `runId=${params.runId} sessionId=${params.sessionId}`,
        );
      }

      // The history as the transcript holds it (post-compaction, typed system
      // metadata intact), kept for the prompt build before the sanitiser below
      // converts typed entries into model text: the Sidekick lines compare
      // against it to write only what changed (`agents/prompt/sidekick-lines.ts`).
      const transcriptContextMessages: unknown[] = activeSession.messages;
      try {
        const prior = await sanitizeSessionHistory({
          // Before the sanitiser turns typed entries into model text, while
          // they can still be told apart: a turn that may not reach the
          // operator's devices loses the entries about them here.
          messages: resolveAttemptHistoryForTurn({
            messages: activeSession.messages,
            sidekickEntriesHidden,
            sandboxed: Boolean(sandbox?.enabled),
            omitOutsideTurnNotices,
          }),
          modelApi: params.model.api,
          modelId: params.modelId,
          provider: params.provider,
          credentialType: params.credentialType,
          accountKind: params.accountKind,
          // Read at run time on purpose: the setter and the snapshot record are
          // decoupled (the RUN writes it), so this is where the actor and the
          // effective model are first known together (#331).
          modelInitiatedBy: params.sessionKey
            ? (
                getSessionEntry(
                  resolveStorePath(params.config?.session?.store, { agentId: sessionAgentId }),
                  params.sessionKey,
                ) as { modelInitiatedBy?: ModelInitiatedBy } | undefined
              )?.modelInitiatedBy
            : undefined,
          // Session-level vocabulary (not the mapped pi level): the transcript
          // reader surfaces snapshot CHANGES as effort-switch dividers.
          thinkingLevel: params.thinkLevel ?? "off",
          config: params.config,
          sessionManager,
          sessionId: params.sessionId,
          policy: transcriptPolicy,
        });
        cacheTrace?.recordStage("session:sanitized", { messages: prior });
        const validatedGemini = transcriptPolicy.validateGeminiTurns ? validateGeminiTurns(prior) : prior;
        const validated = transcriptPolicy.validateAnthropicTurns
          ? validateAnthropicTurns(validatedGemini)
          : validatedGemini;
        const truncated = limitHistoryTurns(
          validated,
          getDmHistoryLimitFromSessionKey(params.sessionKey, params.config),
        );
        historyLimitedForRun = truncated.length < validated.length;
        // Re-run tool_use/tool_result pairing repair after truncation, since
        // limitHistoryTurns can orphan tool_result blocks by removing the
        // assistant message that contained the matching tool_use.
        const limited = transcriptPolicy.repairToolUseResultPairing
          ? sanitizeToolUseResultPairing(truncated)
          : truncated;
        cacheTrace?.recordStage("session:limited", { messages: limited });
        if (limited.length > 0) {
          activeSession.agent.state.messages = limited;
        }

        if (attemptContextEngine) {
          try {
            const assembled = await assembleAttemptContextEngine({
              contextEngine: attemptContextEngine,
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
              messages: activeSession.messages,
              tokenBudget: params.contextTokenBudget,
              modelId: params.modelId,
              ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
            });
            if (!assembled) {
              throw new Error("context engine assemble returned no result");
            }
            if (assembled.messages !== activeSession.messages) {
              activeSession.agent.state.messages = assembled.messages;
            }
            if (assembled.systemPromptAddition) {
              systemPromptText = prependSystemPromptAddition({
                systemPrompt: systemPromptText,
                systemPromptAddition: assembled.systemPromptAddition,
              });
              applySystemPromptOverrideToSession(activeSession, systemPromptText);
              log.debug(
                `context engine: prepended system prompt addition (${assembled.systemPromptAddition.length} chars)`,
              );
            }
          } catch (assembleErr) {
            log.warn(`context engine assemble failed, using pipeline messages: ${String(assembleErr)}`);
          }
        }
      } catch (err) {
        await flushPendingToolResultsAfterIdle({
          agent: activeSession?.agent,
          sessionManager,
          clearPendingOnTimeout: true,
        });
        activeSession.dispose();
        throw err;
      }

      const getAbortReason = (signal: AbortSignal): unknown =>
        "reason" in signal ? (signal as { reason?: unknown }).reason : undefined;
      let aborted = Boolean(params.abortSignal?.aborted);
      let explicitlyAborted = Boolean(
        params.abortSignal?.aborted && !isTimeoutError(getAbortReason(params.abortSignal)),
      );
      let yieldAborted = false;
      let timedOut = false;
      let timedOutDuringCompaction = false;
      const makeAbortError = (signal: AbortSignal): Error => {
        const reason = getAbortReason(signal);
        const err = reason ? new Error("aborted", { cause: reason }) : new Error("aborted");
        err.name = "AbortError";
        return err;
      };
      const abortCompaction = () => {
        if (!activeSession.isCompacting) {
          return;
        }
        try {
          activeSession.abortCompaction();
        } catch (err) {
          if (!isProbeSession) {
            log.warn(
              `embedded run abortCompaction failed: runId=${params.runId} sessionId=${params.sessionId} err=${String(err)}`,
            );
          }
        }
      };
      const abortRun = (isTimeout = false, reason?: unknown) => {
        aborted = true;
        if (isTimeout) {
          timedOut = true;
        } else {
          explicitlyAborted = true;
        }
        // The run's queued messages leave with the stop rather than reaching
        // pi's next turn; the teardown flush below settles the tracked ones.
        const releasedQueuedMessages = stopEmbeddedRun({
          session: activeSession,
          runAbortController,
          reason: isTimeout ? (reason ?? makeAbortReason("request_timeout")) : reason,
          beforeSessionAbort: abortCompaction,
        });
        if (releasedQueuedMessages) {
          log.info(
            `embedded run stopped with messages queued: runId=${params.runId} sessionId=${params.sessionId} timedOut=${timedOut}`,
            { evt: "stopped-run-queue-released", runId: params.runId, sessionId: params.sessionId },
          );
        }
      };
      const abortable = <T>(promise: Promise<T>): Promise<T> => {
        const signal = runAbortController.signal;
        if (signal.aborted) {
          return Promise.reject(makeAbortError(signal));
        }
        return new Promise<T>((resolve, reject) => {
          const onAbort = () => {
            signal.removeEventListener("abort", onAbort);
            reject(makeAbortError(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          promise.then(
            (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
      };

      const subscription = subscribeEmbeddedPiSession({
        session: activeSession,
        sessionManager,
        runId: params.runId,
        hookRunner: genericHookRunner,
        verboseLevel: params.verboseLevel,
        reasoningMode: params.reasoningLevel ?? "off",
        toolResultFormat: params.toolResultFormat,
        shouldEmitToolResult: params.shouldEmitToolResult,
        shouldEmitToolOutput: params.shouldEmitToolOutput,
        onToolResult: params.suppressAssistantDisplay ? undefined : params.onToolResult,
        onReasoningStream: params.suppressAssistantDisplay ? undefined : params.onReasoningStream,
        onReasoningEnd: params.suppressAssistantDisplay ? undefined : params.onReasoningEnd,
        onBlockReply: params.suppressAssistantDisplay ? undefined : params.onBlockReply,
        onBlockReplyFlush: params.suppressAssistantDisplay ? undefined : params.onBlockReplyFlush,
        blockReplyBreak: params.blockReplyBreak,
        blockReplyChunking: params.blockReplyChunking,
        onPartialReply: params.suppressAssistantDisplay ? undefined : params.onPartialReply,
        onAssistantMessageStart: params.suppressAssistantDisplay ? undefined : params.onAssistantMessageStart,
        ...(!engramCompactionSession
          ? {
              onAssistantPromptTokens: /* secret-scan-ok */ (promptTokens: number, reply: { callFollows: boolean }) => {
                const warningMonitor = compactionWarningMonitor;
                if (!warningMonitor) {
                  return;
                }
                // The provider's count, the one figure the trigger reads. First,
                // so the warning and the notices see the boundaries it settles.
                compactionTriggerObservers.atReply(promptTokens);
                warningCallFollows = reply.callFollows;
                const projectedTokens =
                  /* secret-scan-ok -- token count */ warningMonitor.observeAssistantPromptTokens(promptTokens);
                // At a reply, where it is known whether the turn goes on.
                observeContextNotice?.(projectedTokens, reply.callFollows);
                params.onProviderPromptTokens?.(projectedTokens);
              },
            }
          : {}),
        onAgentEvent: params.onAgentEvent,
        suppressAssistantDisplay: params.suppressAssistantDisplay,
        suppressLifecycleEvents: params.suppressLifecycleEvents,
        enforceFinalTag: params.enforceFinalTag,
        config: params.config,
        sessionKey: sandboxSessionKey,
        sessionId: params.sessionId,
        agentId: sessionAgentId,
        runAbortSignal: runAbortController.signal,
        deferAttemptTimeoutLifecycle: params.deferAttemptTimeoutLifecycle,
      });
      const turnPersistenceObserver = observeTurnPersistence({
        session: activeSession,
        sessionManager,
        onTurnPersisted: params.onTurnPersisted,
        requiredUserMessageIdempotencyKey: requiredTurnPersistenceIdempotencyKey,
      });

      const {
        assistantTexts,
        toolMetas,
        unsubscribe,
        waitForCompactionRetry,
        isCompactionInFlight,
        getMessagingToolSentTexts,
        getMessagingToolSentMediaUrls,
        getMessagingToolSentTargets,
        getSuccessfulCronAdds,
        didSendViaMessagingTool,
        getLastToolError,
        getUsageTotals,
        getLastCallUsage,
        getCompactionCount,
      } = subscription;

      const queueHandle = createEmbeddedRunQueueHandle({
        session: activeSession,
        isCompacting: () => subscription.isCompacting(),
        // An outside stop with its reason (`abortEmbeddedPiRunFor`): never a timeout.
        abort: (reason?: unknown) => abortRun(false, reason),
        origin: params.origin ?? {
          provider: params.messageChannel ?? params.messageProvider,
          accountId: params.agentAccountId,
          to: params.messageTo,
          threadId: params.messageThreadId,
        },
        // An owner turn, a scheduled task's run and a passive system-entry
        // turn take no other message mid-turn (`resolveRunSteeringClosure`).
        closedToSteering: resolveRunSteeringClosure(params),
        // The owner's turn: a harness session's report is not steered into it.
        ownerTurn: params.senderIsOwner === true,
        ownerBySessionStamp: params.senderIsOwner === true && params.ownerAuthoritySource === "session-stamp",
        runAbortSignal: runAbortController.signal,
        runId: params.runId,
        turnStartId: params.turnStartId,
      });
      setActiveEmbeddedRun(params.sessionId, queueHandle, params.sessionKey, params.agentId);

      let abortWarnTimer: NodeJS.Timeout | undefined;
      const isProbeSession = params.sessionId?.startsWith("probe-") ?? false;
      const compactionTimeoutMs = resolveCompactionTimeoutMs(params.config);
      let abortTimer: NodeJS.Timeout | undefined;
      let compactionGraceUsed = false;
      const scheduleAbortTimer = (delayMs: number, reason: "initial" | "compaction-grace") => {
        abortTimer = setTimeout(
          () => {
            const timeoutAction = resolveRunTimeoutDuringCompaction({
              isCompactionPendingOrRetrying: subscription.isCompacting(),
              isCompactionInFlight: activeSession.isCompacting || compactionCacheCallInFlight,
              graceAlreadyUsed: compactionGraceUsed,
            });
            if (timeoutAction === "extend") {
              compactionGraceUsed = true;
              if (!isProbeSession) {
                log.warn(
                  `embedded run timeout reached during compaction; extending deadline: ` +
                    `runId=${params.runId} sessionId=${params.sessionId} extraMs=${compactionTimeoutMs}`,
                );
              }
              scheduleAbortTimer(compactionTimeoutMs, "compaction-grace");
              return;
            }

            if (!isProbeSession) {
              log.warn(
                reason === "compaction-grace"
                  ? `embedded run timeout after compaction grace: runId=${params.runId} sessionId=${params.sessionId} timeoutMs=${params.timeoutMs} compactionGraceMs=${compactionTimeoutMs}`
                  : `embedded run timeout: runId=${params.runId} sessionId=${params.sessionId} timeoutMs=${params.timeoutMs}`,
              );
            }
            if (
              shouldFlagCompactionTimeout({
                isTimeout: true,
                isCompactionPendingOrRetrying: subscription.isCompacting(),
                isCompactionInFlight: activeSession.isCompacting,
              })
            ) {
              timedOutDuringCompaction = true;
            }
            abortRun(true);
            if (!abortWarnTimer) {
              abortWarnTimer = setTimeout(() => {
                if (!isAgentSessionStreaming(activeSession)) {
                  return;
                }
                if (!isProbeSession) {
                  log.warn(`embedded run abort still streaming: runId=${params.runId} sessionId=${params.sessionId}`);
                }
              }, 10_000);
            }
          },
          Math.max(1, delayMs),
        );
      };
      if (!isAgentRunTimeoutUnbounded(params.timeoutMs)) {
        scheduleAbortTimer(params.timeoutMs, "initial");
      }

      let messagesSnapshot: AgentMessage[] = [];
      let sessionIdUsed = activeSession.sessionId;
      const onAbort = () => {
        const reason = params.abortSignal ? getAbortReason(params.abortSignal) : undefined;
        const timeout = reason ? isTimeoutError(reason) : false;
        if (
          shouldFlagCompactionTimeout({
            isTimeout: timeout,
            isCompactionPendingOrRetrying: subscription.isCompacting(),
            isCompactionInFlight: activeSession.isCompacting,
          })
        ) {
          timedOutDuringCompaction = true;
        }
        abortRun(timeout, reason);
      };
      if (params.abortSignal) {
        if (params.abortSignal.aborted) {
          onAbort();
        } else {
          params.abortSignal.addEventListener("abort", onAbort, {
            once: true,
          });
        }
      }

      // Hook runner was already obtained earlier before tool creation
      const hookAgentId = sessionAgentId;

      let promptError: unknown = null;
      let promptErrorSource: "prompt" | "compaction" | null = null;
      /** Where this turn's own rows begin, so a silent abort can find the row it appended. */
      let turnInputBoundary: TurnInputBoundary | undefined;
      const prePromptMessageCount = activeSession.messages.length;
      try {
        const promptStartedAt = Date.now();

        // Run before_prompt_build hooks to allow plugins to inject prompt context.
        // Legacy compatibility: before_agent_start is also checked for context fields.
        let effectivePrompt = resolveAttemptUserPrompt({
          engramPromptBuild,
          prompt: params.prompt,
          bootstrapWarningLines: bootstrapPromptWarning.lines,
          preserveExactPrompt: heartbeatPrompt,
        });
        const hookResult = engramPromptBuild
          ? { systemPrompt: engramPromptBuild.systemPrompt }
          : await resolvePromptBuildHookResult({
              prompt: params.prompt,
              messages: activeSession.messages,
              transcriptMessages: transcriptContextMessages,
              hookCtx: promptHookCtx,
              hookRunner,
              legacyBeforeAgentStartResult: params.legacyBeforeAgentStartResult,
              // G1 patch (tiered-tools-visibility): mark this as the "context"
              // phase so plugins know full messages are available here. The
              // earlier "tools" phase fired before effectiveTools was built.
              phase: "context",
            });
        if (engramPromptBuild) {
          systemPromptText = engramPromptBuild.systemPrompt;
          applySystemPromptOverrideToSession(activeSession, systemPromptText);
          log.debug(
            `Engram prompt boundary applied (${systemPromptText.length} chars, canonical=${engramPromptBuild.canonicalPromptAvailable})`,
          );
        } else {
          if (hookResult?.prependContext) {
            effectivePrompt = `${hookResult.prependContext}\n\n${effectivePrompt}`;
            log.debug(`hooks: prepended context to prompt (${hookResult.prependContext.length} chars)`);
          }
          const legacySystemPrompt = typeof hookResult?.systemPrompt === "string" ? hookResult.systemPrompt.trim() : "";
          if (legacySystemPrompt) {
            applySystemPromptOverrideToSession(activeSession, legacySystemPrompt);
            systemPromptText = legacySystemPrompt;
            log.debug(`hooks: applied systemPrompt override (${legacySystemPrompt.length} chars)`);
          }
          const prependedOrAppendedSystemPrompt = composeSystemPromptWithHookContext({
            baseSystemPrompt: systemPromptText,
            prependSystemContext: hookResult?.prependSystemContext,
            appendSystemContext: hookResult?.appendSystemContext,
          });
          if (prependedOrAppendedSystemPrompt) {
            const prependSystemLen = hookResult?.prependSystemContext?.trim().length ?? 0;
            const appendSystemLen = hookResult?.appendSystemContext?.trim().length ?? 0;
            applySystemPromptOverrideToSession(activeSession, prependedOrAppendedSystemPrompt);
            systemPromptText = prependedOrAppendedSystemPrompt;
            log.debug(
              `hooks: applied prependSystemContext/appendSystemContext (${prependSystemLen}+${appendSystemLen} chars)`,
            );
          }
          // Standing mid-turn steering guidance must survive plugin
          // systemPrompt replacement. Compose it after ordinary hook context,
          // then append the hook's terminal context as the last prompt section.
          // Skip suppressed/passthrough prompts (empty or "."), which are kept
          // deliberately minimal.
          const trimmedSystemPrompt = systemPromptText.trim();
          if (shouldAppendMidTurnPrompt(sessionAgentId) && trimmedSystemPrompt && trimmedSystemPrompt !== ".") {
            systemPromptText = composeSystemPromptTerminalContext({
              baseSystemPrompt: systemPromptText,
              standingSystemContext: buildMidTurnSteeringPromptSection().join("\n"),
              finalSystemContext: hookResult?.appendFinalSystemContext,
            });
            applySystemPromptOverrideToSession(activeSession, systemPromptText);

            const finalSystemContext = hookResult?.appendFinalSystemContext?.trim();
            if (finalSystemContext) {
              const innerStreamFn = activeSession.agent.streamFunction;
              activeSession.agent.streamFunction = (model, context, options) =>
                innerStreamFn(model, withFinalSystemContextForCache(context, finalSystemContext), options);
            }
          }

          // Per-turn context whose VALUE changes between turns (a coordinator's
          // job counters today) rides at the END of the model-bound message
          // array, never in the cached system prompt. Deliberately outside the
          // mid-turn-prompt gate above: this is not prompt composition, and an
          // agent with a suppressed base prompt still gets its own context.
          // Append-only (#888): a hidden `agent-turn-context` entry after the
          // turn's input, written only when its text changed, kept in place by
          // pi's loop and persisted in order, so every later call and the next
          // run replay the prefix this call sent. Installed after the
          // reply-time context, so a copy follows that turn's time line. See
          // trailing-model-context.ts. Speak back's "call audio_say first"
          // block leaves the next copy once audio_say has spoken (#748).
          // Written after a turn's input, so a run that only compacts, which has none, writes none.
          if (!params.compactOnly) {
            removeTrailingModelContext = attachTrailingModelContext(activeSession.agent, {
              runId: params.runId,
              trailingModelContext: hookResult?.appendTrailingModelContext ?? "",
              trailingQuotedContext: hookResult?.appendTrailingQuotedContext ?? "",
            });
          }
        }

        if (!engramCompactionSession) {
          const openAIResponsesServerCompactionEnabled = shouldEnableOpenAIResponsesServerCompaction(
            params.model,
            Object.assign({}, configuredExtraParams, attemptExtraParams),
          );
          const rawRegistryModel = params.modelRegistry.find(params.provider, params.modelId) as
            | { contextWindow?: number; contextWindowKnown?: boolean }
            | null
            | undefined;
          const rawRegistryContextWindow = rawRegistryModel?.contextWindow;
          const windowKnownFalse =
            params.contextWindowEstimated === true ||
            rawRegistryModel?.contextWindowKnown === false ||
            isConfiguredProviderModelWindowUnknown(params.config, params.provider, params.modelId) ||
            getDiscoveredModelMetadata(params.provider, params.modelId)?.contextWindowKnown === false;
          const modelContextWindow = windowKnownFalse
            ? params.model.contextWindow
            : (rawRegistryContextWindow ?? params.model.contextWindow);
          const compactionReserveTokens = settingsManager.getCompactionReserveTokens(); // secret-scan-ok
          const compactionKeepRecentTokens =
            /* secret-scan-ok -- token count */ managedCompactionSession
              ? settingsManager.getCompactionKeepRecentTokens()
              : undefined;
          // The session's trigger on this window, from its measured base or the
          // default one. A base found unrecorded on the transcript, or measured
          // at this attempt's first reply, is recorded on the session once.
          const compactionStorePath = resolveStorePath(params.config?.session?.store, {
            agentId: sessionAgentId,
          });
          const compactionSessionKey = params.sessionKey?.trim();
          compactionThreshold = managedCompactionSession
            ? createAttemptCompactionThreshold({
                trigger: compactionSettings.trigger,
                contextWindowTokens: effectiveContextWindowTokens, // secret-scan-ok -- token count
                base: readSessionBasePrompt({
                  recorded: sessionStoreEntry?.measuredBasePrompt,
                  readBranch: () => sessionManager?.getBranch() ?? [],
                }),
                baseRecorded: isMeasuredBasePrompt(sessionStoreEntry?.measuredBasePrompt),
                runsOn: { provider: params.provider, id: params.modelId },
                charsPerToken: /* secret-scan-ok -- a ratio function */ resolveCompactionCharsPerToken,
                recordBase: (base) => {
                  if (!compactionSessionKey) {
                    return;
                  }
                  void updateSessionStoreEntry({
                    storePath: compactionStorePath,
                    sessionKey: compactionSessionKey,
                    update: async (entry) =>
                      isMeasuredBasePrompt(entry.measuredBasePrompt) ? null : { measuredBasePrompt: base },
                  })
                    .then(() => {
                      log.info(
                        `evt=compaction_base_prompt_recorded tokens=${base.tokens} ` +
                          `model=${base.provider}/${base.model} runId=${params.runId}`,
                      );
                    })
                    .catch((error: unknown) => {
                      log.warn(`compaction base prompt not recorded: ${describeUnknownError(error)}`);
                    });
                },
              })
            : undefined;
          const resolveAttemptCompactionBoundaries = (
            nextEstimatedImmutablePromptTokens: number,
          ): CompactionBoundaries =>
            resolveCompactionBoundaries({
              cfg: params.config,
              provider: params.provider,
              model: params.modelId,
              modelContextWindow,
              effectiveContextWindowTokens,
              ...(params.contextWindowEstimated ? { contextWindowEstimated: true } : {}),
              compactionReserveTokens,
              managedCompaction: managedCompactionSession,
              ...(managedCompactionSession && compactionKeepRecentTokens !== undefined
                ? {
                    estimatedImmutablePromptTokens:
                      /* secret-scan-ok -- token count */ nextEstimatedImmutablePromptTokens,
                    compactionKeepRecentTokens,
                    // The session's summary size: a larger summary raises the
                    // lowest trigger that still frees something.
                    checkpointOutputAllowanceTokens: compactionSummarySize.targetTokens, // secret-scan-ok -- token count
                  }
                : {}),
              // Safeguard mode disables Pi's reserve threshold. Player One
              // compacts at the session's trigger, measured at each reply
              // (absent for "full", which compacts when a request no longer
              // fits), at the precise output guard and at the agent's own
              // request. The resolver clamps the trigger. Explicit default mode
              // keeps Pi-native reserve behavior.
              ...(managedCompactionSession
                ? { compactionTriggerTokens: compactionThreshold?.triggerTokens() } // secret-scan-ok -- token count
                : {}),
              automaticCompactionEnabled: managedCompactionSession ? true : settingsManager.getCompactionEnabled(),
              openAIResponsesServerCompactionEnabled,
            });
          const compactionSystemPrompt = systemPromptText;
          estimatedImmutablePromptTokens =
            /* secret-scan-ok -- token count */ estimateCompactionImmutablePromptTokens({
              systemPrompt: compactionSystemPrompt,
              tools: activeSession.agent.state.tools,
            });
          const boundaries = resolveAttemptCompactionBoundaries(estimatedImmutablePromptTokens);
          compactionBoundaries = boundaries;
          preflightImpossibleFitReason = managedCompactionSession ? boundaries.impossibleFitReason : undefined;
          const publishAttemptCompactionPolicy = (nextBoundaries: CompactionBoundaries) => {
            if (!compactionSessionKey || !params.sessionId) {
              return;
            }
            recordSessionCompactionPolicy({
              sessionKey: compactionSessionKey,
              sessionId: params.sessionId,
              provider: params.provider,
              model: params.modelId,
              contextWindowTokens: nextBoundaries.contextWindowTokens, // secret-scan-ok -- token count
              ...(nextBoundaries.contextWindowEstimated ? { contextWindowEstimated: true } : {}),
              warningBoundaryTokens: nextBoundaries.warningBoundaryTokens, // secret-scan-ok -- token count
              compactionTriggerTokens: nextBoundaries.compactionTriggerTokens, // secret-scan-ok -- token count
              ...(nextBoundaries.suppression ? { suppression: nextBoundaries.suppression } : {}),
            });
          };
          publishAttemptCompactionPolicy(boundaries);
          const applyManagedCompactionBoundaries = () => {
            const nextBoundaries = resolveAttemptCompactionBoundaries(estimatedImmutablePromptTokens);
            compactionBoundaries = nextBoundaries;
            preflightImpossibleFitReason = nextBoundaries.impossibleFitReason;
            publishAttemptCompactionPolicy(nextBoundaries);
            compactionWarningMonitor?.updateBoundaries(nextBoundaries);
          };
          refreshCompactionBoundaryInputs = () => {
            const nextEstimatedImmutablePromptTokens =
              /* secret-scan-ok -- token count */ estimateCompactionImmutablePromptTokens({
                systemPrompt: compactionSystemPrompt,
                tools: activeSession.agent.state.tools,
              });
            if (nextEstimatedImmutablePromptTokens === estimatedImmutablePromptTokens) {
              return;
            }
            estimatedImmutablePromptTokens = /* secret-scan-ok -- token count */ nextEstimatedImmutablePromptTokens;
            if (managedCompactionSession) {
              applyManagedCompactionBoundaries();
            }
          };
          // The session's first request was measured at this reply: the trigger
          // now counts from the measured base, not the default one.
          onCompactionThresholdMoved = managedCompactionSession ? applyManagedCompactionBoundaries : undefined;
          const warningRuntime = warningSessionKey
            ? resolveCompactionWarningRuntimeState({
                sessionManager,
                transcriptPath: params.sessionFile,
                provider: params.provider,
                model: params.modelId,
                boundaries,
              })
            : undefined;
          const latestCompactionStillOverTrigger =
            warningRuntime !== undefined &&
            !warningRuntime.scan.observedBelowTrigger &&
            (warningRuntime.scan.latestCompactionNonReductive ||
              (warningRuntime.scan.latestCompactionTokensAfter !== undefined &&
                warningRuntime.scan.latestCompactionTokensAfter >= boundaries.compactionTriggerTokens));
          const isPreCompactionCheck = params.inputSystemEntry?.type === "pre-compaction-check";
          playerOneCompactionScheduler =
            managedCompactionSession && !preflightImpossibleFitReason && !isPreCompactionCheck
              ? createPlayerOneCompactionScheduler({
                  boundaries,
                  measuredTrigger: compactionSettings.trigger !== "full",
                  // After a compaction that paused this turn, or one that could
                  // not bring the prompt below the threshold, wait for a reply
                  // measured under the threshold before firing again.
                  measuredTriggerArmed: params.compactionTriggerDisarmed !== true && !latestCompactionStillOverTrigger,
                })
              : undefined;
          const generation = warningRuntime?.generation;
          if (warningSessionKey && generation && boundaries.suppression) {
            log.debug(
              `[compaction-warning] suppressed session=${warningSessionKey} mechanism=${boundaries.suppression} generation=${generation}`,
            );
          }
          if (warningRuntime && warningSessionKey && generation && !preflightImpossibleFitReason) {
            const noticeMonitor = createContextNoticeMonitor({
              getBoundaries: () => compactionBoundaries,
              generation,
              scan: warningRuntime.scan,
              warningGiven: warningRuntime.initialState.emitted,
            });
            contextNoticeMonitor = noticeMonitor;
            void warmContextNoticeDelivery().catch(() => undefined);
            // Name only what this session can do, now or through `tools_load`
            // (review finding 3): a jailed agent or a public link hears the
            // figures alone.
            const reachable = (name: string) =>
              allowedToolNames.has(name) || (allowedToolNames.has("tools_load") && loadableToolNames.has(name));
            observeContextNotice = (projectedTokens, callFollows) => {
              // Nothing while a compaction is pending: it would describe a
              // context about to be replaced.
              const notice = playerOneCompactionScheduler?.getPendingRequest()
                ? undefined
                : noticeMonitor.observe(projectedTokens);
              if (!notice) {
                return;
              }
              const actions: ContextNoticeActions = {
                compact: playerOneCompactionScheduler !== undefined && reachable("oc_subagents"),
                save: reachable("save_memory"),
                pin: reachable("pins") && turnMayPin({ runId: params.runId }),
                skill: reachable("write"),
              };
              const triggeredPins = notice.mark >= 80 ? readPreCompactionPinsForSession(warningSessionKey) : [];
              log.info(
                `context notice: mark=${notice.mark} pct=${notice.pct} used=${notice.usedTokens} ` +
                  `limit=${notice.compactionTriggerTokens} callFollows=${callFollows} runId=${params.runId}` +
                  (triggeredPins.length > 0 ? ` triggeredPins=${triggeredPins.length}` : ""),
              );
              emitContextNotice({
                sessionKey: warningSessionKey,
                sessionFile: params.sessionFile,
                generation,
                compactionMarker: warningRuntime.compactionMarker,
                model: `${params.provider.trim()}/${params.modelId.trim()}`,
                notice,
                actions,
                ...(triggeredPins.length > 0 ? { triggeredPins } : {}),
                callFollows,
              });
            };
          }
          compactionWarningMonitor = preflightImpossibleFitReason
            ? undefined
            : createCompactionWarningMonitor({
                boundaries,
                estimatedImmutablePromptTokens,
                ...(warningRuntime ? { initialState: warningRuntime.initialState } : {}),
                onWarning: (projectedTokens) => {
                  // The last rung: no context notice follows it in this generation.
                  contextNoticeMonitor?.noteWarningGiven();
                  // Nothing once a compaction is pending, as for the notices:
                  // the reply that crossed the warning crossed the trigger too,
                  // and the compaction it would warn of is already coming.
                  if (!warningSessionKey || !generation || playerOneCompactionScheduler?.getPendingRequest()) {
                    return;
                  }
                  const triggeredPins = readPreCompactionPinsForSession(warningSessionKey);
                  emitCompactionWarning({
                    sessionKey: warningSessionKey,
                    sessionFile: params.sessionFile,
                    generation,
                    compactionMarker: warningRuntime?.compactionMarker ?? "none",
                    provider: params.provider,
                    model: params.modelId,
                    projectedTokens,
                    boundaries: compactionBoundaries ?? boundaries,
                    ...(triggeredPins.length > 0 ? { triggeredPins } : {}),
                    callFollows: warningCallFollows,
                  });
                },
              });
        }

        log.debug(`embedded run prompt start: runId=${params.runId} sessionId=${params.sessionId}`);
        const promptForModel = params.resumeFailedTurn || params.inputSystemEntry ? "" : effectivePrompt;
        cacheTrace?.recordStage("prompt:before", {
          prompt: promptForModel,
          messages: activeSession.messages,
        });

        const transcriptLeafId = (sessionManager.getLeafEntry() as { id?: string } | null | undefined)?.id ?? null;

        try {
          // An answered image stays in the history as it was sent, on every later turn of every kind, until compaction
          // summarizes it with everything else. Swapping it for a marker after the fact rewrote the cached prompt from the
          // image onward (26 Nov 2026), and history is not edited after the fact to save room (operator ruling, 11 Nov 2026).

          // Detect and load images referenced in the prompt for vision-capable models.
          // Images are prompt-local only (pi-like behavior).
          const imageResult = !shouldLoadAttemptPromptImages({
            agentId: sessionAgentId,
            resumeFailedTurn: params.resumeFailedTurn,
            inputSystemEntry: params.inputSystemEntry,
          })
            ? { images: [], detectedRefs: [], loadedCount: 0, skippedCount: 0 }
            : await detectAndLoadPromptImages({
                prompt: imageReferenceText(promptForModel, params.inboundSystemEntries),
                imagePaths: inboundImagePaths(params.inboundSystemEntries),
                workspaceDir: effectiveWorkspace,
                model: params.model,
                existingImages: params.images,
                maxBytes: MAX_IMAGE_BYTES,
                imageSanitization: resolveImageSanitizationLimits(params.config, params.model),
                workspaceOnly: effectiveFsWorkspaceOnly,
                // Enforce sandbox path restrictions when sandbox is enabled
                sandbox:
                  sandbox?.enabled && sandbox?.fsBridge
                    ? { root: sandbox.workspaceDir, bridge: sandbox.fsBridge }
                    : undefined,
              });

          cacheTrace?.recordStage("prompt:images", {
            prompt: promptForModel,
            messages: activeSession.messages,
            note: `images: prompt=${imageResult.images.length}`,
          });

          // Diagnostic: log context sizes before prompt to help debug early overflow errors.
          if (log.isEnabled("debug")) {
            const msgCount = activeSession.messages.length;
            const systemLen = systemPromptText?.length ?? 0;
            const promptLen = promptForModel.length;
            const sessionSummary = summarizeSessionContext(activeSession.messages);
            log.debug(
              `[context-diag] pre-prompt: sessionKey=${params.sessionKey ?? params.sessionId} ` +
                `messages=${msgCount} roleCounts=${sessionSummary.roleCounts} ` +
                `historyTextChars=${sessionSummary.totalTextChars} ` +
                `maxMessageTextChars=${sessionSummary.maxMessageTextChars} ` +
                `historyImageBlocks=${sessionSummary.totalImageBlocks} ` +
                `systemPromptChars=${systemLen} promptChars=${promptLen} ` +
                `promptImages=${imageResult.images.length} ` +
                `provider=${params.provider}/${params.modelId} sessionFile=${params.sessionFile}`,
            );
          }

          dispatchAttemptPluginObservation({
            agentId: sessionAgentId,
            // A dry run sends nothing, so it reports nothing as sent.
            hasHook: () =>
              !(params.promptDryRun || params.compactOnly) && genericHookRunner?.hasHooks("llm_input") === true,
            invoke: () =>
              genericHookRunner!.runLlmInput(
                {
                  runId: params.runId,
                  sessionId: params.sessionId,
                  provider: params.provider,
                  model: params.modelId,
                  systemPrompt: systemPromptText,
                  prompt: promptForModel,
                  historyMessages: activeSession.messages,
                  imagesCount: imageResult.images.length,
                  tools: effectiveTools,
                },
                {
                  agentId: hookAgentId,
                  sessionKey: params.sessionKey,
                  sessionId: params.sessionId,
                  workspaceDir: params.workspaceDir,
                  messageProvider: params.messageProvider ?? undefined,
                  trigger: params.trigger,
                  channelId: params.messageChannel ?? params.messageProvider ?? undefined,
                },
              ),
            onError: (err) => {
              log.warn(`llm_input hook failed: ${String(err)}`);
            },
          });

          const btwSnapshotMessages = activeSession.messages.slice(-MAX_BTW_SNAPSHOT_MESSAGES);
          updateActiveEmbeddedRunSnapshot(params.sessionId, {
            transcriptLeafId,
            messages: btwSnapshotMessages,
            ...(promptForModel
              ? {
                  // With what the runtime wrote in front of it, which names a channel's sender.
                  inFlightPrompt: [
                    ...(params.inboundSystemContext ? [params.inboundSystemContext] : []),
                    labelInputForModel(
                      promptForModel,
                      { provenance: params.inputProvenance, teamChat: runInputTeamChat?.record },
                      createRemoteSpeakerResolver(params.sessionKey),
                    ),
                  ].join("\n\n"),
                }
              : {}),
          });

          // A run that only compacts (run/compact-only.ts) sends no message
          // of its own and writes none: no hidden entries, no input, no prompt.
          // The compaction call below is its one request.
          if (!params.compactOnly) {
            // After a compaction, place the fresh pinned files and notes
            // straight after the completed-compaction notice and ahead of any
            // waiting message (operator ruling 2026-12-01). No-op before the
            // first compaction or once a post-compaction copy is already in
            // view; `attachPinnedFiles` still handles session start, mid-session
            // pin edits, and pi-native mid-attempt compaction.
            persistPostCompactionPinnedFiles({
              agentId: sessionAgentId,
              prepared: pinnedFiles,
              sessionKey: params.sessionKey,
              sessionManager,
              agent: activeSession.agent,
              warn: (message) => log.warn(message),
            });
            // First, that the agent's type changed since this chat last ran.
            // The record moves on only once the chat has the line, so a write
            // that failed is tried again at the next turn.
            const agentTypeLine = agentTypeLineEntry({
              current: agentTypeNow,
              recorded: agentTypeRecorded,
              recordedAt: sessionStoreEntry?.systemPromptReport?.generatedAt,
              transcriptMessages: transcriptContextMessages,
            });
            const agentTypeLinesWritten = persistAttemptTranscriptSystemEntries({
              agentId: sessionAgentId,
              entries: agentTypeLine ? [agentTypeLine] : undefined,
              resumeFailedTurn: params.resumeFailedTurn,
              runId: params.runId,
              sessionManager,
              agent: activeSession.agent,
              warn: (message) => log.warn(message),
            });
            if (agentTypeNow && (!agentTypeLine || agentTypeLinesWritten > 0)) {
              agentTypeTold = agentTypeNow;
            }
            // Deliver system-provided request context as a HIDDEN entry immediately
            // before the turn. Go through the
            // LIVE session -- NOT appendSystemEntry, which opens a second
            // SessionManager and would fork the parentId chain mid-run -- so it
            // lands in both the model's in-memory context (seen this turn) and the
            // transcript (seen on replay), ordered [context][turn]. display:false
            // keeps it out of the UI. Prompt-isolated Engram runs never receive
            // this ordinary context. Skip when continuing a persisted turn: the
            // first attempt already injected it.
            // Durable facts the prompt build asked to record (the Sidekick
            // lines, written only when they changed for this chat): first, so
            // the order is [facts][request context][turn] and the operator's
            // message stays the newest thing the model reads (#789, #810).
            persistAttemptTranscriptSystemEntries({
              agentId: sessionAgentId,
              entries: hookResult?.transcriptSystemEntries,
              resumeFailedTurn: params.resumeFailedTurn,
              runId: params.runId,
              sessionManager,
              agent: activeSession.agent,
              warn: (message) => log.warn(message),
            });
            await injectAttemptInboundSystemContext({
              agentId: sessionAgentId,
              inboundSystemContext: params.inboundSystemContext,
              resumeFailedTurn: params.resumeFailedTurn,
              session: activeSession,
            });
            // This turn's own typed entries (the inbound media note) last, so
            // the order is [facts][request context][this message's note][turn],
            // the note sitting where it sat when it opened the message.
            persistAttemptTranscriptSystemEntries({
              agentId: sessionAgentId,
              entries: params.inboundSystemEntries,
              resumeFailedTurn: params.resumeFailedTurn,
              runId: params.runId,
              sessionManager,
              agent: activeSession.agent,
              warn: (message) => log.warn(message),
            });

            // Canon dispatch seam, class O (fault injection): an active fault
            // short-circuits HERE -- the last point before a provider request
            // starts -- with a synthetic canonical failure whose assessment
            // rides ON the error, so it flows the runner's REAL failure path
            // (promptError -> seam classification -> rotation) while the
            // injected provenance keeps the durable-write refusal holding.
            const dispatchFault = consultDispatchFault({
              provider: params.provider,
              modelId: params.modelId,
              profileId: params.authProfileId,
            });
            if (dispatchFault) {
              throw dispatchFault.error;
            }

            // The last point before this turn appends anything of its own. A
            // phone turn's input is an ordinary user message with no idempotency
            // key, so this position is how the silent-abort discard below
            // recognizes the row this run appended (see aborted-turn.ts);
            // nothing else reads it.
            turnInputBoundary = captureTurnInputBoundary({
              agent: activeSession.agent,
              sessionManager,
            });

            // Only pass images option if there are actually images to pass
            // This avoids potential issues with models that don't expect the images parameter
            if (params.resumeFailedTurn) {
              if (params.inputSystemEntry) {
                const retryMessages = prepareInputSystemEntryRetryForModel({
                  messages: activeSession.agent.state.messages,
                  input: params.inputSystemEntry,
                  disableTools: params.disableTools,
                });
                if (retryMessages !== activeSession.agent.state.messages) {
                  activeSession.agent.state.messages = retryMessages;
                  // The notice lives only in the model-bound copy, so this
                  // message's text no longer matches the persisted one. Register
                  // it as ephemeral and the shared placement rule keeps the final
                  // cache breakpoint off it. See trailing-model-context.ts.
                  const innerStreamFn = activeSession.agent.streamFunction;
                  activeSession.agent.streamFunction = (model, context, options) =>
                    innerStreamFn(
                      model,
                      withEphemeralModelContent(context, [SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE]),
                      options,
                    );
                }
              }
              fallbackSystemEntry = prepareGuardedFallbackContinuation({
                session: activeSession,
                sessionManager,
                preDispatchFallbackTransition: params.preDispatchFallbackTransition,
                fallbackTransition: params.fallbackTransition,
                runId: params.runId,
                sessionAgentId,
              });
              await abortable(
                continueFailedTurn(activeSession, fallbackSystemEntry?.idempotencyKey, runAbortController.signal, {
                  messages: sessionManager
                    .getBranch()
                    .flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
                  inputKeys: [params.inputSystemEntry, ...(params.inputSystemEntries ?? [])].flatMap((input) =>
                    input ? [input.idempotencyKey] : [],
                  ),
                }),
              );
            } else if (params.inputSystemEntries) {
              await abortable(
                runInputSystemEntryBatchTurn({
                  session: activeSession,
                  sessionManager,
                  inputs: params.inputSystemEntries,
                  disableTools: params.disableTools,
                  runAbortSignal: runAbortController.signal,
                  onCanonicalEntry: (input, entry) => {
                    const identity = resolveEngramSessionContextCatalogIdentity({
                      agentId: sessionAgentId,
                      sessionKey: params.sessionKey,
                      sessionId: params.sessionId,
                      input,
                    });
                    if (identity) {
                      recordEngramSessionContextChat({
                        ...identity,
                        activityAtMs: entry.timestamp,
                      });
                    }
                  },
                }),
              );
            } else if (params.inputSystemEntry) {
              // runEmbeddedPiAgent has already enforced the active Engram
              // admission. Record only its canonical context entry, after the
              // append succeeds and before the privileged model call begins.
              const engramCatalogIdentity = resolveEngramSessionContextCatalogIdentity({
                agentId: sessionAgentId,
                sessionKey: params.sessionKey,
                sessionId: params.sessionId,
                input: params.inputSystemEntry,
              });
              const onEngramCanonicalEntry = engramCatalogIdentity
                ? (entry: { timestamp: number }) => {
                    recordEngramSessionContextChat({
                      ...engramCatalogIdentity,
                      activityAtMs: entry.timestamp,
                    });
                  }
                : undefined;
              await abortable(
                runInputSystemEntryTurn({
                  session: activeSession,
                  sessionManager,
                  input: params.inputSystemEntry,
                  disableTools: params.disableTools,
                  runAbortSignal: runAbortController.signal,
                  onCanonicalEntry: onEngramCanonicalEntry,
                }),
              );
            } else {
              const prompting = activeSession.prompt(
                effectivePrompt,
                resolveAttemptPromptOptions({
                  inputProvenance: params.inputProvenance,
                  images: imageResult.images,
                }),
              );
              // Stopped before it began (its caller left while it waited in
              // the lane): pi's prompt still runs to its end behind the stream
              // guard, so the caller's words land before the teardown.
              if (runAbortController.signal.aborted) {
                await settleStoppedRunPrompt(prompting);
              }
              await abortable(prompting);
            }
          }
        } catch (err) {
          // Yield-triggered abort is intentional — treat as clean stop, not error.
          // Recognise it by the authoritative signal reason (not the provider's
          // error shape) so non-SDK clients (Ollama/DeepSeek) that reject with a
          // raw "The operation was aborted" don't leak the benign yield as a turn
          // failure. Gated by yieldDetected so a real abort is never swallowed.
          yieldAborted = isSessionsYieldAbort({
            yieldDetected,
            err,
            signalReason: runAbortController.signal.reason,
          });
          if (yieldAborted) {
            aborted = false;
            explicitlyAborted = false;
            // Ensure the session abort has mostly settled before proceeding, but
            // don't deadlock the whole run if the underlying session abort hangs.
            await waitForSessionsYieldAbortSettle({
              settlePromise: yieldAbortSettled,
              runId: params.runId,
              sessionId: params.sessionId,
              timeoutMs: yieldSettleTimeoutMs,
            });
            stripSessionsYieldArtifacts(activeSession);
            if (yieldMessage) {
              await persistSessionsYieldContextMessage(activeSession, yieldMessage);
            }
          } else if (isModelSwitchSeamPause(err)) {
            // The switch's tool batch is durable; hand the turn to run.ts.
            modelSwitchPaused = true;
            modelSwitchPausePropagated = true;
          } else if (isPlayerOneCompactionSafeSeamPause(err)) {
            // The preceding assistant/tool batch is complete. Return control to
            // run.ts without classifying this intentional pause as a model error.
            playerOneCompactionPausedRequest = err.request;
            playerOneCompactionPaused = true;
            playerOneCompactionPausePropagated = true;
          } else {
            promptError = err;
            promptErrorSource = "prompt";
          }
        } finally {
          restoreRetryBudget?.();
          // AgentSession queues persistence behind async extension events and
          // prompt() does not drain those writes when no auto-retry is pending.
          // Wait for only the concrete user/assistant writes emitted by this
          // prompt; the same private queue also owns compaction and must not be
          // drained here.
          await turnPersistenceObserver.waitForPromptWrites();
          log.debug(
            `embedded run prompt end: runId=${params.runId} sessionId=${params.sessionId} durationMs=${Date.now() - promptStartedAt}`,
          );
        }

        const removedPlayerOneCompactionSyntheticTail = removePlayerOneCompactionSafeSeamSyntheticTail({
          request: playerOneCompactionPausedRequest,
          snapshot: playerOneCompactionSafeSeamSnapshot,
          session: activeSession,
          sessionManager,
          api: params.model.api,
          provider: params.model.provider,
          model: params.model.id,
          sessionKey: params.sessionKey,
        });
        const removedModelSwitchSyntheticTail = removePlayerOneCompactionSafeSeamSyntheticTail({
          request: undefined,
          paused: modelSwitchPaused,
          pauseMessage: MODEL_SWITCH_SEAM_PAUSE_MESSAGE,
          snapshot: modelSwitchSnapshot,
          session: activeSession,
          sessionManager,
          api: params.model.api,
          provider: params.model.provider,
          model: params.model.id,
          sessionKey: params.sessionKey,
        });
        if (modelSwitchPaused && !modelSwitchPausePropagated && !removedModelSwitchSyntheticTail) {
          // As for compaction below: not the exact control artefact, so it is
          // an ordinary failure and the turn does not move models.
          log.warn(`model switch pause left an unexpected tail; not switching mid-turn. runId=${params.runId}`);
          modelSwitchPaused = false;
        }
        if (
          playerOneCompactionPausedRequest &&
          !playerOneCompactionPausePropagated &&
          !removedPlayerOneCompactionSyntheticTail
        ) {
          // The runtime did not propagate the typed pause and its resolved
          // error tail was not the exact Pi control artefact. Treat it as an
          // ordinary assistant failure instead of removing real history.
          playerOneCompactionPausedRequest = undefined;
          playerOneCompactionPaused = false;
        }

        // Capture snapshot before compaction wait so we have complete messages if timeout occurs
        // Check compaction state before and after to avoid race condition where compaction starts during capture
        // Use session state (not subscription) for snapshot decisions - need instantaneous compaction status
        const wasCompactingBefore = activeSession.isCompacting;
        const snapshot = activeSession.messages.slice();
        const wasCompactingAfter = activeSession.isCompacting;
        // Only trust snapshot if compaction wasn't running before or after capture
        const preCompactionSnapshot = wasCompactingBefore || wasCompactingAfter ? null : snapshot;
        const preCompactionSessionId = activeSession.sessionId;
        const COMPACTION_RETRY_AGGREGATE_TIMEOUT_MS = 60_000;

        try {
          // Flush buffered block replies before waiting for compaction so the
          // user receives the assistant response immediately.  Without this,
          // coalesced/buffered blocks stay in the pipeline until compaction
          // finishes — which can take minutes on large contexts (#35074).
          if (params.onBlockReplyFlush) {
            await params.onBlockReplyFlush();
          }

          // The compaction this attempt hands to run.ts is made here when it
          // can be, while the session is alive: the call is then the turn's
          // own request and the provider reads the conversation from its
          // cache. Without a checkpoint the separate compactor makes the
          // summary, as it does when the model was not shown the whole history.
          // Two cases hand one over: a compaction waiting at the pause, and a
          // request the provider refused as too long, which run.ts's overflow
          // branch compacts for when this attempt did not compact already.
          const pendingCompactionRequest =
            playerOneCompactionPausedRequest ?? playerOneCompactionScheduler?.getPendingRequest();
          const lastMessage = activeSession.messages.at(-1) as { role?: unknown; stopReason?: unknown } | undefined;
          // The trigger crossed on the turn's last reply is compacted by a run
          // queued after this one (run/end-of-turn-compaction.ts): no call here
          // holds up the reply.
          const callForPendingCompaction =
            pendingCompactionRequest !== undefined &&
            !isEndOfTurnTrigger({
              request: pendingCompactionRequest,
              paused: playerOneCompactionPaused,
              sessionKey: params.sessionKey,
            }) &&
            !promptError &&
            (playerOneCompactionPaused || lastMessage?.role !== "assistant" || lastMessage.stopReason !== "error");
          const callForRefusalForSize =
            pendingCompactionRequest === undefined &&
            getCompactionCount() === 0 &&
            attemptEndedRefusedForSize({ promptError, lastMessage });
          // A run that only compacts makes the call in place of the model call
          // it never made (run/compact-only.ts): its request is the one this
          // session's next turn would send, cut where the last turn's was measured.
          // Held back only when this turn is shown less than the whole history (`attemptHistoryHidesEntries`).
          const sidekickHistoryHidden = attemptHistoryHidesEntries({
            messages: activeSession.messages,
            sidekickEntriesHidden,
            sandboxed: Boolean(sandbox?.enabled),
            omitOutsideTurnNotices,
          });
          const compactOnlyCall = params.compactOnly
            ? decideCompactOnlyCall({
                managed: playerOneCompactionScheduler !== undefined && compactionBoundaries !== undefined,
                historyLimited: historyLimitedForRun,
                sidekickEntriesHidden: sidekickHistoryHidden,
              })
            : undefined;
          if (compactOnlyCall && !compactOnlyCall.call) {
            compactOnlySkipReason = compactOnlyCall.reason;
          }
          if (
            (callForPendingCompaction || callForRefusalForSize || compactOnlyCall?.call === true) &&
            !aborted &&
            !timedOut &&
            !yieldAborted &&
            !historyLimitedForRun &&
            !sidekickHistoryHidden
          ) {
            // The chat shows a compaction from here, not only once run.ts
            // starts it (run/compaction-call-signal.ts).
            openCompactionCallSignal({ sessionKey: params.sessionKey, runId: params.runId });
            compactionCacheCallCheckpoint = await abortable(
              runAttemptCompactionCacheCall({
                agent: activeSession.agent,
                readBranch: () => sessionManager?.getBranch() ?? [],
                contextWindowTokens: effectiveContextWindowTokens, // secret-scan-ok -- token count
                cacheLifetime: resolvePromptCacheLifetime({
                  provider: activeSession.agent.state.model.provider,
                  modelId: activeSession.agent.state.model.id,
                  api: activeSession.agent.state.model.api,
                  requestParams,
                }),
                compaction: params.config?.agents?.defaults?.compaction,
                summarySize: compactionSummarySize,
                reachableTool: (name) =>
                  allowedToolNames.has(name) || (allowedToolNames.has("tools_load") && loadableToolNames.has(name)),
                turnTransport: compactionCacheCallTurnTransport,
                signal: runAbortController.signal,
                runId: params.runId,
                sessionKey: params.sessionKey,
                ...(params.authProfileId ? { authProfileId: params.authProfileId } : {}),
                setCallInFlight: (inFlight) => {
                  compactionCacheCallInFlight = inFlight;
                },
              }),
            ).catch(() => undefined);
          }
          if (params.compactOnly && !compactionCacheCallCheckpoint && compactOnlySkipReason === undefined) {
            compactOnlySkipReason = "call_not_made";
          }

          // Skip compaction wait when yield aborted the run — the signal is
          // already tripped and abortable() would immediately reject.
          const compactionRetryWait = yieldAborted
            ? { timedOut: false }
            : await waitForCompactionRetryWithAggregateTimeout({
                waitForCompactionRetry,
                abortable,
                aggregateTimeoutMs: COMPACTION_RETRY_AGGREGATE_TIMEOUT_MS,
                isCompactionStillInFlight: isCompactionInFlight,
              });
          if (compactionRetryWait.timedOut) {
            timedOutDuringCompaction = true;
            if (!isProbeSession) {
              log.warn(
                `compaction retry aggregate timeout (${COMPACTION_RETRY_AGGREGATE_TIMEOUT_MS}ms): ` +
                  `proceeding with pre-compaction state runId=${params.runId} sessionId=${params.sessionId}`,
              );
            }
          }
        } catch (err) {
          if (isRunnerAbortError(err)) {
            if (!promptError) {
              promptError = err;
              promptErrorSource = "compaction";
            }
            if (!isProbeSession) {
              log.debug(`compaction wait aborted: runId=${params.runId} sessionId=${params.sessionId}`);
            }
          } else {
            throw err;
          }
        }

        // Check if ANY compaction occurred during the entire attempt (prompt + retry).
        // Using a cumulative count (> 0) instead of a delta check avoids missing
        // compactions that complete during activeSession.prompt() before the delta
        // baseline is sampled.
        const compactionOccurredThisAttempt = getCompactionCount() > 0;
        // If timeout occurred during compaction, use pre-compaction snapshot when available
        // (compaction restructures messages but does not add user/assistant turns).
        const snapshotSelection = selectCompactionTimeoutSnapshot({
          timedOutDuringCompaction,
          preCompactionSnapshot,
          preCompactionSessionId,
          currentSnapshot: activeSession.messages.slice(),
          currentSessionId: activeSession.sessionId,
        });
        if (timedOutDuringCompaction) {
          if (!isProbeSession) {
            log.warn(
              `using ${snapshotSelection.source} snapshot: timed out during compaction runId=${params.runId} sessionId=${params.sessionId}`,
            );
          }
        }
        messagesSnapshot = snapshotSelection.messagesSnapshot;
        sessionIdUsed = snapshotSelection.sessionIdUsed;

        if (promptError && promptErrorSource === "prompt" && !compactionOccurredThisAttempt) {
          try {
            // The error a takedown leaves is the word "aborted", byte-identical
            // to the operator pressing stop. `operator-engagement.ts` matches
            // exactly that shape, so a deploy restart mid-task made the
            // orchestrator pause the job with "Operator interrupted task X"
            // against an operator who did nothing (#547).
            //
            // Attributed POSITIVELY from the abort-reason vocabulary rather
            // than inferred from a missing runtime cause. Inferring would read
            // "no cause recorded" as "the operator did it", and a cause is
            // exactly what is missing on any path that never marked one --
            // SIGTERM was such a path until ae9f1635c. `readAbortReason`
            // already defaults to "unknown", which is honest, so an
            // unattributed abort now says so instead of naming someone.
            // From the SIGNAL, which is where the cause is actually set, and
            // the same source line 4260 already trusts. The thrown error is a
            // provider abort object that may not chain back to it, so reading
            // the error would return "unknown" for a genuine user stop too --
            // which would break the case this predicate exists to catch.
            const abortReason = readAbortReason(runAbortController.signal.reason);
            sessionManager.appendCustomEntry("player-one:prompt-error", {
              timestamp: Date.now(),
              runId: params.runId,
              sessionId: params.sessionId,
              provider: params.provider,
              model: params.modelId,
              api: params.model.api,
              error: describeUnknownError(promptError),
              abortReason,
            });
          } catch (entryErr) {
            log.warn(`failed to persist prompt error entry: ${String(entryErr)}`);
          }
        }

        // Let the active context engine run its post-turn lifecycle.
        if (attemptContextEngine) {
          const afterTurnRuntimeContext = buildAfterTurnRuntimeContext({
            attempt: params,
            workspaceDir: effectiveWorkspace,
            agentDir,
          });
          await finalizeAttemptContextEngineTurn({
            contextEngine: attemptContextEngine,
            promptError: Boolean(promptError),
            aborted,
            yieldAborted,
            sessionIdUsed,
            sessionKey: params.sessionKey,
            sessionFile: params.sessionFile,
            messagesSnapshot,
            prePromptMessageCount,
            tokenBudget: params.contextTokenBudget,
            runtimeContext: afterTurnRuntimeContext,
            runMaintenance: async (contextParams) =>
              await runContextEngineMaintenance({
                contextEngine: contextParams.contextEngine as never,
                sessionId: contextParams.sessionId,
                sessionKey: contextParams.sessionKey,
                sessionFile: contextParams.sessionFile,
                reason: contextParams.reason,
                sessionManager: contextParams.sessionManager as never,
                runtimeContext: contextParams.runtimeContext,
              }),
            sessionManager,
            warn: (message) => log.warn(message),
          });
        }

        cacheTrace?.recordStage("session:after", {
          messages: messagesSnapshot,
          compactionCount: getCompactionCount(),
          note: timedOutDuringCompaction ? "compaction timeout" : promptError ? "prompt error" : undefined,
        });
        anthropicPayloadLogger?.recordUsage(messagesSnapshot, promptError);

        // Run agent_end hooks to allow plugins to analyze the conversation
        // This is fire-and-forget, so we don't await
        // Run even on compaction timeout so plugins can log/cleanup
        dispatchAttemptPluginObservation({
          agentId: sessionAgentId,
          hasHook: () =>
            !(params.promptDryRun || params.compactOnly) && genericHookRunner?.hasHooks("agent_end") === true,
          invoke: () =>
            genericHookRunner!.runAgentEnd(
              {
                messages: messagesSnapshot,
                success: !aborted && !promptError,
                error: promptError ? describeUnknownError(promptError) : undefined,
                durationMs: Date.now() - promptStartedAt,
              },
              {
                agentId: hookAgentId,
                sessionKey: params.sessionKey,
                sessionId: params.sessionId,
                workspaceDir: params.workspaceDir,
                messageProvider: params.messageProvider ?? undefined,
                trigger: params.trigger,
                channelId: params.messageChannel ?? params.messageProvider ?? undefined,
              },
            ),
          onError: (err) => {
            log.warn(`agent_end hook failed: ${textFromUnknown(err)}`);
          },
        });
      } finally {
        clearTimeout(abortTimer);
        if (abortWarnTimer) {
          clearTimeout(abortWarnTimer);
        }
        if (!isProbeSession && (aborted || timedOut) && !timedOutDuringCompaction) {
          log.debug(
            `run cleanup: runId=${params.runId} sessionId=${params.sessionId} aborted=${aborted} timedOut=${timedOut}`,
          );
        }
        teardownRun = { aborted, timedOut, abortSignalReason: runAbortController.signal.reason };
        try {
          turnPersistenceObserver.unsubscribe();
          unsubscribe();
        } catch (err) {
          // unsubscribe() should never throw; if it does, it indicates a serious bug.
          // Log at error level to ensure visibility, but don't rethrow in finally block
          // as it would mask any exception from the try block above.
          log.error(`CRITICAL: unsubscribe failed, possible resource leak: runId=${params.runId} ${String(err)}`);
        }
        clearActiveEmbeddedRun(params.sessionId, queueHandle, params.sessionKey);
        // pi's steering queue dies with the run: settle pending mid-turn
        // steers. A steer that drained is delivered; one that never drained is
        // "lost" and the caller decides what to do based on WHY the run ended:
        // - "ended": natural end -> requeue as a followup turn.
        // - "timed_out": run timeout -> user never pressed Stop, so webchat
        //   requeues as a followup turn instead of pausing.
        // - "aborted": explicit Stop -> Stop means stop; webchat holds the
        //   message in its paused client queue.
        // The membership check catches drains whose event delivery raced the
        // unsubscribe above.
        try {
          flushPendingMidTurnSteersForSession(
            params.sessionId,
            (ref) => activeSession.messages.includes(ref as (typeof activeSession.messages)[number]),
            resolveMidTurnSteerLostReason({ aborted, timedOut, explicitlyAborted }),
          );
        } catch (err) {
          log.warn(`mid-turn steer flush failed: runId=${params.runId} ${String(err)}`);
        }
        params.abortSignal?.removeEventListener?.("abort", onAbort);
      }

      const lastAssistant = messagesSnapshot
        .slice()
        .toReversed()
        .find((m) => m.role === "assistant");
      const lastAssistantUsage = normalizeUsage((lastAssistant as { usage?: unknown } | undefined)?.usage as UsageLike);
      // When a multi-call attempt ends on a synthetic zero-usage error assistant
      // message (e.g., an account removed mid-run), `lastAssistant.usage` is all
      // zeros. Preserve the last real provider call's usage from this attempt so
      // session accounting never falls back to the accumulated multi-call sum.
      const attemptLastCallUsage = hasNonzeroUsage(lastAssistantUsage) ? lastAssistantUsage : getLastCallUsage?.();

      const toolMetasNormalized = toolMetas
        .filter(
          (entry): entry is { toolName: string; meta?: string } =>
            typeof entry.toolName === "string" && entry.toolName.trim().length > 0,
        )
        .map((entry) => ({ toolName: entry.toolName, meta: entry.meta }));

      dispatchAttemptPluginObservation({
        agentId: sessionAgentId,
        hasHook: () =>
          !(params.promptDryRun || params.compactOnly) && genericHookRunner?.hasHooks("llm_output") === true,
        invoke: () =>
          genericHookRunner!.runLlmOutput(
            {
              runId: params.runId,
              sessionId: params.sessionId,
              provider: params.provider,
              model: params.modelId,
              assistantTexts,
              lastAssistant,
              usage: getUsageTotals(),
              // True current context occupancy = the FINAL sub-call's prompt
              // only. `getUsageTotals()` above sums every sub-call, which
              // re-counts the cached prefix per call under prompt caching and
              // overstates the window usage (mirrors run.ts:lastCallUsage).
              lastCallPromptTokens: /* secret-scan-ok: function call */ derivePromptTokens(attemptLastCallUsage),
              contextWindowTokens: compactionBoundaries?.contextWindowTokens,
              ...(compactionBoundaries?.contextWindowEstimated ? { contextWindowEstimated: true } : {}),
              warningBoundaryTokens: compactionBoundaries?.warningBoundaryTokens,
              compactionTriggerTokens: compactionBoundaries?.compactionTriggerTokens,
              suppression: compactionBoundaries?.suppression,
              // Full final-sub-call usage trio. Per-turn cache figures must
              // come from the LAST call only: each sub-call re-reports the
              // cached prefix in cacheRead, so the summed totals above
              // overstate it N-fold on tool-loop turns.
              lastCallUsage: attemptLastCallUsage,
            },
            {
              agentId: hookAgentId,
              sessionKey: params.sessionKey,
              sessionId: params.sessionId,
              workspaceDir: params.workspaceDir,
              messageProvider: params.messageProvider ?? undefined,
              trigger: params.trigger,
              channelId: params.messageChannel ?? params.messageProvider ?? undefined,
            },
          ),
        onError: (err) => {
          log.warn(`llm_output hook failed: ${String(err)}`);
        },
      });

      // A run cancelled before it said anything, for a caller that asked to
      // discard such turns (a telephony provider cancels at every pause while
      // the caller is still speaking): take the turn's own input entry and its
      // empty aborted reply back out, so the chat shows nothing of it. A turn
      // that had spoken keeps its partial reply.
      if (aborted && !yieldAborted && params.discardAbortedTurnWithoutReply) {
        const spoke = assistantTexts.some((text) => text.trim()) || messageHasText(lastAssistant);
        if (!spoke) {
          const removed = stripSilentAbortedTurn({
            session: { agent: activeSession.agent, sessionManager },
            inputIdempotencyKey: params.inputSystemEntry?.idempotencyKey,
            ...(turnInputBoundary ? { turnInputBoundary } : {}),
          });
          log.info(
            `silent aborted turn discarded: runId=${params.runId} input=${removed.input} assistant=${removed.assistant}`,
          );
        }
      }

      return {
        aborted,
        timedOut,
        abortReason: aborted ? readAbortReason(runAbortController.signal.reason) : undefined,
        timedOutDuringCompaction,
        promptError,
        sessionIdUsed,
        bootstrapPromptWarningSignaturesSeen: bootstrapPromptWarning.warningSignaturesSeen,
        bootstrapPromptWarningSignature: bootstrapPromptWarning.signature,
        systemPromptReport: { ...systemPromptReport, ...(agentTypeTold ? { agentType: agentTypeTold } : {}) },
        messagesSnapshot,
        assistantTexts,
        toolMetas: toolMetasNormalized,
        lastAssistant,
        lastToolError: getLastToolError?.(),
        didSendViaMessagingTool: didSendViaMessagingTool(),
        messagingToolSentTexts: getMessagingToolSentTexts(),
        messagingToolSentMediaUrls: getMessagingToolSentMediaUrls(),
        messagingToolSentTargets: getMessagingToolSentTargets(),
        successfulCronAdds: getSuccessfulCronAdds(),
        cloudCodeAssistFormatError: Boolean(
          lastAssistant?.errorMessage && isCloudCodeAssistFormatError(lastAssistant.errorMessage),
        ),
        attemptUsage: getUsageTotals(),
        lastCallUsage: attemptLastCallUsage,
        compactionCount: getCompactionCount(),
        playerOneCompactionRequest:
          playerOneCompactionPausedRequest ?? playerOneCompactionScheduler?.getPendingRequest(),
        playerOneCompactionPaused: playerOneCompactionPaused || undefined,
        ...(compactionCacheCallCheckpoint ? { compactionCacheCallCheckpoint } : {}),
        ...(compactOnlySkipReason ? { compactOnlySkipReason } : {}),
        preflightImpossibleFitReason,
        // Client tool call detected (OpenResponses hosted tools)
        clientToolCall: clientToolCallDetected ?? undefined,
        yieldDetected: yieldDetected || undefined,
        // A switch the turn met at a seam, or one pending when compaction
        // paused it first: either way the turn resumes on the new model.
        ...(modelSwitchPending && !yieldDetected && (modelSwitchPaused || playerOneCompactionPaused)
          ? { modelSwitchRequest: modelSwitchPending }
          : {}),
        ...(promptDryRun ? { promptDryRun: promptDryRun.result() } : {}),
        ...(virtualAccountFailureTrace ? { virtualAccountFailureTrace } : {}),
        ...(outboundTransportError ? { outboundTransportError } : {}),
        ...(preContentRetriesExhausted ? { preContentRetriesExhausted: true } : {}),
      };
    } finally {
      // Always tear down the session (and release the lock) before we leave this attempt.
      //
      // BUGFIX: Wait for the agent to be truly idle before flushing pending tool results.
      // pi-agent-core's auto-retry resolves waitForRetry() on assistant message receipt,
      // *before* tool execution completes in the retried agent loop. Without this wait,
      // flushPendingToolResults() fires while tools are still executing, inserting
      // synthetic "missing tool result" errors and causing silent agent failures.
      removeTrailingModelContext?.();
      removePinnedFiles?.();
      removeReplyTimeContext?.();
      removeStaleLockGrantGuard?.();
      removeToolResultContextGuard?.();
      removeTeamChatRunInputRecord?.();
      // G1 patch (auto-yield-after-tools-load): drop the per-session yield
      // trigger we published so a later attempt on the same session does not
      // call into this attempt's (now disposed) abort controller.
      yieldTriggerCleanup?.();
      modelSwitchCleanup?.();
      agentCompactionCleanup?.();
      retryBudgetCleanup?.();
      restoreRetryBudget?.();
      const toolFlushTimeoutMs = resolveTeardownIdleWaitMs({
        yieldDetected,
        yieldSettleTimeoutMs,
        run: teardownRun,
      });
      await flushPendingToolResultsAfterIdle({
        agent: session?.agent,
        sessionManager,
        ...(toolFlushTimeoutMs !== undefined ? { timeoutMs: toolFlushTimeoutMs } : {}),
        clearPendingOnTimeout: true,
      });
      if (sessionManager) {
        persistPendingChatAbortToSessionManager({
          runId: params.runId,
          sessionId: params.sessionId,
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
          sessionFile: params.sessionFile,
          sessionManager,
        });
      }
      session?.dispose();
      await refreshAndPersistSessionFileRepairWatermark(params.sessionFile);
      releaseWsSession(params.sessionId);
      await bundleMcpRuntime?.dispose();
      await bundleLspRuntime?.dispose();
      await sessionLock.release();
    }
  } finally {
    restoreSkillEnv?.();
  }
}
