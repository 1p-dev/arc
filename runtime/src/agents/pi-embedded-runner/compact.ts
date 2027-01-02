import fs from "node:fs/promises";
import os from "node:os";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import {
  type SessionManager,
  buildSessionContext,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent/core/session-manager";
import { createRemoteSpeakerResolver } from "../../a2a/conversation/speaker-label.js";
import { resolveSentryPrompt } from "../../auto-reply/sentry.js";
import type { ReasoningLevel, ThinkLevel } from "../../auto-reply/thinking.js";
import { resolveChannelCapabilities } from "../../config/channel-capabilities.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  getSessionEntry,
  invalidateSessionTokenUsage,
  mutateSessionStoreEntry,
  resolveStorePath,
} from "../../config/sessions.js";
import type { ModelCompatConfig } from "../../config/types.models.js";
import { assertEngramExecutionAdmission } from "../../engram/admission.js";
import { resolveEngramPromptBuildResult, type EngramPromptBuildResolution } from "../../engram/prompt-boundary.js";
import {
  clampEngramTools,
  ensureRuntimePluginsLoadedForAgent,
  isEngramAgentId,
  resolveGenericPluginHookRunner,
} from "../../engram/runtime-policy.js";
/**
 * The compactor's own instruction block, which is not visible from here.
 *
 * Measured 2026-08-05: `assets/compaction/checkpoint-instructions.md` renders to
 * roughly 800 tokens on Haiku. 1,500 leaves room for the operator-owned focus
 * and additional-instruction slots to grow without anyone re-measuring.
 *
 * The previous value was a deliberately generous 8,000 placed before the real
 * figure was known, because the error directions are not symmetric:
 * over-stating lowers the budget and costs at most an extra compaction pass,
 * while under-stating raises it, clamps too little, and leaves a thread
 * uncompactable while appearing fixed. Now that it is measured the slack is
 * returned to the source budget -- about 6,500 tokens more compacted per pass,
 * and a correspondingly smaller retained trail.
 */
// secret-scan-ok -- token allowance
import { type CompactionStartedBy, upsertCompactionReportFromEntry } from "../../gateway/compaction-reports-store.js";
import { markSessionCompacting } from "../../gateway/session-activity.js";
import { canonicalSessionKeyForBroadcast } from "../../gateway/session-utils.lookup.js";
import { createInternalHookEvent, triggerInternalHook } from "../../hooks/internal-hooks.js";
import { registerAgentRunContext } from "../../infra/agent-events.js";
import { getMachineDisplayName } from "../../infra/machine-name.js";
import { generateSecureToken } from "../../infra/secure-random.js";
import { resolveSignalReactionLevel } from "../../plugin-sdk/signal.js";
import { resolveTelegramInlineButtonsScope, resolveTelegramReactionLevel } from "../../plugin-sdk/telegram.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { prepareProviderRuntimeAuth } from "../../plugins/provider-runtime.js";
import { CommandLaneWithdrawnError, type enqueueCommand, enqueueCommandInLane } from "../../process/command-queue.js";
import { isCronSessionKey, isSubagentSessionKey } from "../../routing/session-key.js";
import { recordSessionCompactionPolicy } from "../../sessions/context-usage.js";
import { openSessionManagerOffLoop } from "../../sessions/session-manager-open.js";
import { readTriggeredPins, type SessionPin } from "../../sessions/session-pins.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { buildTtsSystemPromptHint } from "../../tts/tts.js";
import { resolveUserPath } from "../../utils.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { isReasoningTagProvider } from "../../utils/provider-utils.js";
import { applyAccountPlanCost } from "../account-plan-cost.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "../agent-scope.js";
import { pickedAccountUnableToServe } from "../auth-profiles/picked-account-extension-failure.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import {
  currentTurnAccounts,
  heldTurnAccount,
  noteTurnAccount,
  underTurnAccounts,
} from "../auth-profiles/turn-accounts.js";
import type { ExecElevatedDefaults } from "../bash-tools.js";
import { makeBootstrapWarn, resolveBootstrapContextForRun } from "../bootstrap-files.js";
import { listChannelSupportedActions, resolveChannelMessageToolHints } from "../channel-tools.js";
import { closeCompactionActivity } from "../compaction-activity.js";
import { basePromptTokensOn, isMeasuredBasePrompt } from "../compaction-base-prompt.js";
import { MINIMUM_COMPACTION_SAVINGS_TOKENS, resolveCompactionBoundaries } from "../compaction-boundaries.js";
import { estimateCompactionImmutablePromptTokens, providerImmutablePrefixTokens } from "../compaction-boundaries.js";
import { resolveCompactionPolicy, type CompactionMechanism } from "../compaction-policy.js";
import { hasMeaningfulConversationContent, isRealConversationMessage } from "../compaction-real-conversation.js";
import { recordCompactionEdge } from "../compaction-service.js";
import { resolveCompactionSettings } from "../compaction-settings.js";
import { resolveCompactorSourceTrust } from "../compaction-source-trust.js";
import {
  type CompactionAutoCause,
  type CompactionRequestSource,
  type CompactionStatusCompletedDiagnostics,
  type CompactionStatusDetails,
  type CompactionStatusReductivenessDiagnostics,
  type CompactionStatusState,
  type CompactionStatusTriggerPolicyDiagnostics,
} from "../compaction-status.js";
import { collectCompactionBranchTurns, estimateCompactionBranchSuffixTokens } from "../compaction-turn-cut.js";
import { resolveCompactionCharsPerToken } from "../compaction.js";
import { resolveContextWindowInfo } from "../context-window-guard.js";
import { ensureCustomApiRegistered } from "../custom-api-registry.js";
import { formatUserTime, resolveUserTimeFormat, resolveUserTimezone } from "../date-time.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { assertAgentMayRunOnArc } from "../harness-permissions/index.js";
import { applyLocalNoAuthHeaderOverride, getApiKeyForModel, resolveModelAuthMode } from "../model-auth.js";
import { noConnectedProviderFailure } from "../model-fallback-failure.js";
import type { RouteNamedAccount } from "../model-fallback.types.js";
import { supportsModelTools } from "../model-tool-support.js";
import { ensurePlayerOneModelsJson } from "../models-config.js";
import { createConfiguredOllamaStreamFn } from "../ollama-stream.js";
import { resolveOwnerDisplaySetting } from "../owner-display.js";
import { createHeadlessAgentSession } from "../pi-agent-session.runtime.js";
import { createBundleLspToolRuntime } from "../pi-bundle-lsp-runtime.js";
import { createBundleMcpToolRuntime } from "../pi-bundle-mcp-tools.js";
import { ensureSessionHeader, validateAnthropicTurns, validateGeminiTurns } from "../pi-embedded-helpers.js";
import { resolveCompactionTerminalOutcome, takeCompactionRefusal } from "../pi-extensions/compaction-refusal.js";
import { setActiveCompactionOperationId } from "../pi-extensions/compaction-safeguard-runtime.js";
import { ensureRuntimeAuthForModel, installRuntimeApiKeyResolver } from "../pi-model-discovery.js";
import { createPreparedEmbeddedPiSettingsManager } from "../pi-project-settings.js";
import { isPlayerOneManagedCompactionMode } from "../pi-settings.js";
import { installToolResultErrorAlignment } from "../pi-tool-result-error.js";
import { createPlayerOneCodingTools } from "../pi-tools.js";
import { selectDuePreCompactionPinsForCompletedNotice } from "../pins/pre-compaction-pins-format.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { isOutsideOwnerViewTurn } from "../prompt/operator-section.js";
import { providerOffFailure } from "../provider-off.js";
import { withStreamAuthProfileId } from "../providers/served-model-capture.js";
import { switchedOffRouterOf } from "../providers/switched-off.js";
import { formatRemovedRouteAccountRefusal, removedRouteAccountRecord } from "../routing/removed-account-refusal.js";
import { ensureRuntimePluginsLoaded } from "../runtime-plugins.js";
import { resolveSandboxContext } from "../sandbox.js";
import { repairSessionFileIfNeeded } from "../session-file-repair.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { sanitizeToolUseResultPairing } from "../session-transcript-repair.js";
import { acquireSessionWriteLock, resolveSessionLockMaxHoldFromTimeout } from "../session-write-lock.js";
import { detectRuntimeShell } from "../shell-utils.js";
import {
  applySkillEnvOverrides,
  applySkillEnvOverridesFromSnapshot,
  resolveSkillsPromptForRun,
  type SkillSnapshot,
} from "../skills.js";
import { finalizeSystemMessagesForModel } from "../system-message-context.js";
import { createTestHarnessContextWrapper } from "../test-harness/stream-wrapper.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import { readHeldRunTurnUseContext } from "../turn-origin.js";
import { currentTurnUseScope, runInTurnUseScope } from "../turn-use-scope.js";
import { compactForReader } from "./compaction-reader.js";
import { resolveCompactionRuntimeTarget } from "./compaction-runtime-target.js";
import { compactWithSafetyTimeout, resolveCompactionTimeoutMs } from "./compaction-safety-timeout.js";
import { runContextEngineMaintenance } from "./context-engine-maintenance.js";
import { resolveEmbeddedContextEngineForAgent } from "./context-engine-policy.js";
import { assertEngramSessionIsolation, createEmbeddedResourceLoader } from "./engram-resource-loader.js";
import { buildEmbeddedExtensionFactories } from "./extensions.js";
import { logToolSchemasForGoogle, sanitizeSessionHistory, sanitizeToolsForGoogle } from "./google.js";
import { getDmHistoryLimitFromSessionKey, limitHistoryTurns } from "./history.js";
import { resolveGlobalLane, resolveSessionLane } from "./lanes.js";
import { log } from "./logger.js";
import { buildEmbeddedMessageActionDiscoveryInput } from "./message-action-discovery-input.js";
import { buildModelAliasLines, resolveModelAsync } from "./model.js";
import { resolveOrdinaryAgentPromptResources } from "./prompt-resource-policy.js";
import type { CompactionCacheCallCheckpoint } from "./run/compaction-cache-call-seam.js";
import { buildEmbeddedSandboxInfo } from "./sandbox-info.js";
import { prewarmSessionFile, trackSessionManagerAccess } from "./session-manager-cache.js";
import { resolveEmbeddedRunSkillEntries } from "./skills-runtime.js";
import {
  applySystemPromptOverrideToSession,
  buildEmbeddedSystemPrompt,
  createSystemPromptOverride,
} from "./system-prompt.js";
import { wrapStreamFnAnnotateIncomingTeamChat, wrapStreamFnMergeUserMessages } from "./team-chat-model-context.js";
import { splitSdkTools } from "./tool-split.js";
import type { EmbeddedPiCompactResult } from "./types.js";
import { describeUnknownError, mapThinkingLevel } from "./utils.js";
import { flushPendingToolResultsAfterIdle } from "./wait-for-idle-before-flush.js";

const compactionRuntimeDeps = {
  setActiveCompactionOperationId,
};

type CompactionReductivenessMeasurement = {
  diagnostics: CompactionStatusReductivenessDiagnostics;
  sourceContextTokens: number;
  replacementContextTokens: number;
  retainedSuffixTokens: number;
};

function readCompactionContextMessages(
  sessionManager: Pick<SessionManager, "buildSessionContext">,
): AgentMessage[] | undefined {
  try {
    return sessionManager.buildSessionContext().messages.slice();
  } catch {
    return undefined;
  }
}

function findPersistedCompactionEntry(params: {
  sessionManager: Pick<SessionManager, "getBranch">;
  operationId: string;
  summary: string;
  firstKeptEntryId: string;
}) {
  try {
    const branch = params.sessionManager.getBranch();
    const byOperationId = branch.findLast((entry) => {
      if (entry.type !== "compaction") {
        return false;
      }
      const details = entry.details;
      return (
        details !== null &&
        typeof details === "object" &&
        !Array.isArray(details) &&
        (details as { operationId?: unknown }).operationId === params.operationId
      );
    });
    return (
      byOperationId ??
      branch.findLast(
        (entry) =>
          entry.type === "compaction" &&
          entry.summary === params.summary &&
          entry.firstKeptEntryId === params.firstKeptEntryId,
      )
    );
  } catch {
    return undefined;
  }
}

function readPersistedCompactionProjection(params: {
  sessionManager: Pick<SessionManager, "getBranch" | "getEntries">;
  operationId: string;
  summary: string;
  firstKeptEntryId: string;
}):
  | {
      entry: ReturnType<typeof findPersistedCompactionEntry>;
      contextMessages: AgentMessage[];
      checkpointMessages: AgentMessage[];
    }
  | undefined {
  try {
    const compactionEntry = findPersistedCompactionEntry(params);
    if (!compactionEntry) {
      return undefined;
    }
    const checkpointMessages = sessionEntryToContextMessages(compactionEntry);
    if (checkpointMessages.length === 0) {
      return undefined;
    }
    const entries = params.sessionManager.getEntries();
    return {
      entry: compactionEntry,
      contextMessages: buildSessionContext(entries, compactionEntry.id).messages,
      checkpointMessages,
    };
  } catch {
    return undefined;
  }
}

/** What started a compaction, persisted alongside the write-through report row. */
function resolveCompactionStartedBy(
  origin: ReturnType<typeof requestOrigin>,
  trigger: NonNullable<CompactEmbeddedPiSessionParams["trigger"]>,
): CompactionStartedBy | undefined {
  if (origin.requestSource === "user") {
    return "operator";
  }
  if (origin.requestSource === "agent") {
    return "agent";
  }
  if (origin.autoCause) {
    return origin.autoCause;
  }
  if (trigger === "overflow" || trigger === "overflow_recovery") {
    return "overflow";
  }
  return trigger === "local_player_one" ? "trigger" : undefined;
}

/**
 * Who asked for the compaction, for the episode's `requested` entry: the
 * caller's source, else the user's for a manual trigger and the runtime's for
 * any other. For the runtime's own request, why it asked: the caller's cause,
 * else a request that did not fit for an overflow.
 */
function requestOrigin(
  params: Pick<CompactEmbeddedPiSessionParams, "requestSource" | "requestedBy" | "autoCause">,
  trigger: NonNullable<CompactEmbeddedPiSessionParams["trigger"]>,
): { requestSource: CompactionRequestSource; requestedBy?: string; autoCause?: CompactionAutoCause } {
  const requestSource = params.requestSource ?? (trigger === "manual" ? "user" : "auto");
  const autoCause =
    requestSource !== "auto"
      ? undefined
      : (params.autoCause ?? (trigger === "overflow" || trigger === "overflow_recovery" ? "overflow" : undefined));
  return {
    requestSource,
    ...(params.requestedBy ? { requestedBy: params.requestedBy } : {}),
    ...(autoCause ? { autoCause } : {}),
  };
}

/**
 * Message token estimator scaled by the model's tokenizer-calibration ratio
 * (`resolveCompactionCharsPerToken`), instead of Pi's hardcoded `chars / 4`.
 * Used on both source and replacement messages so reductiveness comparisons
 * stay on one matched basis while matching the model's real token scale.
 */
function createModelMessageTokenEstimator(charsPerToken: number): (message: AgentMessage) => number {
  const ratio = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : 4;
  return (message: AgentMessage): number => {
    const role = (message as { role?: unknown }).role;
    if (role === "compactionSummary" || role === "branchSummary") {
      const summary = (message as { summary?: unknown }).summary;
      if (typeof summary === "string") {
        return summary.length > 0 ? Math.ceil(summary.length / ratio) : 0;
      }
    }
    const piTokens = estimateTokens(message); // secret-scan-ok -- token count
    if (piTokens <= 0) {
      return 0;
    }
    return ratio === 4 ? piTokens : Math.ceil((piTokens * 4) / ratio); // secret-scan-ok -- token count
  };
}

function measureCompactionReductiveness(params: {
  sourceContextMessages: AgentMessage[];
  replacementContextMessages: AgentMessage[];
  replacementCheckpointMessages: AgentMessage[];
  estimateTokensFn: (message: AgentMessage) => number;
}): CompactionReductivenessMeasurement | undefined {
  const sourceContextTokens = /* secret-scan-ok -- token count */ estimateTokenCountSafe(
    params.sourceContextMessages,
    params.estimateTokensFn,
  );
  const replacementContextTokens = /* secret-scan-ok -- token count */ estimateTokenCountSafe(
    params.replacementContextMessages,
    params.estimateTokensFn,
  );
  const replacementTokens = /* secret-scan-ok -- token count */ estimateTokenCountSafe(
    params.replacementCheckpointMessages,
    params.estimateTokensFn,
  );
  if (sourceContextTokens === undefined || replacementContextTokens === undefined || replacementTokens === undefined) {
    return undefined;
  }

  const retainedSuffixTokens = /* secret-scan-ok -- token count */ replacementContextTokens - replacementTokens;
  const savingsTokens = /* secret-scan-ok -- token count */ sourceContextTokens - replacementContextTokens;
  const sourcePrefixTokens = /* secret-scan-ok -- token count */ sourceContextTokens - retainedSuffixTokens;
  if (retainedSuffixTokens < 0 || sourcePrefixTokens < 0 || sourcePrefixTokens - replacementTokens !== savingsTokens) {
    return undefined;
  }

  return {
    diagnostics: {
      sourcePrefixTokens,
      replacementTokens,
      minimumSavingsTokens: /* secret-scan-ok -- token count */ MINIMUM_COMPACTION_SAVINGS_TOKENS,
      savingsTokens,
    },
    sourceContextTokens,
    replacementContextTokens,
    retainedSuffixTokens,
  };
}

export type CompactEmbeddedPiSessionParams = {
  sessionId: string;
  runId?: string;
  /**
   * The turn this compaction is for (T-1207): the accounts its keys may be handed are judged by it, inside the lane's
   * task (a lane drains from its own context, so a caller's scope would not reach). Absent, the run it is part of
   * (`readHeldRunTurnUseContext(runId)`), else the caller's own scope at the call; with none, an unknown turn.
   */
  turnContext?: TurnUseContext;
  sessionKey?: string;
  messageChannel?: string;
  messageProvider?: string;
  agentAccountId?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  currentMessageId?: string | number;
  /** Trusted sender id from inbound context for scoped message-tool discovery. */
  senderId?: string;
  authProfileId?: string;
  /** Active account pool ID (D-1203) to fence compaction key resolution to the active pool. */
  poolId?: string;
  /** Hard payer-affinity allowlist of profile IDs permitted for this compaction call. */
  allowedProfileIds?: readonly string[];
  /** The account the turn's route names (`RunEmbeddedPiAgentParams.routeAccount`), judged again once the lanes are free. */
  routeAccount?: RouteNamedAccount;
  /** The account a person picked for the chat (`RunEmbeddedPiAgentParams.pickedAccountId`), judged again once the lanes are free. */
  pickedAccountId?: string;
  /** The run it is part of names its own model: the chat keeps its saved account (`RunEmbeddedPiAgentParams`). */
  keepSessionAccount?: true;
  /**
   * The operator's own `<router>/<model>` pick that no synced account serves (`RunEmbeddedPiAgentParams`): the
   * router's own connection may answer the compaction, as it does the turn.
   */
  operatorPickedModel?: boolean;
  /** Group id for channel-level tool policy resolution. */
  groupId?: string | null;
  /** Group channel label (e.g. #general) for channel-level tool policy resolution. */
  groupChannel?: string | null;
  /** Group space label (e.g. guild/team id) for channel-level tool policy resolution. */
  groupSpace?: string | null;
  /** Parent session key for subagent policy inheritance. */
  spawnedBy?: string | null;
  /** Whether the sender is an owner (required for owner-only tools). */
  senderIsOwner?: boolean;
  /** Which arm of the owner-authority resolver made this an owner turn. */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  sessionFile: string;
  /** Optional caller-observed live prompt tokens used for compaction diagnostics. */
  currentTokenCount?: number;
  workspaceDir: string;
  agentDir?: string;
  config?: PlayerOneConfig;
  skillsSnapshot?: SkillSnapshot;
  provider?: string;
  model?: string;
  thinkLevel?: ThinkLevel;
  reasoningLevel?: ReasoningLevel;
  bashElevated?: ExecElevatedDefaults;
  customInstructions?: string;
  tokenBudget?: number;
  force?: boolean;
  trigger?: "local_player_one" | "manual" | "overflow" | "overflow_recovery";
  /**
   * The episode this compaction belongs to, when the caller already latched
   * one through the compaction service (`latchCompactionRequest`). Supplied,
   * it is the `operationId` for every lifecycle edge, so the request and its
   * outcome join on one key (locked decision D13). Omitted, the executor mints
   * its own -- that is the automatic path, where the decision to compact and
   * the start of it are the same instant. Either way this executor writes the
   * episode's `requested` entry, with `running`.
   */
  operationId?: string;
  /**
   * Who asked, for the episode's `requested` entry when this executor writes
   * it. Omitted, a manual trigger is the user's and every other the runtime's;
   * the run passes `agent` for the agent's own request (`oc_subagents` compact).
   */
  requestSource?: CompactionRequestSource;
  /** An opaque requester id for that `requested` entry, where there is one. */
  requestedBy?: string;
  /**
   * Why the runtime asked, for a request source of `auto`: the session's
   * trigger, idle, or a request that did not fit. Omitted, an overflow trigger
   * is a request that did not fit and any other leaves it unrecorded.
   */
  autoCause?: CompactionAutoCause;
  /** Pin ids already confirmed at the `oc_subagents compact` gate for an agent-asked compaction. */
  confirmedPins?: readonly string[];
  /**
   * A summary the live attempt already made from the turn's own request, and
   * the entry its kept part starts at. Supplied, the cut policy is not
   * consulted and no compactor call is made: the safeguard writes this summary.
   */
  cacheCallCheckpoint?: CompactionCacheCallCheckpoint;
  triggerPolicy?: CompactionStatusTriggerPolicyDiagnostics;
  diagId?: string;
  attempt?: number;
  maxAttempts?: number;
  lane?: string;
  enqueue?: typeof enqueueCommand;
  extraSystemPrompt?: string;
  ownerNumbers?: string[];
  abortSignal?: AbortSignal;
  /** Withdraws a pre-turn compaction while still queued in a lane before compaction begins (`CommandLaneWithdrawnError`). */
  withdrawSignal?: AbortSignal;
  /** Fires synchronously once the compaction leaves its queues and commits to running. */
  onStarted?: () => void;
  /** Re-prove the generation inside the transcript lock before any access. */
  beforeSessionAccess?: () => void | Promise<void>;
  /** Allow runtime plugins for this compaction to late-bind the gateway subagent. */
  allowGatewaySubagentBinding?: boolean;
};

type CompactionMessageMetrics = {
  messages: number;
  historyTextChars: number;
  toolResultChars: number;
  estTokens?: number;
  contributors: Array<{ role: string; chars: number; tool?: string }>;
};

function hasRealConversationContent(msg: AgentMessage, messages: AgentMessage[], index: number): boolean {
  return isRealConversationMessage(msg, messages, index);
}

function createCompactionDiagId(): string {
  return `cmp-${Date.now().toString(36)}-${generateSecureToken(4)}`;
}

function normalizeObservedTokenCount(value: unknown): number | undefined {
  // Reject the MAX_SAFE_INTEGER sentinel ("occupancy unknown"); subtracting one
  // transcript from it would fabricate an impossible immutable prompt.
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < Number.MAX_SAFE_INTEGER
    ? Math.floor(value)
    : undefined;
}

function resolveCompactionMechanism(
  trigger: NonNullable<CompactEmbeddedPiSessionParams["trigger"]>,
): CompactionMechanism {
  return trigger === "overflow" ? "overflow_recovery" : trigger;
}

function getMessageTextChars(msg: AgentMessage): number {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") {
    return content.length;
  }
  if (!Array.isArray(content)) {
    return 0;
  }
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const text = (block as { text?: unknown }).text;
    if (typeof text === "string") {
      total += text.length;
    }
  }
  return total;
}

function resolveMessageToolLabel(msg: AgentMessage): string | undefined {
  const candidate =
    (msg as { toolName?: unknown }).toolName ?? (msg as { name?: unknown }).name ?? (msg as { tool?: unknown }).tool;
  return typeof candidate === "string" && candidate.trim().length > 0 ? candidate : undefined;
}

function summarizeCompactionMessages(messages: AgentMessage[]): CompactionMessageMetrics {
  let historyTextChars = 0;
  let toolResultChars = 0;
  const contributors: Array<{ role: string; chars: number; tool?: string }> = [];
  let estTokens = 0;
  let tokenEstimationFailed = false;

  for (const msg of messages) {
    const role = typeof msg.role === "string" ? msg.role : "unknown";
    const chars = getMessageTextChars(msg);
    historyTextChars += chars;
    if (role === "toolResult") {
      toolResultChars += chars;
    }
    contributors.push({ role, chars, tool: resolveMessageToolLabel(msg) });
    if (!tokenEstimationFailed) {
      try {
        estTokens += estimateTokens(msg);
      } catch {
        tokenEstimationFailed = true;
      }
    }
  }

  return {
    messages: messages.length,
    historyTextChars,
    toolResultChars,
    estTokens: tokenEstimationFailed ? undefined : estTokens,
    contributors: contributors.toSorted((a, b) => b.chars - a.chars).slice(0, 3),
  };
}

function classifyCompactionReason(reason?: string): string {
  const text = (reason ?? "").trim().toLowerCase();
  if (!text) {
    return "unknown";
  }
  if (text.includes("nothing to compact")) {
    return "no_compactable_entries";
  }
  if (text.includes("below threshold")) {
    return "below_threshold";
  }
  if (text.includes("already compacted")) {
    return "already_compacted_recently";
  }
  if (text.includes("still exceeds target")) {
    return "live_context_still_exceeds_target";
  }
  if (text.includes("guard")) {
    return "guard_blocked";
  }
  if (text.includes("summary")) {
    return "summary_failed";
  }
  if (text.includes("timed out") || text.includes("timeout")) {
    return "timeout";
  }
  if (text.includes("400") || text.includes("401") || text.includes("403") || text.includes("429")) {
    return "provider_error_4xx";
  }
  if (text.includes("500") || text.includes("502") || text.includes("503") || text.includes("504")) {
    return "provider_error_5xx";
  }
  return "unknown";
}

type PostCompactionSessionUsageDeps = {
  mutateSessionStoreEntry: typeof mutateSessionStoreEntry;
};

const postCompactionSessionUsageDeps: PostCompactionSessionUsageDeps = {
  mutateSessionStoreEntry,
};

async function syncPostCompactionSessionUsage(
  params: {
    storePath: string;
    sessionKey: string;
    sessionId: string;
    tokensAfter?: number;
  },
  deps: PostCompactionSessionUsageDeps = postCompactionSessionUsageDeps,
): Promise<void> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return;
  }
  const measuredTokens =
    typeof params.tokensAfter === "number" && Number.isFinite(params.tokensAfter) && params.tokensAfter >= 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(params.tokensAfter))
      : undefined;

  await deps.mutateSessionStoreEntry({
    storePath: params.storePath,
    sessionKey,
    mutate: (existing) => {
      if (!existing || existing.sessionId !== params.sessionId) {
        return undefined;
      }
      const next =
        measuredTokens === undefined
          ? invalidateSessionTokenUsage(existing)
          : {
              ...existing,
              inputTokens: undefined,
              outputTokens: undefined,
              lastCallOutputTokens: 0,
              totalTokens: measuredTokens, // secret-scan-ok -- measured runtime occupancy
              totalTokensFresh: true,
              cacheRead: undefined,
              cacheWrite: undefined,
            };
      return {
        ...next,
        updatedAt: Date.now(),
      };
    },
  });
}

async function runPostCompactionSideEffects(params: {
  config?: PlayerOneConfig;
  sessionAgentId?: string;
  sessionId?: string;
  sessionKey?: string;
  sessionFile: string;
  tokensAfter?: number;
}): Promise<void> {
  const sessionFile = params.sessionFile.trim();
  if (!sessionFile) {
    return;
  }
  const sessionKey = params.sessionKey?.trim();
  if (sessionKey && params.sessionAgentId && params.sessionId) {
    try {
      await syncPostCompactionSessionUsage({
        storePath: resolveStorePath(params.config?.session?.store, {
          agentId: params.sessionAgentId,
        }),
        sessionKey,
        sessionId: params.sessionId,
        tokensAfter: params.tokensAfter,
      });
    } catch (err) {
      log.warn("post-compaction session usage sync failed", {
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // Name the session on the push. Without it every listener works the session
  // out from the file path, and that fallback walks the whole session index
  // doing filesystem syscalls -- 852-1252 ms at the tenant's 5788 sessions
  // (e4f684338, and the 0.3.201 shakedown's surviving system-entry:tail hold).
  const broadcastSessionKey = canonicalSessionKeyForBroadcast(sessionKey);
  emitSessionTranscriptUpdate({
    sessionFile,
    ...(broadcastSessionKey ? { sessionKey: broadcastSessionKey } : {}),
  });
}

type CompactionHookRunner = {
  hasHooks?: (hookName?: string) => boolean;
  runBeforeCompaction?: (
    metrics: { messageCount: number; tokenCount?: number; sessionFile?: string },
    context: {
      sessionId: string;
      agentId: string;
      sessionKey: string;
      workspaceDir: string;
      messageProvider?: string;
    },
  ) => Promise<void> | void;
  runAfterCompaction?: (
    metrics: {
      messageCount: number;
      tokenCount?: number;
      compactedCount: number;
      sessionFile: string;
    },
    context: {
      sessionId: string;
      agentId: string;
      sessionKey: string;
      workspaceDir: string;
      messageProvider?: string;
    },
  ) => Promise<void> | void;
};

function asCompactionHookRunner(
  hookRunner: ReturnType<typeof getGlobalHookRunner> | null | undefined,
): CompactionHookRunner | null {
  if (!hookRunner) {
    return null;
  }
  return {
    hasHooks: (hookName?: string) => hookRunner.hasHooks?.(hookName as never) ?? false,
    runBeforeCompaction: hookRunner.runBeforeCompaction?.bind(hookRunner),
    runAfterCompaction: hookRunner.runAfterCompaction?.bind(hookRunner),
  };
}

function estimateTokenCountSafe(
  messages: AgentMessage[],
  estimateTokensFn: (message: AgentMessage) => number,
): number | undefined {
  try {
    let total = 0;
    for (const message of messages) {
      total += estimateTokensFn(message);
    }
    return total;
  } catch {
    return undefined;
  }
}

function buildBeforeCompactionHookMetrics(params: {
  originalMessages: AgentMessage[];
  currentMessages: AgentMessage[];
  observedTokenCount?: number;
  estimateTokensFn: (message: AgentMessage) => number;
}) {
  return {
    messageCountOriginal: params.originalMessages.length,
    tokenCountOriginal: estimateTokenCountSafe(params.originalMessages, params.estimateTokensFn),
    messageCountBefore: params.currentMessages.length,
    tokenCountBefore:
      params.observedTokenCount ?? estimateTokenCountSafe(params.currentMessages, params.estimateTokensFn),
  };
}

async function runBeforeCompactionHooks(params: {
  hookRunner?: CompactionHookRunner | null;
  sessionId: string;
  sessionKey?: string;
  sessionAgentId: string;
  workspaceDir: string;
  messageProvider?: string;
  metrics: ReturnType<typeof buildBeforeCompactionHookMetrics>;
}) {
  const missingSessionKey = !params.sessionKey || !params.sessionKey.trim();
  const hookSessionKey = params.sessionKey?.trim() || params.sessionId;
  try {
    const hookEvent = createInternalHookEvent("session", "compact:before", hookSessionKey, {
      sessionId: params.sessionId,
      missingSessionKey,
      messageCount: params.metrics.messageCountBefore,
      tokenCount: params.metrics.tokenCountBefore,
      messageCountOriginal: params.metrics.messageCountOriginal,
      tokenCountOriginal: params.metrics.tokenCountOriginal,
    });
    await triggerInternalHook(hookEvent);
  } catch (err) {
    log.warn("session:compact:before hook failed", {
      errorMessage: err instanceof Error ? err.message : String(err),
      errorStack: err instanceof Error ? err.stack : undefined,
    });
  }
  if (params.hookRunner?.hasHooks?.("before_compaction")) {
    try {
      await params.hookRunner.runBeforeCompaction?.(
        {
          messageCount: params.metrics.messageCountBefore,
          tokenCount: params.metrics.tokenCountBefore,
        },
        {
          sessionId: params.sessionId,
          agentId: params.sessionAgentId,
          sessionKey: hookSessionKey,
          workspaceDir: params.workspaceDir,
          messageProvider: params.messageProvider,
        },
      );
    } catch (err) {
      log.warn("before_compaction hook failed", {
        errorMessage: err instanceof Error ? err.message : String(err),
        errorStack: err instanceof Error ? err.stack : undefined,
      });
    }
  }
  return {
    hookSessionKey,
    missingSessionKey,
  };
}

function containsRealConversationMessages(messages: AgentMessage[]): boolean {
  return messages.some((message, index, allMessages) => hasRealConversationContent(message, allMessages, index));
}

function resolveCompactionSystemPrompt(params: {
  engramPromptBuild: EngramPromptBuildResolution | null;
  buildOrdinary: () => string;
}): string {
  return params.engramPromptBuild?.systemPrompt ?? params.buildOrdinary();
}

function resolveCompactionImmutablePromptTokens(params: {
  measuredBranchImmutablePromptTokens?: number;
  recordedBasePromptTokens?: number;
  callerEstimatedImmutablePromptTokens?: number;
  localEstimatedImmutablePromptTokens: number;
}): { tokens: number; source: "provider_cache" | "recorded_base" | "caller_estimate" | "estimate" } {
  const positiveInt = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
      : undefined;
  const fromBranch = positiveInt(params.measuredBranchImmutablePromptTokens);
  if (fromBranch !== undefined) {
    return { tokens: fromBranch, source: "provider_cache" };
  }
  const fromRecordedBase = positiveInt(params.recordedBasePromptTokens);
  if (fromRecordedBase !== undefined) {
    return { tokens: fromRecordedBase, source: "recorded_base" }; // secret-scan-ok -- token count
  }
  const fromCaller = positiveInt(params.callerEstimatedImmutablePromptTokens);
  if (fromCaller !== undefined) {
    return { tokens: fromCaller, source: "caller_estimate" };
  }
  return {
    tokens: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(params.localEstimatedImmutablePromptTokens))), // secret-scan-ok -- token count
    source: "estimate",
  };
}

/**
 * Compute whole-prompt tokens before compaction on the same basis as
 * `tokensAfter` (`transcript + immutablePromptTokens`) so continuation guards
 * never compare transcript-only `tokensBefore` against whole-prompt `tokensAfter`.
 */
export function resolveWholePromptTokensBefore(params: {
  observedTokenCount?: number;
  fullSessionTokensBefore: number;
  immutablePromptTokens: number;
  fallbackTokensBefore: number;
}): number {
  if (
    typeof params.observedTokenCount === "number" &&
    Number.isFinite(params.observedTokenCount) &&
    params.observedTokenCount > 0
  ) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(params.observedTokenCount));
  }
  if (Number.isFinite(params.fullSessionTokensBefore) && params.fullSessionTokensBefore > 0) {
    return Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.floor(params.fullSessionTokensBefore) + Math.max(0, Math.floor(params.immutablePromptTokens)),
    );
  }
  return params.fallbackTokensBefore;
}

function estimateTokensAfterCompaction(params: {
  messagesAfter: AgentMessage[];
  immutablePromptTokens?: number;
  observedTokenCount?: number;
  fullSessionTokensBefore: number;
  estimateTokensFn: (message: AgentMessage) => number;
}) {
  const tokensAfter = estimateTokenCountSafe(params.messagesAfter, params.estimateTokensFn);
  if (tokensAfter === undefined) {
    return undefined;
  }
  const sanityCheckBaseline = params.observedTokenCount ?? params.fullSessionTokensBefore;
  if (
    sanityCheckBaseline > 0 &&
    tokensAfter > (params.observedTokenCount !== undefined ? sanityCheckBaseline : sanityCheckBaseline * 1.1)
  ) {
    return undefined;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, tokensAfter + Math.max(0, Math.floor(params.immutablePromptTokens ?? 0)));
}

async function runAfterCompactionHooks(params: {
  hookRunner?: CompactionHookRunner | null;
  sessionId: string;
  sessionAgentId: string;
  hookSessionKey: string;
  missingSessionKey: boolean;
  workspaceDir: string;
  messageProvider?: string;
  messageCountAfter: number;
  tokensAfter?: number;
  compactedCount: number;
  sessionFile: string;
  summaryLength?: number;
  tokensBefore?: number;
  firstKeptEntryId?: string;
}) {
  try {
    const hookEvent = createInternalHookEvent("session", "compact:after", params.hookSessionKey, {
      sessionId: params.sessionId,
      missingSessionKey: params.missingSessionKey,
      messageCount: params.messageCountAfter,
      tokenCount: params.tokensAfter,
      compactedCount: params.compactedCount,
      summaryLength: params.summaryLength,
      tokensBefore: params.tokensBefore,
      tokensAfter: params.tokensAfter,
      firstKeptEntryId: params.firstKeptEntryId,
    });
    await triggerInternalHook(hookEvent);
  } catch (err) {
    log.warn("session:compact:after hook failed", {
      errorMessage: err instanceof Error ? err.message : String(err),
      errorStack: err instanceof Error ? err.stack : undefined,
    });
  }
  if (params.hookRunner?.hasHooks?.("after_compaction")) {
    try {
      await params.hookRunner.runAfterCompaction?.(
        {
          messageCount: params.messageCountAfter,
          tokenCount: params.tokensAfter,
          compactedCount: params.compactedCount,
          sessionFile: params.sessionFile,
        },
        {
          sessionId: params.sessionId,
          agentId: params.sessionAgentId,
          sessionKey: params.hookSessionKey,
          workspaceDir: params.workspaceDir,
          messageProvider: params.messageProvider,
        },
      );
    } catch (err) {
      log.warn("after_compaction hook failed", {
        errorMessage: err instanceof Error ? err.message : String(err),
        errorStack: err instanceof Error ? err.stack : undefined,
      });
    }
  }
}

/**
 * Core compaction logic without lane queueing.
 * Use this when already inside a session/global lane to avoid deadlocks.
 */
export async function compactEmbeddedPiSessionDirect(
  params: CompactEmbeddedPiSessionParams,
): Promise<EmbeddedPiCompactResult> {
  const startedAt = Date.now();
  const diagId = params.diagId?.trim() || createCompactionDiagId();
  const trigger = params.trigger ?? "manual";
  const mechanism = resolveCompactionMechanism(trigger);
  const diagTrigger = requestOrigin(params, trigger).autoCause === "idle" ? "idle" : trigger;
  const attempt = params.attempt ?? 1;
  const maxAttempts = params.maxAttempts ?? 1;
  const runId = params.runId ?? params.sessionId;
  const resolvedWorkspace = resolveUserPath(params.workspaceDir);
  const headerAgentId = resolveSessionAgentId({
    sessionKey: params.sessionKey,
    config: params.config,
  });
  const usesStandaloneCompactor =
    !isEngramAgentId(headerAgentId) &&
    isPlayerOneManagedCompactionMode(params.config?.agents?.defaults?.compaction?.mode);
  assertEngramExecutionAdmission({
    agentId: headerAgentId,
    sessionKey: params.sessionKey,
  });
  await assertAgentMayRunOnArc({
    agentId: headerAgentId,
    sessionKey: params.sessionKey,
    config: params.config,
  });
  if (!usesStandaloneCompactor) {
    ensureRuntimePluginsLoadedForAgent({
      agentId: headerAgentId,
      load: () =>
        ensureRuntimePluginsLoaded({
          config: params.config,
          workspaceDir: resolvedWorkspace,
          ...(params.allowGatewaySubagentBinding === undefined
            ? {}
            : { allowGatewaySubagentBinding: params.allowGatewaySubagentBinding }),
        }),
    });
  }
  const engramPromptBuild = isEngramAgentId(headerAgentId)
    ? await resolveEngramPromptBuildResult({
        warn: (message) => log.warn(message),
      })
    : null;
  // Compaction uses the active candidate because its cut point and budgets were
  // resolved against this provider, model, and context window.
  const runtimeTarget = resolveCompactionRuntimeTarget(params);
  if (!runtimeTarget) {
    // Nothing names a model (no provider connected), so there is nothing to
    // compact with; the reason says so rather than naming a model.
    return { ok: false, compacted: false, reason: noConnectedProviderFailure().message };
  }
  const { provider, modelId, authProfileId } = runtimeTarget;
  const fail = (reason: string): EmbeddedPiCompactResult => {
    log.warn(
      `[compaction-diag] end runId=${runId} sessionKey=${params.sessionKey ?? params.sessionId} ` +
        `diagId=${diagId} trigger=${diagTrigger} mechanism=${mechanism} provider=${provider}/${modelId} ` +
        `attempt=${attempt} maxAttempts=${maxAttempts} outcome=failed reason=${classifyCompactionReason(reason)} ` +
        `durationMs=${Date.now() - startedAt}`,
    );
    return {
      ok: false,
      compacted: false,
      reason,
    };
  };
  const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
  await ensurePlayerOneModelsJson(params.config, agentDir);
  const { model, error, authStorage, modelRegistry } = await resolveModelAsync(
    provider,
    modelId,
    agentDir,
    params.config,
    { waitForProviderList: {} },
  );
  if (!model) {
    const reason = error ?? `Unknown model: ${provider}/${modelId}`;
    return fail(reason);
  }
  let runtimeModel = model;
  let allowedProfiles = params.allowedProfileIds;
  if (params.routeAccount) {
    // Read after the waits for the lanes, during which the account can go: then only the chat's own may pay.
    const { profiles } = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const isStored = (id: string | undefined): id is string => Boolean(id && profiles[id]);
    const routeRecord = removedRouteAccountRecord(params.routeAccount.profileId, isStored);
    if (routeRecord) {
      const own = [params.allowedProfileIds?.[0]].find(isStored);
      params.routeAccount.onRemoved(routeRecord, own);
      if (!own) {
        return fail(formatRemovedRouteAccountRefusal(routeRecord));
      }
      allowedProfiles = [own];
    }
  }
  const heldTo = authProfileId
    ? undefined
    : heldTurnAccount(currentTurnAccounts(), {
        store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
        provider,
        modelId,
      });
  if (heldTo && (!allowedProfiles || allowedProfiles.includes(heldTo))) {
    allowedProfiles = [heldTo];
  }
  const scopedAuthProfileId =
    authProfileId &&
    (!allowedProfiles || allowedProfiles.includes(authProfileId)) &&
    switchedOffRouterOf(ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }), authProfileId) === undefined
      ? authProfileId
      : undefined;
  let apiKeyInfo: Awaited<ReturnType<typeof getApiKeyForModel>> | null = null;
  try {
    apiKeyInfo = await getApiKeyForModel({
      model: runtimeModel,
      cfg: params.config,
      ...(params.poolId ? { poolId: params.poolId } : {}),
      ...(allowedProfiles !== undefined ? { allowedProfiles } : {}),
      ...(scopedAuthProfileId && (!allowedProfiles || allowedProfiles.length <= 1)
        ? { profileId: scopedAuthProfileId }
        : scopedAuthProfileId
          ? { preferredProfile: scopedAuthProfileId }
          : {}),
      agentDir,
      routableFor: "chat",
      ...(params.operatorPickedModel ? { use: "on-purpose" as const } : {}),
      // The run this compaction is part of: its account is chosen for that turn, unattended or from outside
      // (T-1206). None held (a manual compaction, whose run id is the session's): today's choice.
      turnContext: readHeldRunTurnUseContext(params.runId),
    });

    noteTurnAccount(currentTurnAccounts(), provider, apiKeyInfo.profileId);
    if (!apiKeyInfo.apiKey) {
      if (apiKeyInfo.mode !== "aws-sdk") {
        throw new Error(`No API key resolved for provider "${runtimeModel.provider}" (auth mode: ${apiKeyInfo.mode}).`);
      }
    } else {
      const preparedAuth = await prepareProviderRuntimeAuth({
        provider: runtimeModel.provider,
        config: params.config,
        workspaceDir: resolvedWorkspace,
        env: process.env,
        context: {
          config: params.config,
          agentDir,
          workspaceDir: resolvedWorkspace,
          env: process.env,
          provider: runtimeModel.provider,
          modelId,
          model: runtimeModel,
          apiKey: apiKeyInfo.apiKey,
          authMode: apiKeyInfo.mode,
          profileId: apiKeyInfo.profileId,
        },
      });
      if (preparedAuth?.baseUrl) {
        runtimeModel = { ...runtimeModel, baseUrl: preparedAuth.baseUrl };
      }
      const runtimeApiKey = preparedAuth?.apiKey ?? apiKeyInfo.apiKey;
      if (!runtimeApiKey) {
        throw new Error(`Provider "${runtimeModel.provider}" runtime auth returned no apiKey.`);
      }
      authStorage.setRuntimeApiKey(runtimeModel.provider, runtimeApiKey);
    }
  } catch (err) {
    const reason = describeUnknownError(err);
    return fail(reason);
  }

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
  const headerSessionEntry = params.sessionKey
    ? getSessionEntry(resolveStorePath(params.config?.session?.store, { agentId: headerAgentId }), params.sessionKey)
    : undefined;
  await ensureSessionHeader({
    sessionFile: params.sessionFile,
    sessionId: params.sessionId,
    cwd: effectiveWorkspace,
    playerOneSessionVersion:
      headerSessionEntry?.sessionId === params.sessionId ? headerSessionEntry.playerOneSessionVersion : undefined,
  });

  let restoreSkillEnv: (() => void) | undefined;
  try {
    const resolvedMessageProvider = params.messageChannel ?? params.messageProvider;
    const promptResources = usesStandaloneCompactor
      ? null
      : await resolveOrdinaryAgentPromptResources({
          agentId: headerAgentId,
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
            const { contextFiles } = await resolveBootstrapContextForRun({
              workspaceDir: effectiveWorkspace,
              config: params.config,
              sessionKey: params.sessionKey,
              sessionId: params.sessionId,
              warn: makeBootstrapWarn({ sessionLabel, warn: (message) => log.warn(message) }),
            });
            return contextFiles;
          },
        });
    const skillsPrompt = promptResources?.skills ?? "";
    const contextFiles = promptResources?.bootstrap ?? [];
    // Apply contextTokens cap to model so pi-coding-agent's auto-compaction
    // threshold uses the effective limit, not the native context window.
    const ctxInfo = resolveContextWindowInfo({
      cfg: params.config,
      provider,
      modelId,
      modelContextWindow: runtimeModel.contextWindow,
      ...((runtimeModel as { contextWindowKnown?: boolean }).contextWindowKnown === false
        ? { modelContextWindowKnown: false }
        : {}),
      defaultTokens: DEFAULT_CONTEXT_TOKENS,
    });
    const effectiveModel = applyAccountPlanCost(
      applyLocalNoAuthHeaderOverride(
        ctxInfo.tokens !== runtimeModel.contextWindow
          ? { ...runtimeModel, contextWindow: ctxInfo.tokens }
          : runtimeModel,
        apiKeyInfo,
      ),
      apiKeyInfo,
      { agentDir },
    );

    const runAbortController = new AbortController();
    const toolsRaw = usesStandaloneCompactor
      ? []
      : createPlayerOneCodingTools({
          // The session's own agent, by name: without it the tools derive one
          // from the session key, and a key without an agent prefix (the
          // session id fallback above) names the default agent instead.
          agentId: headerAgentId,
          exec: {
            elevated: params.bashElevated,
          },
          sandbox,
          messageProvider: resolvedMessageProvider,
          agentAccountId: params.agentAccountId,
          sessionKey: sandboxSessionKey,
          sessionId: params.sessionId,
          runId: params.runId,
          groupId: params.groupId,
          groupChannel: params.groupChannel,
          groupSpace: params.groupSpace,
          spawnedBy: params.spawnedBy,
          senderIsOwner: params.senderIsOwner,
          ownerAuthoritySource: params.ownerAuthoritySource,
          allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
          agentDir,
          workspaceDir: effectiveWorkspace,
          config: params.config,
          abortSignal: runAbortController.signal,
          modelProvider: model.provider,
          modelId,
          modelCompat: effectiveModel.compat as ModelCompatConfig | undefined,
          modelContextWindowTokens: ctxInfo.tokens, // secret-scan-ok: model capacity, not a credential
          modelAuthMode: resolveModelAuthMode(model.provider, params.config),
        });
    const toolsEnabled = !usesStandaloneCompactor && supportsModelTools(runtimeModel);
    const tools = sanitizeToolsForGoogle({
      tools: toolsEnabled ? toolsRaw : [],
      provider,
    });
    // Host-side MCP and LSP bundles never start on a jailed or sandboxed session
    // (mirrors run/attempt.ts: a sandboxed agent uses owner-authored sandbox_ tools).
    const allowHostBundles =
      toolsEnabled &&
      !isEngramAgentId(headerAgentId) &&
      !sandbox?.enabled &&
      !isAgentJailed(headerAgentId, { sessionKey: sandboxSessionKey });
    const bundleMcpRuntime = allowHostBundles
      ? await createBundleMcpToolRuntime({
          workspaceDir: effectiveWorkspace,
          agentId: headerAgentId,
          cfg: params.config,
          senderIsOwner: params.senderIsOwner,
          reservedToolNames: tools.map((tool) => tool.name),
        })
      : undefined;
    const bundleLspRuntime = allowHostBundles
      ? await createBundleLspToolRuntime({
          workspaceDir: effectiveWorkspace,
          agentId: headerAgentId,
          cfg: params.config,
          reservedToolNames: [
            ...tools.map((tool) => tool.name),
            ...(bundleMcpRuntime?.tools.map((tool) => tool.name) ?? []),
          ],
        })
      : undefined;
    const effectiveTools = usesStandaloneCompactor
      ? []
      : clampEngramTools({
          agentId: headerAgentId,
          tools: [...tools, ...(bundleMcpRuntime?.tools ?? []), ...(bundleLspRuntime?.tools ?? [])],
          canonicalPromptAvailable: engramPromptBuild?.canonicalPromptAvailable ?? true,
        });
    logToolSchemasForGoogle({ tools: effectiveTools, provider });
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
    const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({
      sessionKey: params.sessionKey,
      config: params.config,
    });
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

    const runtimeInfo = {
      host: machineName,
      os: `${os.type()} ${os.release()}`,
      arch: os.arch(),
      node: process.version,
      model: `${provider}/${modelId}`,
      shell: detectRuntimeShell(),
      channel: runtimeChannel,
      capabilities: runtimeCapabilities,
      channelActions,
    };
    const sandboxInfo = buildEmbeddedSandboxInfo(sandbox, params.bashElevated);
    const reasoningTagHint = isReasoningTagProvider(provider);
    const userTimezone = resolveUserTimezone(params.config?.agents?.defaults?.userTimezone);
    const userTimeFormat = resolveUserTimeFormat(params.config?.agents?.defaults?.timeFormat);
    const userTime = formatUserTime(new Date(), userTimezone, userTimeFormat);
    const isDefaultAgent = sessionAgentId === defaultAgentId;
    const promptMode =
      isSubagentSessionKey(params.sessionKey) || isCronSessionKey(params.sessionKey) ? "minimal" : "full";
    const ttsHint = params.config ? buildTtsSystemPromptHint(params.config) : undefined;
    const ownerDisplay = resolveOwnerDisplaySetting(params.config);
    const appendPrompt = usesStandaloneCompactor
      ? ""
      : resolveCompactionSystemPrompt({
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
              heartbeatPrompt: isDefaultAgent
                ? resolveSentryPrompt(params.config?.agents?.defaults?.sentry?.prompt)
                : undefined,
              skillsPrompt,
              ttsHint,
              promptMode,
              acpEnabled: params.config?.acp?.enabled !== false,
              runtimeInfo,
              reactionGuidance,
              messageToolHints,
              sandboxInfo,
              tools: effectiveTools,
              // Must mirror attempt.ts: the compaction prompt has to stay
              // byte-identical to the run prompt or compaction requests miss cache.
              sessionLoadedToolNames: (headerSessionEntry as { loadedTools?: string[] } | undefined)?.loadedTools ?? [],
              modelAliasLines: buildModelAliasLines(params.config),
              userTimezone,
              userTime,
              userTimeFormat,
              contextFiles,
              memoryCitationsMode: params.config?.memory?.citations,
              hideHostPaths: isOutsideOwnerViewTurn({
                cfg: params.config,
                agentId: sessionAgentId,
                sessionKey: params.sessionKey,
                spawnedBy: params.spawnedBy ?? undefined,
                senderIsOwner: params.senderIsOwner,
                sandboxed: sandbox?.enabled === true,
                outsideTurn: params.turnContext?.outside === true,
                runId: params.runId,
              }),
            }),
        });
    const systemPromptOverride = createSystemPromptOverride(appendPrompt);

    const compactionTimeoutMs = resolveCompactionTimeoutMs(params.config);
    const sessionLock = await acquireSessionWriteLock({
      sessionFile: params.sessionFile,
      maxHoldMs: resolveSessionLockMaxHoldFromTimeout({
        timeoutMs: compactionTimeoutMs,
      }),
    });
    try {
      await params.beforeSessionAccess?.();
      await repairSessionFileIfNeeded({
        sessionFile: params.sessionFile,
        warn: (message) => log.warn(message),
      });
      await prewarmSessionFile(params.sessionFile);
      const transcriptPolicy = resolveTranscriptPolicy({
        modelApi: model.api,
        provider,
        modelId,
        config: params.config,
      });
      // Off the loop, for the reason `sessions/session-manager-open.ts` gives:
      // a compaction is a queued task on the session's lane exactly as a turn
      // is, over the same transcript, and its whole-file open is charged to the
      // loop as one indivisible block.
      const sessionOpen = await openSessionManagerOffLoop(params.sessionFile, "compaction:session-load", {
        preferCompactedTail: true,
      });
      if (sessionOpen.path !== "preloaded" && sessionOpen.path !== "tail") {
        log.info(`[session-load] whole-file open: compaction path=${sessionOpen.path} loopMs=${sessionOpen.loopMs}`);
      }
      if (sessionOpen.path !== "tail" && sessionOpen.tailFallbackReason) {
        log.info(
          `[session-load] tail-open fallback: compaction reason=${sessionOpen.tailFallbackReason} path=${sessionOpen.path} loopMs=${sessionOpen.loopMs}`,
        );
      }
      const sessionManager = guardSessionManager(sessionOpen.manager, {
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        allowSyntheticToolResults: transcriptPolicy.allowSyntheticToolResults,
      });
      trackSessionManagerAccess(params.sessionFile);
      const settingsManager = createPreparedEmbeddedPiSettingsManager({
        cwd: effectiveWorkspace,
        agentDir,
        cfg: params.config,
      });
      // Sets compaction/pruning runtime state and returns extension factories
      // that must be passed to the resource loader for the safeguard to be active.
      const extensionFactories = engramPromptBuild
        ? []
        : buildEmbeddedExtensionFactories({
            cfg: params.config,
            sessionManager,
            provider,
            modelId,
            model,
            // The resolved model, before the account-plan wrap: the safeguard
            // prices each account it compacts under from this.
            listedCost: model.cost,
            agentDir,
            workspaceDir: resolvedWorkspace,
            authProfileId: apiKeyInfo?.profileId ?? authProfileId,
            ...(params.poolId ? { poolId: params.poolId } : {}),
            ...(allowedProfiles !== undefined ? { allowedProfileIds: allowedProfiles } : {}),
            ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
            ...(params.operatorPickedModel ? { operatorPickedModel: true } : {}),
            sessionKey: params.sessionKey,
            runId: params.runId,
            compactionSettings: resolveCompactionSettings({
              config: params.config,
              sessionKey: params.sessionKey,
              entry: headerSessionEntry,
            }),
          });
      const resourceLoader = await createEmbeddedResourceLoader({
        agentId: sessionAgentId,
        cwd: resolvedWorkspace,
        agentDir,
        settingsManager,
        extensionFactories,
        systemPrompt: systemPromptOverride(),
        isolateResources: usesStandaloneCompactor,
      });

      const { customTools } = splitSdkTools({
        tools: effectiveTools,
        sandboxEnabled: !!sandbox?.enabled,
      });

      // pi 0.8x gates prompt() on the runtime knowing the model's provider;
      // inline-config and plugin-dynamic models need a minimal registration.
      await ensureRuntimeAuthForModel(modelRegistry, effectiveModel);

      const { session } = await createHeadlessAgentSession({
        cwd: effectiveWorkspace,
        agentDir,
        // pi 0.8x: createAgentSession takes the composed ModelRuntime instead
        // of authStorage/modelRegistry; the discovered registry carries it.
        modelRuntime: modelRegistry.modelRuntime,
        model: effectiveModel,
        thinkingLevel: mapThinkingLevel(params.thinkLevel),
        // splitSdkTools always routes every tool through customTools; disable
        // pi's default built-in tools while keeping custom tools enabled.
        noTools: "builtin",
        customTools,
        sessionManager,
        settingsManager,
        resourceLoader,
      });
      const compactionAuthProfileId = apiKeyInfo?.profileId ?? authProfileId;
      if (compactionAuthProfileId) {
        const innerCompactionStreamFn = session.agent.streamFunction;
        session.agent.streamFunction = (streamModel, context, options) =>
          innerCompactionStreamFn(streamModel, context, withStreamAuthProfileId(options, compactionAuthProfileId));
      }
      // The isolated compactor is a separate provider call, so it must carry
      // the same out-of-band test identity as the ordinary embedded run.
      session.agent.streamFunction = createTestHarnessContextWrapper(session.agent.streamFunction, {
        sessionKey: params.sessionKey,
        runId,
      });
      // A compaction reads the same history an ordinary run reads, and it is the
      // one reader whose output outlives the messages it read: whatever the
      // summariser believes about who said what is what the session believes
      // afterwards. Without this the summariser saw every replayed teammate turn
      // as unattributed user speech -- indistinguishable from the operator's --
      // and wrote a summary that said so, permanently. Same rule as
      // `run/attempt.ts`: gated on nothing, attribution from each message's own
      // record, a payload with no incoming record returned unchanged. No
      // fallback, no reading of the text to decide whose it is.
      if (transcriptPolicy.validateAnthropicTurns) {
        // The history kept each message that waits for its sender's label apart; labeled now, neighbors merge.
        session.agent.streamFunction = wrapStreamFnMergeUserMessages(session.agent.streamFunction);
      }
      session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(
        session.agent.streamFunction,
        createRemoteSpeakerResolver(params.sessionKey),
      );
      installToolResultErrorAlignment(session.agent);
      // pi 0.82: per-call api keys reach a custom streamFunction only through
      // the agent's getApiKey callback; wire it to the credential store the
      // runtime keys are injected into.
      installRuntimeApiKeyResolver(session.agent, authStorage);
      applySystemPromptOverrideToSession(session, systemPromptOverride());
      assertEngramSessionIsolation({
        agentId: sessionAgentId,
        session,
        expectedToolNames: effectiveTools.map((tool) => tool.name),
        expectedSystemPrompt: systemPromptOverride(),
      });
      if (model.api === "ollama") {
        const providerBaseUrl =
          typeof params.config?.models?.providers?.[model.provider]?.baseUrl === "string"
            ? params.config.models.providers[model.provider]?.baseUrl
            : undefined;
        ensureCustomApiRegistered(
          model.api,
          createConfiguredOllamaStreamFn({
            model,
            providerBaseUrl,
          }),
        );
      }

      const compactionOperationId = params.operationId?.trim() || `${runId}:${diagId}`;
      let compactionCancelRequested = false;
      let durableCompactionStarted = false;
      let durableCompactionClosed = false;
      let duePreCompactionPins: SessionPin[] = [];
      const writeDurableCompactionStatus = (
        state: CompactionStatusState,
        report?: CompactionStatusCompletedDiagnostics,
        reason?: string,
      ): boolean => {
        // Bind the CANONICAL session key to this run before the service emits
        // the live signal. On the manual path `runId` is the session id, which
        // no chat run registered, so the runtime fell back to a store lookup
        // that returns the agent-REQUEST form ("aa:<chatId>") with the
        // "agent:<agentId>:" prefix stripped. Clients filter agent events by
        // exact session key, so every frame was silently discarded: the fix
        // emitted correctly paired start/end events that nothing could route.
        // Verified on the wire 2026-08-15 -- emitted=2, routableToSession=0.
        registerAgentRunContext(runId, { sessionKey: params.sessionKey });
        const writer = { sessionManager, agent: session.agent };
        // An automatic compaction still opens its episode with a `requested`
        // entry: the sequence a reader sees must be the same one whoever asked,
        // and "the runtime decided" is a request like any other. It lands in the
        // same instant as `running`, which is the honest record -- an automatic
        // compaction is decided and begun together. A request the compaction
        // service latched is written here too, after any compaction call: a
        // status entry written before the call would change what the call
        // sends (compaction-service.ts, latchCompactionRequest).
        if (state === "running") {
          recordCompactionEdge({
            writer,
            sessionKey: params.sessionKey,
            runId,
            operationId: compactionOperationId,
            state: "requested",
            trigger,
            request: { ...requestOrigin(params, trigger), requestedAt: new Date().toISOString() },
          });
        }
        // The durable record, the in-flight latch (for clients that were NOT
        // connected when this began; cleared unconditionally in the finally
        // below, never only here) and the live signal, in that order, from the
        // one seam every outcome passes through. "running" starts the
        // indicator; every terminal state ends it, so a skip or failure can
        // never latch it on.
        const statusResult = recordCompactionEdge({
          writer,
          sessionKey: params.sessionKey,
          runId,
          signalRunId: runId,
          operationId: compactionOperationId,
          state,
          trigger,
          ...(reason ? { reason } : {}),
          ...(report ? { report } : {}),
          // The completed entry names the tools still loaded, so the model
          // resumes without reloading them, and any `pre-compaction` pins due
          // without a prior reminder turn. The session row is at hand here;
          // the engine-owned writers carry only what they can read.
          ...(state === "completed"
            ? {
                loadedTools: (headerSessionEntry as { loadedTools?: string[] } | undefined)?.loadedTools ?? [],
                ...(duePreCompactionPins.length > 0 ? { duePreCompactionPins } : {}),
              }
            : {}),
        });
        if (!statusResult.ok) {
          log.warn("compaction status entry not written", {
            state,
            errorMessage: statusResult.error ?? "unknown error",
          });
        }
        return statusResult.ok;
      };

      try {
        const prior = await sanitizeSessionHistory({
          messages: session.messages,
          modelApi: model.api,
          modelId,
          provider,
          credentialType: apiKeyInfo?.mode,
          accountKind: apiKeyInfo?.accountKind,
          config: params.config,
          sessionManager,
          sessionId: params.sessionId,
          policy: transcriptPolicy,
        });
        const validatedGemini = transcriptPolicy.validateGeminiTurns ? validateGeminiTurns(prior) : prior;
        const validated = transcriptPolicy.validateAnthropicTurns
          ? validateAnthropicTurns(validatedGemini)
          : validatedGemini;
        // Apply validated transcript to the live session even when no history limit is configured,
        // so compaction and hook metrics are based on the same message set.
        session.agent.state.messages = validated;
        // "Original" compaction metrics should describe the validated transcript that enters
        // limiting/compaction, not the raw on-disk session snapshot.
        const originalMessages = session.messages.slice();
        const truncated = limitHistoryTurns(
          session.messages,
          getDmHistoryLimitFromSessionKey(params.sessionKey, params.config),
        );
        // Re-run tool_use/tool_result pairing repair after truncation, since
        // limitHistoryTurns can orphan tool_result blocks by removing the
        // assistant message that contained the matching tool_use.
        const limited = transcriptPolicy.repairToolUseResultPairing
          ? sanitizeToolUseResultPairing(truncated)
          : truncated;
        const modelVisible = finalizeSystemMessagesForModel(limited);
        if (modelVisible.length > 0) {
          session.agent.state.messages = modelVisible;
        }
        const hookRunner = asCompactionHookRunner(
          resolveGenericPluginHookRunner({
            agentId: sessionAgentId,
            load: getGlobalHookRunner,
          }),
        );
        const headerMatchesSession =
          headerSessionEntry !== undefined &&
          (!headerSessionEntry.sessionId || headerSessionEntry.sessionId === params.sessionId);
        const sessionRowHasStaleTokenSnapshot = headerMatchesSession && headerSessionEntry.totalTokensFresh === false;
        // A stale session snapshot (`totalTokensFresh === false`) falls back to
        // accumulated multi-call `inputTokens + cacheRead + cacheWrite`, not a
        // single-request occupancy measurement. Subtracting one transcript from
        // an N-call sum attributes repeated cached prefixes to the immutable
        // prompt and falsely refuses with `base_prompt_exceeds_model_window`.
        // Only a genuine provider overflow carries a fresh request count
        // independent of the session row.
        const observedTokenCount =
          trigger !== "overflow" && sessionRowHasStaleTokenSnapshot
            ? undefined
            : normalizeObservedTokenCount(params.currentTokenCount);
        const beforeHookMetrics = buildBeforeCompactionHookMetrics({
          originalMessages,
          currentMessages: session.messages,
          observedTokenCount,
          estimateTokensFn: estimateTokens,
        });
        // Capture due `pre-compaction` pins before compaction cuts the branch,
        // so any 80%/90%/warning notice in this generation is still visible.
        const activePreCompactionPins = readTriggeredPins(headerSessionEntry, "pre-compaction");
        duePreCompactionPins = selectDuePreCompactionPinsForCompletedNotice({
          pins: activePreCompactionPins,
          requestSource: requestOrigin(params, trigger).requestSource,
          branchEntries: typeof sessionManager.getBranch === "function" ? sessionManager.getBranch() : [],
          confirmedPins: params.confirmedPins,
        });
        durableCompactionStarted = writeDurableCompactionStatus("running");
        const { hookSessionKey, missingSessionKey } = await runBeforeCompactionHooks({
          hookRunner,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionAgentId,
          workspaceDir: effectiveWorkspace,
          messageProvider: resolvedMessageProvider,
          metrics: beforeHookMetrics,
        });
        const { messageCountOriginal } = beforeHookMetrics;
        const diagEnabled = log.isEnabled("debug");
        const preMetrics = diagEnabled ? summarizeCompactionMessages(session.messages) : undefined;
        if (diagEnabled && preMetrics) {
          log.debug(
            `[compaction-diag] start runId=${runId} sessionKey=${params.sessionKey ?? params.sessionId} ` +
              `diagId=${diagId} trigger=${diagTrigger} mechanism=${mechanism} provider=${provider}/${modelId} ` +
              `attempt=${attempt} maxAttempts=${maxAttempts} ` +
              `pre.messages=${preMetrics.messages} pre.historyTextChars=${preMetrics.historyTextChars} ` +
              `pre.toolResultChars=${preMetrics.toolResultChars} pre.estTokens=${preMetrics.estTokens ?? "unknown"}`,
          );
          log.debug(`[compaction-diag] contributors diagId=${diagId} top=${JSON.stringify(preMetrics.contributors)}`);
        }

        if (!containsRealConversationMessages(session.messages)) {
          log.info(
            `[compaction] skipping — no real conversation messages (sessionKey=${params.sessionKey ?? params.sessionId})`,
          );
          if (durableCompactionStarted) {
            durableCompactionClosed = true;
            writeDurableCompactionStatus("skipped", undefined, "no real conversation messages");
          }
          return {
            ok: true,
            compacted: false,
            reason: "no real conversation messages",
          };
        }

        let forcedFirstKeptEntryId: string | undefined;
        // Two hardcoded catalogue facts decide whether the thread's stored
        // measurement can refine anything here: the tokeniser family it was
        // last measured on, and whether this window is smaller than that one.
        // The measuring model is stamped on the session entry by
        // `deriveSessionTokenUsageSnapshot`; an absent one resolves to trusted,
        // which costs at most a round trip through the compactor's halving.
        const sourceTrust = resolveCompactorSourceTrust({
          previous:
            headerSessionEntry?.usageModelProvider && headerSessionEntry.usageModel
              ? {
                  provider: headerSessionEntry.usageModelProvider,
                  id: headerSessionEntry.usageModel,
                }
              : undefined,
          compactor: { provider, id: modelId },
        });
        // The AGENT's immutable prompt, in the AGENT's currency -- not the
        // compactor's (old tracker #634). Two sources, in order:
        //
        // The provider's own count of the thread's first request, carried into
        // this model's tokeniser when another model measured it. Exact up to
        // that conversion, and the ONLY source that works on the managed path, where the prompt built
        // here is the compactor's base-promptless one with tools shed (plan
        // 12) and any estimate of the agent's prompt is structurally 0.
        //
        // Otherwise the estimate, which is the same quantity attempt.ts
        // computes. It used to be `Buffer.byteLength(systemPrompt)` -- a byte
        // count used as a token count, roughly 4x the truth on a 4.7+ Claude.
        const measuredImmutablePromptTokens =
          /* secret-scan-ok -- token count */ providerImmutablePrefixTokens(originalMessages, {
            to: { provider, id: modelId },
            charsPerToken: resolveCompactionCharsPerToken,
          });
        const recordedBasePromptTokens = /* secret-scan-ok -- token count */ isMeasuredBasePrompt(
          headerSessionEntry?.measuredBasePrompt,
        )
          ? basePromptTokensOn(
              headerSessionEntry.measuredBasePrompt,
              { provider, id: modelId },
              resolveCompactionCharsPerToken,
            )
          : undefined;
        const estimatedImmutablePromptTokens =
          /* secret-scan-ok -- token count */ estimateCompactionImmutablePromptTokens({
            systemPrompt: systemPromptOverride(),
            tools: session.agent.state.tools ?? [],
            charsPerToken: resolveCompactionCharsPerToken({ provider, id: modelId }),
          });
        const resolvedImmutablePrompt = resolveCompactionImmutablePromptTokens({
          measuredBranchImmutablePromptTokens: measuredImmutablePromptTokens, // secret-scan-ok -- token count
          recordedBasePromptTokens, // secret-scan-ok -- token count
          callerEstimatedImmutablePromptTokens: params.triggerPolicy?.estimatedImmutablePromptTokens, // secret-scan-ok -- token count
          localEstimatedImmutablePromptTokens: estimatedImmutablePromptTokens, // secret-scan-ok -- token count
        });
        const immutablePromptSourceKind = resolvedImmutablePrompt.source;
        const immutablePromptTokens = resolvedImmutablePrompt.tokens; // secret-scan-ok -- token count
        // The public /compact path reaches this function with force=true. Apply
        // Player One's model-relative cut there as well, otherwise Pi falls back to
        // its fixed keepRecentTokens default and small-window manual compaction
        // can have no eligible prefix before the automatic trigger is reached.
        // Read before any cut below overrides it for Pi: about how much of the
        // newest conversation a compaction keeps word for word
        // (agents.defaults.compaction.keepRecentTokens). The safeguard moves a
        // cut that keeps less back, whichever path chose it. On a small window
        // it is at most a quarter of the room after the base prompt, so the
        // kept part never crowds out what the compaction frees.
        const minimumKeptTokens = Math.min(
          settingsManager.getCompactionKeepRecentTokens(),
          Math.floor(Math.max(0, (params.tokenBudget ?? ctxInfo.tokens) - immutablePromptTokens) / 4),
        ); // secret-scan-ok -- token count
        let precomputedSummary: string | undefined;
        if (params.cacheCallCheckpoint) {
          const checkpointBranchEntries = sessionManager.getBranch();
          const firstKeptEntryIndex = checkpointBranchEntries.findIndex(
            (entry) => entry.id === params.cacheCallCheckpoint?.firstKeptEntryId,
          );
          const exactKeepRecentTokens =
            firstKeptEntryIndex >= 0
              ? estimateCompactionBranchSuffixTokens({ entries: checkpointBranchEntries, firstKeptEntryIndex })
              : 0;
          if (exactKeepRecentTokens > 0) {
            forcedFirstKeptEntryId = params.cacheCallCheckpoint.firstKeptEntryId;
            precomputedSummary = params.cacheCallCheckpoint.summary;
            log.info(
              `[compaction-policy] cacheCallCut firstKeptEntry=${forcedFirstKeptEntryId} ` +
                `piKeepRecent=${exactKeepRecentTokens}`,
            );
            // Pi prepares its own cut before the safeguard forces this one; give
            // it the same kept part so its preparation is never empty.
            settingsManager.applyOverrides({ compaction: { keepRecentTokens: exactKeepRecentTokens } }); // secret-scan-ok -- token count
          } else {
            log.warn(
              `[compaction-policy] cacheCallCut entry not on the branch; the compactor makes the summary ` +
                `firstKeptEntry=${params.cacheCallCheckpoint.firstKeptEntryId}`,
            );
          }
        }
        if (!precomputedSummary && (mechanism !== "manual" || params.force === true)) {
          const compactionBranchEntries = sessionManager.getBranch();
          const compactableTurns = collectCompactionBranchTurns(compactionBranchEntries);
          const configuredReserveTokens = settingsManager.getCompactionReserveTokens(); // secret-scan-ok
          const configuredKeepRecentTokens = settingsManager.getCompactionKeepRecentTokens(); // secret-scan-ok
          // The policy picks a CUT POINT and nothing else. It used to also
          // predict what one compactor request could carry and shrink the prefix
          // to fit, using a deliberately generous guess at an instruction block
          // it cannot see. That is gone: the compactor sizes its own work and
          // divides when it has to, so nothing out here needs to model its
          // capacity. A prefix larger than one request is now the compactor's
          // problem to solve, not the caller's to pre-empt.
          const policy = resolveCompactionPolicy({
            contextWindowTokens: params.tokenBudget ?? ctxInfo.tokens,
            configuredReserveTokens,
            configuredKeepRecentTokens,
            immutablePromptTokens,
            observedContextTokens: observedTokenCount,
            observedMeasurementTrusted: sourceTrust.trusted,
            compactableTurns,
            force: mechanism === "overflow_recovery" || params.force === true,
          });
          // On a refusal, name the turn that caused it. Diagnosing the
          // 2026-08-11 permanently-stuck thread took ~40 minutes largely
          // because the line said which budget was exceeded but never which
          // turn exceeded it.
          const newestTurn = compactableTurns.at(-1);
          const refusalDiagnostics = policy.ok
            ? ""
            : ` turns=${compactableTurns.length} newestTurnId=${newestTurn?.turnId ?? "none"}` +
              ` newestTurnTokens=${newestTurn?.tokens ?? 0}`;
          log.info(
            `[compaction-policy] mechanism=${mechanism} outcome=${policy.ok ? "compact" : policy.reason} ` +
              `contextWindow=${policy.contextWindowTokens} observedContext=${policy.observedContextTokens ?? "unknown"} ` +
              `immutablePrompt=${policy.immutablePromptTokens} immutablePromptSource=${policy.immutablePromptSource} ` +
              `immutablePromptFrom=${immutablePromptSourceKind} ` +
              `observedTrust=${sourceTrust.reason} ` +
              `compactableTranscript=${policy.compactableTranscriptTokens} ` +
              `reserveConfigured=${policy.configuredReserveTokens} reserveEffective=${policy.effectiveReserveTokens} ` +
              `keepConfigured=${policy.configuredKeepRecentTokens} keepEffective=${policy.effectiveKeepRecentTokens} ` +
              `compactablePrefix=${policy.compactablePrefixTokens} clamps=${JSON.stringify(policy.clamps)}` +
              refusalDiagnostics,
          );
          // A newest turn that will not fit is not the end of the road: it means
          // PLAYER_ONE has no cut to offer, because its cuts land on turn boundaries
          // and this turn has none that help. Pi does have one -- findCutPoint
          // splits a turn, returning turnStartIndex + isSplitTurn, and cuts only
          // at user or assistant messages so a toolCall never parts from its
          // result. Hand the decision back to it by leaving
          // forcedFirstKeptEntryId unset; the safeguard then uses pi's
          // preparation verbatim, turnPrefixMessages and all.
          //
          // This is the only mechanism a single-turn thread has. A background
          // run -- one kickoff message, then hundreds of tool calls with no
          // further external input -- is exactly one turn, so complete-turn
          // cutting can never help it and it would otherwise grow until it
          // overflowed and died.
          const canSplitNewestTurn =
            !policy.ok &&
            (policy.reason === "newest_turn_exceeds_model_window" || policy.reason === "single_turn_requires_split");
          if (!policy.ok && !canSplitNewestTurn) {
            if (durableCompactionStarted) {
              durableCompactionClosed = true;
              writeDurableCompactionStatus("skipped", undefined, policy.reason);
            }
            return {
              ok: true,
              compacted: false,
              reason: policy.reason,
            };
          }
          if (!policy.ok) {
            // Intra-turn cut. Give pi the CONFIGURED budgets rather than the
            // effective ones: the effective values are what collapsed while the
            // policy tried to make a whole-turn suffix fit (reserve fell to the
            // reply-headroom floor, keepRecent swelled to the whole turn), and
            // feeding those back would just reproduce the refusal.
            log.info(
              `[compaction-policy] intraTurnCut mechanism=${mechanism} ` +
                `reason=${policy.reason} keepRecent=${policy.configuredKeepRecentTokens} ` +
                `reserve=${policy.configuredReserveTokens}`,
            );
            settingsManager.applyOverrides({
              compaction: {
                reserveTokens: policy.configuredReserveTokens,
                keepRecentTokens: policy.configuredKeepRecentTokens,
              },
            });
          }
          if (policy.ok) {
            const firstRetainedTurn = compactableTurns[policy.cut.compactedTurns];
            if (!firstRetainedTurn) {
              if (durableCompactionStarted) {
                durableCompactionClosed = true;
                writeDurableCompactionStatus("skipped", undefined, "keep_recent_consumed_history");
              }
              return {
                ok: true,
                compacted: false,
                reason: "keep_recent_consumed_history",
              };
            }
            const exactKeepRecentTokens = estimateCompactionBranchSuffixTokens({
              entries: compactionBranchEntries,
              firstKeptEntryIndex: firstRetainedTurn.startEntryIndex,
            });
            if (exactKeepRecentTokens <= 0) {
              if (durableCompactionStarted) {
                durableCompactionClosed = true;
                writeDurableCompactionStatus("skipped", undefined, "keep_recent_consumed_history");
              }
              return {
                ok: true,
                compacted: false,
                reason: "keep_recent_consumed_history",
              };
            }
            forcedFirstKeptEntryId = firstRetainedTurn.startEntryId;
            log.info(
              `[compaction-policy] exactTurnCut throughTurn=${policy.cut.throughTurnId} ` +
                `firstKeptEntry=${forcedFirstKeptEntryId} piKeepRecent=${exactKeepRecentTokens}`,
            );
            settingsManager.applyOverrides({
              compaction: {
                reserveTokens: policy.effectiveReserveTokens,
                keepRecentTokens: exactKeepRecentTokens,
              },
            });
          }
        }

        const compactStartedAt = Date.now();
        // Resolve the model's chars/token once from tokenizer-calibration.ts for
        // the matched reductiveness pair and report figure. `tokensAfter` and
        // `fullSessionTokensBefore` keep Pi's `estimateTokens` so the sanity cut
        // and scheduler trigger comparisons stay unchanged.
        const compactionCharsPerToken = resolveCompactionCharsPerToken({ provider, id: modelId }); // secret-scan-ok -- chars-per-token ratio
        const estimateModelTokens = createModelMessageTokenEstimator(compactionCharsPerToken); // secret-scan-ok -- token estimator
        // Measure compactedCount from the original pre-limiting transcript so compaction
        // lifecycle metrics represent total reduction through the compaction pipeline.
        const messageCountCompactionInput = messageCountOriginal;
        // Estimate full session tokens BEFORE compaction (including system prompt,
        // bootstrap context, workspace files, and all history). This is needed for
        // a correct sanity check — result.tokensBefore only covers the summarizable
        // history subset, not the full session.
        let fullSessionTokensBefore = 0;
        try {
          fullSessionTokensBefore = limited.reduce((sum, msg) => sum + estimateTokens(msg), 0);
        } catch {
          // If token estimation throws on a malformed message, fall back to 0 so
          // the sanity check below becomes a no-op instead of crashing compaction.
        }
        const sourceContextMessages = readCompactionContextMessages(sessionManager);
        // `sourceTrust` was resolved above the policy call, where it gates the
        // cross-family immutable-prompt derivation; the same verdict decides
        // whether the compactor must check its own source size.
        if (!sourceTrust.trusted) {
          log.info(
            `[compaction] source untrusted (${sourceTrust.reason}); the compactor will size ` +
              `its own work. measuredOn=${headerSessionEntry?.usageModelProvider}/` +
              `${headerSessionEntry?.usageModel} compactor=${provider}/${modelId}`,
          );
        }
        const clearActiveCompactionOperationId = compactionRuntimeDeps.setActiveCompactionOperationId(
          sessionManager,
          compactionOperationId,
          {
            forcedFirstKeptEntryId,
            compactorSourceUntrusted: !sourceTrust.trusted,
            ...(precomputedSummary ? { precomputedSummary } : {}),
            keptPartMinimumTokens: minimumKeptTokens, // secret-scan-ok -- token count
          },
        );
        const result = await (async () => {
          try {
            return await compactWithSafetyTimeout(
              () => session.compact(params.customInstructions),
              compactionTimeoutMs,
              {
                abortSignal: params.abortSignal,
                onCancel: () => {
                  // The one place a compaction is cancelled from here. Record
                  // it rather than reading "cancel" back out of pi's error
                  // text, which says the same thing for a refusal.
                  compactionCancelRequested = true;
                  session.abortCompaction();
                },
              },
            );
          } finally {
            clearActiveCompactionOperationId();
          }
        })();
        const persistedCompactionProjection = readPersistedCompactionProjection({
          sessionManager,
          operationId: compactionOperationId,
          summary: result.summary,
          firstKeptEntryId: result.firstKeptEntryId,
        });
        const reductivenessMeasurement =
          sourceContextMessages && persistedCompactionProjection
            ? measureCompactionReductiveness({
                sourceContextMessages,
                replacementContextMessages: persistedCompactionProjection.contextMessages,
                replacementCheckpointMessages: persistedCompactionProjection.checkpointMessages,
                estimateTokensFn: estimateModelTokens,
              })
            : undefined;
        if (reductivenessMeasurement) {
          const reductiveness = reductivenessMeasurement.diagnostics;
          const diagnosticFields = {
            sourcePrefixTokens: /* secret-scan-ok -- token count */ reductiveness.sourcePrefixTokens,
            replacementTokens: /* secret-scan-ok -- token count */ reductiveness.replacementTokens,
            retainedSuffixTokens: /* secret-scan-ok -- token count */ reductivenessMeasurement.retainedSuffixTokens,
            sourceContextTokens: /* secret-scan-ok -- token count */ reductivenessMeasurement.sourceContextTokens,
            replacementContextTokens:
              /* secret-scan-ok -- token count */ reductivenessMeasurement.replacementContextTokens,
            minimumSavingsTokens: /* secret-scan-ok -- token count */ reductiveness.minimumSavingsTokens,
            savingsTokens: /* secret-scan-ok -- token count */ reductiveness.savingsTokens,
          };
          if (reductiveness.savingsTokens < reductiveness.minimumSavingsTokens) {
            log.warn("[compaction-reductiveness] replacement did not meet minimum savings", {
              operationId: compactionOperationId,
              ...diagnosticFields,
            });
          } else {
            log.info("[compaction-reductiveness] retained suffix cancelled", {
              operationId: compactionOperationId,
              ...diagnosticFields,
            });
          }
        } else {
          log.warn("[compaction-reductiveness] diagnostics unavailable", {
            operationId: compactionOperationId,
          });
        }
        let tokensAfter: number | undefined;
        let messageCountAfter = 0;
        let compactedCount = 0;
        const rawTranscriptTokensAfter = estimateTokenCountSafe(session.messages, estimateTokens);
        // Estimate tokens after compaction by summing token estimates for remaining messages.
        tokensAfter = estimateTokensAfterCompaction({
          messagesAfter: session.messages,
          // The measured or estimated fixed prompt, never the policy's
          // `observed - transcript`: that figure carries the transcript estimate's
          // whole error, and after a compaction it read as 518k of a 1M window in
          // use when the next request measured 63k (#82).
          immutablePromptTokens, // secret-scan-ok -- token count
          observedTokenCount,
          fullSessionTokensBefore,
          estimateTokensFn: estimateTokens,
        });
        const wholePromptTokensBefore = resolveWholePromptTokensBefore({
          observedTokenCount,
          fullSessionTokensBefore,
          immutablePromptTokens, // secret-scan-ok -- token count
          fallbackTokensBefore: result.tokensBefore,
        });
        const compactionNonReductive = Boolean(
          (reductivenessMeasurement &&
            reductivenessMeasurement.replacementContextTokens >= reductivenessMeasurement.sourceContextTokens) ||
          (rawTranscriptTokensAfter !== undefined &&
            fullSessionTokensBefore > 0 &&
            rawTranscriptTokensAfter >= fullSessionTokensBefore),
        );
        const completedStatusDetails: CompactionStatusDetails = {
          ...(params.triggerPolicy ? { triggerPolicy: params.triggerPolicy } : {}),
          ...(reductivenessMeasurement ? { reductiveness: reductivenessMeasurement.diagnostics } : {}),
          ...(precomputedSummary && params.cacheCallCheckpoint?.usage
            ? { summaryUsage: params.cacheCallCheckpoint.usage }
            : {}),
          ...(typeof tokensAfter === "number" && Number.isFinite(tokensAfter) ? { tokensAfter } : {}),
        };
        const compactionPolicySessionKey = params.sessionKey?.trim();
        if (compactionPolicySessionKey && params.sessionId) {
          const compactBoundaries = resolveCompactionBoundaries({
            cfg: params.config,
            provider,
            model: modelId,
            modelContextWindow: effectiveModel.contextWindow,
            effectiveContextWindowTokens: ctxInfo.tokens, // secret-scan-ok -- token count
            ...(ctxInfo.estimated ? { contextWindowEstimated: true } : {}),
            compactionReserveTokens: settingsManager.getCompactionReserveTokens(), // secret-scan-ok -- token count
            managedCompaction: usesStandaloneCompactor,
            ...(usesStandaloneCompactor
              ? {
                  estimatedImmutablePromptTokens: immutablePromptTokens, // secret-scan-ok -- token count
                  compactionKeepRecentTokens: settingsManager.getCompactionKeepRecentTokens(), // secret-scan-ok -- token count
                }
              : {}),
            ...(params.triggerPolicy?.compactionTriggerTokens !== undefined
              ? { compactionTriggerTokens: params.triggerPolicy.compactionTriggerTokens } // secret-scan-ok -- token count
              : {}),
            automaticCompactionEnabled: usesStandaloneCompactor
              ? true
              : (settingsManager.getCompactionEnabled?.() ?? true),
          });
          recordSessionCompactionPolicy({
            sessionKey: compactionPolicySessionKey,
            sessionId: params.sessionId,
            provider,
            model: modelId,
            contextWindowTokens: compactBoundaries.contextWindowTokens, // secret-scan-ok -- token count
            ...(compactBoundaries.contextWindowEstimated ? { contextWindowEstimated: true } : {}),
            warningBoundaryTokens: compactBoundaries.warningBoundaryTokens, // secret-scan-ok -- token count
            compactionTriggerTokens: compactBoundaries.compactionTriggerTokens, // secret-scan-ok -- token count
            ...(compactBoundaries.suppression ? { suppression: compactBoundaries.suppression } : {}),
          });
        }
        const persistedCompactionEntry =
          persistedCompactionProjection?.entry ??
          findPersistedCompactionEntry({
            sessionManager,
            operationId: compactionOperationId,
            summary: result.summary,
            firstKeptEntryId: result.firstKeptEntryId,
          });
        const reportSessionKey = canonicalSessionKeyForBroadcast(params.sessionKey?.trim());
        if (reportSessionKey && persistedCompactionEntry) {
          const startedBy = resolveCompactionStartedBy(requestOrigin(params, trigger), trigger);
          upsertCompactionReportFromEntry(
            reportSessionKey,
            persistedCompactionEntry,
            startedBy ? { startedBy } : undefined,
          );
        }
        await runPostCompactionSideEffects({
          config: params.config,
          sessionAgentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionFile: params.sessionFile,
          tokensAfter,
        });
        messageCountAfter = session.messages.length;
        compactedCount = Math.max(0, messageCountCompactionInput - messageCountAfter);
        const postMetrics = diagEnabled ? summarizeCompactionMessages(session.messages) : undefined;
        if (diagEnabled && preMetrics && postMetrics) {
          log.debug(
            `[compaction-diag] end runId=${runId} sessionKey=${params.sessionKey ?? params.sessionId} ` +
              `diagId=${diagId} trigger=${diagTrigger} mechanism=${mechanism} provider=${provider}/${modelId} ` +
              `attempt=${attempt} maxAttempts=${maxAttempts} outcome=compacted reason=none ` +
              `durationMs=${Date.now() - compactStartedAt} retrying=false ` +
              `post.messages=${postMetrics.messages} post.historyTextChars=${postMetrics.historyTextChars} ` +
              `post.toolResultChars=${postMetrics.toolResultChars} post.estTokens=${postMetrics.estTokens ?? "unknown"} ` +
              `delta.messages=${postMetrics.messages - preMetrics.messages} ` +
              `delta.historyTextChars=${postMetrics.historyTextChars - preMetrics.historyTextChars} ` +
              `delta.toolResultChars=${postMetrics.toolResultChars - preMetrics.toolResultChars} ` +
              `delta.estTokens=${typeof preMetrics.estTokens === "number" && typeof postMetrics.estTokens === "number" ? postMetrics.estTokens - preMetrics.estTokens : "unknown"}`,
          );
        }
        if (durableCompactionStarted) {
          durableCompactionClosed = true;
          writeDurableCompactionStatus(
            "completed",
            completedStatusDetails.triggerPolicy ||
              completedStatusDetails.reductiveness ||
              completedStatusDetails.tokensAfter !== undefined
              ? { details: completedStatusDetails }
              : undefined,
          );
        }
        await runAfterCompactionHooks({
          hookRunner,
          sessionId: params.sessionId,
          sessionAgentId,
          hookSessionKey,
          missingSessionKey,
          workspaceDir: effectiveWorkspace,
          messageProvider: resolvedMessageProvider,
          messageCountAfter,
          tokensAfter,
          compactedCount,
          sessionFile: params.sessionFile,
          summaryLength: typeof result.summary === "string" ? result.summary.length : undefined,
          tokensBefore: result.tokensBefore,
          firstKeptEntryId: result.firstKeptEntryId,
        });
        return {
          ok: true,
          compacted: true,
          result: {
            summary: result.summary,
            firstKeptEntryId: result.firstKeptEntryId,
            tokensBefore: wholePromptTokensBefore,
            tokensAfter,
            ...(compactionNonReductive ? { nonReductive: true } : {}),
            details: result.details,
          },
        };
      } catch (error) {
        // The terminal state comes from the OUTCOME, never from the error text:
        // pi says "Compaction cancelled" for a refusal and for a real cancel
        // alike, and the safeguard states which it was on `compaction-refusal`.
        const outcome = resolveCompactionTerminalOutcome({
          error,
          cancelRequested: params.abortSignal?.aborted === true || compactionCancelRequested,
          refusal: takeCompactionRefusal(compactionOperationId),
        });
        if (durableCompactionStarted && !durableCompactionClosed) {
          durableCompactionClosed = true;
          writeDurableCompactionStatus(outcome.state, undefined, outcome.reason);
        }
        if (outcome.state === "skipped") {
          // A compaction the compactor declined left the history intact and
          // broke nothing. It is the same answer as the other skips above, so
          // the caller prints nothing and the episode reads "skipped".
          return { ok: true, compacted: false, reason: outcome.reason };
        }
        if (outcome.state === "failed" && outcome.reason) {
          // The safeguard saw what broke and pi only said "Compaction
          // cancelled"; the person and the journal get the cause.
          throw new Error(outcome.reason, { cause: error });
        }
        throw error;
      } finally {
        takeCompactionRefusal(compactionOperationId);
        // Every exit clears it: success, refusal, failure, abort or throw. The
        // registry also expires entries, so even a path that somehow skipped
        // this self-heals rather than pinning a "compacting" indicator on an
        // idle session.
        markSessionCompacting(params.sessionKey, false, Date.now(), compactionOperationId);
        // The chat's end, for an episode this compaction announced and closed
        // with no terminal entry (one whose entries could not be written). An
        // episode the caller named is the caller's to close: a request's ends
        // with its request, and one the attempt's call signal opened at the
        // run's own edges, with the outcome.
        if (!params.operationId?.trim()) {
          closeCompactionActivity({
            sessionKey: params.sessionKey,
            episodeId: compactionOperationId,
            outcome: { completed: false, reason: "ended_without_outcome" },
          });
        }
        await flushPendingToolResultsAfterIdle({
          agent: session?.agent,
          sessionManager,
          clearPendingOnTimeout: true,
        });
        session.dispose();
        await bundleMcpRuntime?.dispose();
        await bundleLspRuntime?.dispose();
      }
    } finally {
      await sessionLock.release();
    }
  } catch (err) {
    const reason = describeUnknownError(err);
    return fail(reason);
  } finally {
    restoreSkillEnv?.();
  }
}

/**
 * Compacts a session with lane queueing (session lane + global lane).
 * Use this from outside a lane context. If already inside a lane, use
 * `compactEmbeddedPiSessionDirect` to avoid deadlocks.
 */
/**
 * The lane task run in the compaction's turn (T-1207): a lane drains its queue from whatever context drains it, so the
 * turn is entered inside the task itself, never around the enqueue.
 */
export function inCompactionTurn<T>(turn: TurnUseContext | undefined, task: () => Promise<T>): () => Promise<T> {
  return turn ? () => runInTurnUseScope(turn, task) : task;
}

export async function compactEmbeddedPiSession(
  params: CompactEmbeddedPiSessionParams,
): Promise<EmbeddedPiCompactResult> {
  const sessionLane = resolveSessionLane(params.sessionKey?.trim() || params.sessionId);
  const globalLane = resolveGlobalLane(params.lane);
  const enqueueGlobal = params.enqueue ?? ((task, opts) => enqueueCommandInLane(globalLane, task, opts));
  // What holds the lanes, for the lane snapshot (process/command-queue.ts): ids only.
  const laneSource = `compaction@${params.sessionKey ?? params.sessionId}#${(params.runId ?? params.sessionId).slice(0, 8)}`;
  const enqueueSessionAs = <T>(task: () => Promise<T>) =>
    enqueueCommandInLane(sessionLane, task, {
      source: laneSource,
      ...(params.withdrawSignal ? { signal: params.withdrawSignal } : {}),
    });
  // Read at the call, in the caller's context, and entered inside the global lane's task, as run.ts does (T-1207).
  const turn = params.turnContext ?? readHeldRunTurnUseContext(params.runId) ?? currentTurnUseScope();
  const turnAccounts = currentTurnAccounts();
  const enqueueGlobalAs = (task: () => Promise<EmbeddedPiCompactResult>) =>
    enqueueGlobal(
      inCompactionTurn(turn, () => underTurnAccounts(turnAccounts, () => compactForReader(params, task))),
      {
        source: laneSource,
        ...(params.withdrawSignal ? { signal: params.withdrawSignal } : {}),
      },
    );
  return enqueueSessionAs(() =>
    enqueueGlobalAs(async () => {
      if (params.withdrawSignal?.aborted) {
        throw new CommandLaneWithdrawnError(globalLane);
      }
      params.onStarted?.();
      const pickUnable =
        (params.provider ? providerOffFailure({ provider: params.provider, model: params.model ?? "" }) : undefined) ??
        (params.pickedAccountId && params.provider
          ? pickedAccountUnableToServe({
              store: ensureAuthProfileStore(params.agentDir ?? resolvePlayerOneCodingAgentDir(), {
                allowKeychainPrompt: false,
              }),
              pickedAccountId: params.pickedAccountId,
              provider: params.provider,
              model: params.model ?? "",
              ...(params.poolId ? { poolId: params.poolId } : {}),
              ...(params.config ? { config: params.config } : {}),
            })
          : undefined);
      if (pickUnable) {
        // Before a turn's model it ends the turn; asked for by itself, it is a compaction that wasn't made.
        if (params.trigger === "local_player_one") {
          throw pickUnable;
        }
        return { ok: false, compacted: false, reason: pickUnable.message };
      }
      const { sessionAgentId } = resolveSessionAgentIds({
        sessionKey: params.sessionKey,
        config: params.config,
      });
      await assertAgentMayRunOnArc({
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        config: params.config,
      });
      ensureRuntimePluginsLoadedForAgent({
        agentId: sessionAgentId,
        load: () =>
          ensureRuntimePluginsLoaded({
            config: params.config,
            workspaceDir: params.workspaceDir,
            allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
          }),
      });
      const contextEngine = await resolveEmbeddedContextEngineForAgent({
        agentId: sessionAgentId,
        config: params.config,
      });
      const engineCompactionOperationId =
        params.operationId?.trim() ||
        `${params.runId ?? params.sessionId}:${params.diagId?.trim() || createCompactionDiagId()}`;
      let durableEngineCompactionStarted = false;
      let durableEngineCompactionClosed = false;
      let engineDuePreCompactionPins: SessionPin[] = [];
      let engineSessionLock: Awaited<ReturnType<typeof acquireSessionWriteLock>> | undefined;
      // Resolved once for the whole compaction: the status writer runs several
      // times per operation and the key does not change under it.
      const engineBroadcastSessionKey = canonicalSessionKeyForBroadcast(params.sessionKey);
      const engineWriter = {
        transcriptPath: params.sessionFile,
        ...(engineBroadcastSessionKey ? { sessionKey: engineBroadcastSessionKey } : {}),
      };
      const writeDurableEngineCompactionStatus = (state: CompactionStatusState, reason?: string): boolean => {
        // Same rule as the direct path: the episode opens with a `requested`
        // entry whoever asked. No live signal from this path: the direct path underneath
        // a legacy engine emits it, and emitting here as well announced one
        // compaction twice.
        if (state === "running") {
          recordCompactionEdge({
            writer: engineWriter,
            sessionKey: params.sessionKey,
            runId: params.runId ?? params.sessionId,
            operationId: engineCompactionOperationId,
            state: "requested",
            trigger: params.trigger ?? "manual",
            request: { ...requestOrigin(params, params.trigger ?? "manual"), requestedAt: new Date().toISOString() },
          });
        }
        const statusResult = recordCompactionEdge({
          writer: engineWriter,
          sessionKey: params.sessionKey,
          runId: params.runId ?? params.sessionId,
          operationId: engineCompactionOperationId,
          state,
          trigger: params.trigger ?? "manual",
          ...(reason ? { reason } : {}),
          ...(state === "completed" && engineDuePreCompactionPins.length > 0
            ? { duePreCompactionPins: engineDuePreCompactionPins }
            : {}),
        });
        if (!statusResult.ok) {
          log.warn("context-engine compaction status entry not written", {
            state,
            errorMessage: statusResult.error ?? "unknown error",
          });
        }
        return statusResult.ok;
      };
      try {
        // Resolve token budget from model context window so the context engine
        // knows the compaction target.  The runner's afterTurn path passes this
        // automatically, but the /compact command path needs to compute it here.
        const ceTarget = resolveCompactionRuntimeTarget(params);
        if (!ceTarget) {
          return { ok: false, compacted: false, reason: noConnectedProviderFailure().message };
        }
        const ceProvider = ceTarget.provider;
        const ceModelId = ceTarget.modelId;
        const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
        const { model: ceModel } = await resolveModelAsync(ceProvider, ceModelId, agentDir, params.config, {
          waitForProviderList: {},
        });
        const ceCtxInfo = resolveContextWindowInfo({
          cfg: params.config,
          provider: ceProvider,
          modelId: ceModelId,
          modelContextWindow: ceModel?.contextWindow,
          defaultTokens: DEFAULT_CONTEXT_TOKENS,
        });
        // When the context engine owns compaction, its compact() implementation
        // bypasses compactEmbeddedPiSessionDirect (which fires the hooks internally).
        // Fire before_compaction / after_compaction hooks here so plugin subscribers
        // are notified regardless of which engine is active.
        const engineOwnsCompaction = contextEngine.info.ownsCompaction === true;
        if (engineOwnsCompaction) {
          engineSessionLock = await acquireSessionWriteLock({ sessionFile: params.sessionFile });
          await params.beforeSessionAccess?.();
        }
        const hookRunner = engineOwnsCompaction
          ? asCompactionHookRunner(
              resolveGenericPluginHookRunner({
                agentId: sessionAgentId,
                load: getGlobalHookRunner,
              }),
            )
          : null;
        const hookSessionKey = params.sessionKey?.trim() || params.sessionId;
        const resolvedMessageProvider = params.messageChannel ?? params.messageProvider;
        const hookCtx = {
          sessionId: params.sessionId,
          agentId: sessionAgentId,
          sessionKey: hookSessionKey,
          workspaceDir: resolveUserPath(params.workspaceDir),
          messageProvider: resolvedMessageProvider,
        };
        if (engineOwnsCompaction) {
          if (params.sessionKey) {
            const engineEntry = getSessionEntry(
              resolveStorePath(params.config?.session?.store, { agentId: sessionAgentId }),
              params.sessionKey,
            );
            const enginePins = readTriggeredPins(engineEntry, "pre-compaction");
            if (enginePins.length > 0) {
              const engineRequestSource = requestOrigin(params, params.trigger ?? "manual").requestSource;
              let engineBranchEntries: readonly unknown[] = [];
              if (engineRequestSource === "auto") {
                try {
                  const { manager } = await openSessionManagerOffLoop(params.sessionFile, "compaction:due-pins-check");
                  engineBranchEntries = typeof manager.getBranch === "function" ? manager.getBranch() : [];
                } catch {
                  // Unreadable transcript treats all active pre-compaction pins as unreminded.
                }
              }
              engineDuePreCompactionPins = selectDuePreCompactionPinsForCompletedNotice({
                pins: enginePins,
                requestSource: engineRequestSource,
                branchEntries: engineBranchEntries,
                confirmedPins: params.confirmedPins,
              });
            }
          }
          durableEngineCompactionStarted = writeDurableEngineCompactionStatus("running");
        }
        // Engine-owned compaction doesn't load the transcript at this level, so
        // message counts are unavailable.  We pass sessionFile so hook subscribers
        // can read the transcript themselves if they need exact counts.
        if (hookRunner?.hasHooks?.("before_compaction") && hookRunner.runBeforeCompaction) {
          try {
            await hookRunner.runBeforeCompaction(
              {
                messageCount: -1,
                sessionFile: params.sessionFile,
              },
              hookCtx,
            );
          } catch (err) {
            log.warn("before_compaction hook failed", {
              errorMessage: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const result = await contextEngine.compact({
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionFile: params.sessionFile,
          tokenBudget: ceCtxInfo.tokens,
          currentTokenCount: params.currentTokenCount,
          customInstructions: params.customInstructions,
          force: params.force ?? params.trigger === "manual",
          runtimeContext: params as Record<string, unknown>,
        });
        if (result.ok && result.compacted) {
          await runContextEngineMaintenance({
            contextEngine,
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            sessionFile: params.sessionFile,
            reason: "compaction",
            runtimeContext: params as Record<string, unknown>,
          });
        }
        if (engineOwnsCompaction && result.ok && result.compacted) {
          await runPostCompactionSideEffects({
            config: params.config,
            sessionAgentId,
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            sessionFile: params.sessionFile,
            tokensAfter: result.result?.tokensAfter,
          });
        }
        if (durableEngineCompactionStarted) {
          durableEngineCompactionClosed = true;
          const terminalState = params.abortSignal?.aborted
            ? "cancelled"
            : result.ok && result.compacted
              ? "completed"
              : result.ok
                ? "skipped"
                : "failed";
          writeDurableEngineCompactionStatus(terminalState, terminalState === "skipped" ? result.reason : undefined);
        }
        if (
          result.ok &&
          result.compacted &&
          hookRunner?.hasHooks?.("after_compaction") &&
          hookRunner.runAfterCompaction
        ) {
          try {
            await hookRunner.runAfterCompaction(
              {
                messageCount: -1,
                compactedCount: -1,
                tokenCount: result.result?.tokensAfter,
                sessionFile: params.sessionFile,
              },
              hookCtx,
            );
          } catch (err) {
            log.warn("after_compaction hook failed", {
              errorMessage: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return {
          ok: result.ok,
          compacted: result.compacted,
          reason: result.reason,
          result: result.result
            ? {
                summary: result.result.summary ?? "",
                firstKeptEntryId: result.result.firstKeptEntryId ?? "",
                tokensBefore: result.result.tokensBefore,
                tokensAfter: result.result.tokensAfter,
                ...(result.result.nonReductive ? { nonReductive: true } : {}),
                details: result.result.details,
              }
            : undefined,
        };
      } catch (error) {
        if (durableEngineCompactionStarted && !durableEngineCompactionClosed) {
          durableEngineCompactionClosed = true;
          writeDurableEngineCompactionStatus(params.abortSignal?.aborted ? "cancelled" : "failed");
        }
        throw error;
      } finally {
        await engineSessionLock?.release();
        await contextEngine.dispose?.();
      }
    }),
  );
}

export const __testing = {
  setActiveCompactionOperationIdForTest(next?: typeof setActiveCompactionOperationId): void {
    compactionRuntimeDeps.setActiveCompactionOperationId = next ?? setActiveCompactionOperationId;
  },
  hasRealConversationContent,
  hasMeaningfulConversationContent,
  containsRealConversationMessages,
  createModelMessageTokenEstimator,
  estimateTokensAfterCompaction,
  resolveCompactionImmutablePromptTokens,
  resolveWholePromptTokensBefore,
  readPersistedCompactionProjection,
  measureCompactionReductiveness,
  resolveCompactionSystemPrompt,
  buildBeforeCompactionHookMetrics,
  runBeforeCompactionHooks,
  runAfterCompactionHooks,
  runPostCompactionSideEffects,
  syncPostCompactionSessionUsage,
} as const;
