import fs from "node:fs/promises";
import os from "node:os";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import {
  SessionManager,
  buildSessionContext,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent/core/session-manager";
import { resolveSentryPrompt } from "../../auto-reply/sentry.js";
import type { ReasoningLevel, ThinkLevel } from "../../auto-reply/thinking.js";
import { resolveChannelCapabilities } from "../../config/channel-capabilities.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  getSessionEntry,
  invalidateSessionTokenUsage,
  mutateSessionStoreEntry,
  resolveStorePath,
} from "../../config/sessions.js";
import type { ModelCompatConfig } from "../../config/types.models.js";
import { assertEngramExecutionAdmission } from "../../engram/admission.js";
import {
  resolveEngramPromptBuildResult,
  type EngramPromptBuildResolution,
} from "../../engram/prompt-boundary.js";
import {
  clampEngramTools,
  ensureRuntimePluginsLoadedForAgent,
  isEngramAgentId,
  resolveGenericPluginHookRunner,
} from "../../engram/runtime-policy.js";
import { createInternalHookEvent, triggerInternalHook } from "../../hooks/internal-hooks.js";
import { getMachineDisplayName } from "../../infra/machine-name.js";
import { generateSecureToken } from "../../infra/secure-random.js";
import { getMemorySearchManager } from "../../memory/index.js";
import { resolveSignalReactionLevel } from "../../plugin-sdk/signal.js";
import {
  resolveTelegramInlineButtonsScope,
  resolveTelegramReactionLevel,
} from "../../plugin-sdk/telegram.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { prepareProviderRuntimeAuth } from "../../plugins/provider-runtime.js";
import { type enqueueCommand, enqueueCommandInLane } from "../../process/command-queue.js";
import { isCronSessionKey, isSubagentSessionKey } from "../../routing/session-key.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { buildTtsSystemPromptHint } from "../../tts/tts.js";
import { resolveUserPath } from "../../utils.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { isReasoningTagProvider } from "../../utils/provider-utils.js";
import { resolveOpenClawAgentDir } from "../agent-paths.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "../agent-scope.js";
import type { ExecElevatedDefaults } from "../bash-tools.js";
import { makeBootstrapWarn, resolveBootstrapContextForRun } from "../bootstrap-files.js";
import { listChannelSupportedActions, resolveChannelMessageToolHints } from "../channel-tools.js";
import { MINIMUM_COMPACTION_SAVINGS_TOKENS } from "../compaction-boundaries.js";
import { resolveCompactionPolicy, type CompactionMechanism } from "../compaction-policy.js";
import {
  hasMeaningfulConversationContent,
  isRealConversationMessage,
} from "../compaction-real-conversation.js";
import {
  appendCompactionReport,
  type AppendCompactionReportFailureReason,
  type AppendCompactionReportResult,
} from "../compaction-report.js";
import {
  appendCompactionStatusToLiveSession,
  appendCompactionStatusToTranscript,
  type CompactionStatusCompletedDiagnostics,
  type CompactionStatusDetails,
  type CompactionStatusReductivenessDiagnostics,
  type CompactionStatusState,
  type CompactionStatusTriggerPolicyDiagnostics,
} from "../compaction-status.js";
import {
  collectCompactionBranchTurns,
  estimateCompactionBranchSuffixTokens,
} from "../compaction-turn-cut.js";
import { resolveContextWindowInfo } from "../context-window-guard.js";
import { ensureCustomApiRegistered } from "../custom-api-registry.js";
import { formatUserTime, resolveUserTimeFormat, resolveUserTimezone } from "../date-time.js";
import { DEFAULT_CONTEXT_TOKENS, DEFAULT_MODEL, DEFAULT_PROVIDER } from "../defaults.js";
import { resolveMemorySearchConfig } from "../memory-search.js";
import {
  applyLocalNoAuthHeaderOverride,
  getApiKeyForModel,
  resolveModelAuthMode,
} from "../model-auth.js";
import { supportsModelTools } from "../model-tool-support.js";
import { ensureOpenClawModelsJson } from "../models-config.js";
import { createConfiguredOllamaStreamFn } from "../ollama-stream.js";
import { resolveOwnerDisplaySetting } from "../owner-display.js";
import { createHeadlessAgentSession } from "../pi-agent-session.runtime.js";
import { createBundleLspToolRuntime } from "../pi-bundle-lsp-runtime.js";
import { createBundleMcpToolRuntime } from "../pi-bundle-mcp-tools.js";
import {
  ensureSessionHeader,
  validateAnthropicTurns,
  validateGeminiTurns,
} from "../pi-embedded-helpers.js";
import {
  getCompactionSafeguardRuntime,
  setActiveCompactionOperationId,
  takeCompactionReportHandoff,
  type CompactionReportHandoff,
} from "../pi-extensions/compaction-safeguard-runtime.js";
import {
  ensureRuntimeAuthForModel,
  installRuntimeApiKeyResolver,
  type AuthProfilesCredentialStore,
  type DiscoveredModelRegistry,
} from "../pi-model-discovery.js";
import { createPreparedEmbeddedPiSettingsManager } from "../pi-project-settings.js";
import { isEasyManagedCompactionMode } from "../pi-settings.js";
import { installToolResultErrorAlignment } from "../pi-tool-result-error.js";
import { createOpenClawCodingTools } from "../pi-tools.js";
import { ensureRuntimePluginsLoaded } from "../runtime-plugins.js";
import { resolveSandboxContext } from "../sandbox.js";
import { repairSessionFileIfNeeded } from "../session-file-repair.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { sanitizeToolUseResultPairing } from "../session-transcript-repair.js";
import {
  acquireSessionWriteLock,
  resolveSessionLockMaxHoldFromTimeout,
} from "../session-write-lock.js";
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
import { resolveCompactionRuntimeTarget } from "./compaction-runtime-target.js";
import {
  compactWithSafetyTimeout,
  resolveCompactionTimeoutMs,
} from "./compaction-safety-timeout.js";
import { runContextEngineMaintenance } from "./context-engine-maintenance.js";
import { resolveEmbeddedContextEngineForAgent } from "./context-engine-policy.js";
import {
  assertEngramSessionIsolation,
  createEmbeddedResourceLoader,
} from "./engram-resource-loader.js";
import { buildEmbeddedExtensionFactories } from "./extensions.js";
import {
  logToolSchemasForGoogle,
  sanitizeSessionHistory,
  sanitizeToolsForGoogle,
} from "./google.js";
import { getDmHistoryLimitFromSessionKey, limitHistoryTurns } from "./history.js";
import { resolveGlobalLane, resolveSessionLane } from "./lanes.js";
import { log } from "./logger.js";
import { buildEmbeddedMessageActionDiscoveryInput } from "./message-action-discovery-input.js";
import { buildModelAliasLines, resolveModelAsync } from "./model.js";
import { resolveOrdinaryAgentPromptResources } from "./prompt-resource-policy.js";
import { buildEmbeddedSandboxInfo } from "./sandbox-info.js";
import { prewarmSessionFile, trackSessionManagerAccess } from "./session-manager-cache.js";
import { resolveEmbeddedRunSkillEntries } from "./skills-runtime.js";
import {
  applySystemPromptOverrideToSession,
  buildEmbeddedSystemPrompt,
  createSystemPromptOverride,
} from "./system-prompt.js";
import { splitSdkTools } from "./tool-split.js";
import type { EmbeddedPiCompactResult } from "./types.js";
import { describeUnknownError, mapThinkingLevel } from "./utils.js";
import { flushPendingToolResultsAfterIdle } from "./wait-for-idle-before-flush.js";

const compactionRuntimeDeps = {
  appendCompactionReport,
  getCompactionSafeguardRuntime,
  setActiveCompactionOperationId,
  takeCompactionReportHandoff,
};

type CompactionReportPersistenceFailureReason =
  | AppendCompactionReportFailureReason
  | "compaction_entry_read_failed"
  | "handoff_read_failed"
  | "missing_compaction_entry"
  | "missing_handoff"
  | "handoff_operation_mismatch"
  | "operation_mismatch"
  | "reportless_handoff"
  | "result_details_mismatch";

type CompactionReportPersistenceOutcome =
  | {
      applicable: false;
      persisted: false;
      status: "not_applicable";
    }
  | {
      applicable: true;
      persisted: true;
      status: Extract<AppendCompactionReportResult, { ok: true }>["status"];
      reportEntryId: string;
      compactionEntryId: string;
      indexed: boolean;
      coveredRange: CompactionReportHandoff["coveredRange"];
    }
  | {
      applicable: true;
      persisted: false;
      status: "reportless";
      reason: CompactionReportPersistenceFailureReason;
      coveredRange?: CompactionReportHandoff["coveredRange"];
    };

type CompactionReportPersistenceDeps = Pick<
  typeof compactionRuntimeDeps,
  "appendCompactionReport" | "takeCompactionReportHandoff"
>;

function hasOwnProperty(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function hasExactCompactionCoveredRange(
  value: unknown,
  expected: CompactionReportHandoff["coveredRange"],
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const range = value as Record<string, unknown>;
  if (
    range.firstEntryId !== expected.firstEntryId ||
    range.lastEntryId !== expected.lastEntryId ||
    range.fromTs !== expected.fromTs ||
    range.toTs !== expected.toTs
  ) {
    return false;
  }

  for (const key of ["firstTurnNo", "lastTurnNo"] as const) {
    const valueHasKey = hasOwnProperty(range, key);
    const expectedHasKey = hasOwnProperty(expected, key);
    if (valueHasKey !== expectedHasKey || (valueHasKey && range[key] !== expected[key])) {
      return false;
    }
  }
  return true;
}

function compactionResultDetailsMatchHandoff(params: {
  details: unknown;
  operationId: string;
  handoff: CompactionReportHandoff;
}): boolean {
  const details = params.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return false;
  }
  const candidate = details as { operationId?: unknown; coveredRange?: unknown };
  return (
    candidate.operationId === params.operationId &&
    hasExactCompactionCoveredRange(candidate.coveredRange, params.handoff.coveredRange)
  );
}

function readCompactionEntryIdentity(entry: unknown):
  | {
      entryId: string;
      operationId: string | undefined;
    }
  | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const candidate = entry as { id?: unknown; type?: unknown; details?: unknown };
  if (candidate.type !== "compaction" || typeof candidate.id !== "string" || !candidate.id) {
    return undefined;
  }
  const details = candidate.details;
  const operationId =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as { operationId?: unknown }).operationId
      : undefined;
  return {
    entryId: candidate.id,
    operationId: typeof operationId === "string" && operationId ? operationId : undefined,
  };
}

function resolveCompactionEntryIdentity(
  sessionManager: SessionManager,
  operationId: string,
): {
  identity?: { entryId: string; operationId: string | undefined };
  failureReason?: "missing_compaction_entry" | "operation_mismatch";
} {
  const leafIdentity = readCompactionEntryIdentity(sessionManager.getLeafEntry());
  if (leafIdentity?.operationId === operationId) {
    return { identity: leafIdentity };
  }

  const branch = sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const identity = readCompactionEntryIdentity(branch[index]);
    if (identity?.operationId === operationId) {
      return { identity };
    }
  }
  return {
    failureReason: leafIdentity ? "operation_mismatch" : "missing_compaction_entry",
  };
}

function persistCompletedCompactionReport(
  params: {
    sessionManager: SessionManager;
    sessionKey: string;
    operationId: string;
    reportsApplicable: boolean;
    details: unknown;
  },
  deps: CompactionReportPersistenceDeps = compactionRuntimeDeps,
): CompactionReportPersistenceOutcome {
  if (!params.reportsApplicable) {
    return { applicable: false, persisted: false, status: "not_applicable" };
  }

  let entryResolution: ReturnType<typeof resolveCompactionEntryIdentity> | undefined;
  let entryReadFailed = false;
  try {
    entryResolution = resolveCompactionEntryIdentity(params.sessionManager, params.operationId);
  } catch {
    entryReadFailed = true;
  }

  let handoff: CompactionReportHandoff | null;
  try {
    handoff = deps.takeCompactionReportHandoff(params.sessionManager, params.operationId);
  } catch {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: "handoff_read_failed",
    };
  }

  if (entryReadFailed) {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: "compaction_entry_read_failed",
      ...(handoff ? { coveredRange: handoff.coveredRange } : {}),
    };
  }
  const entryIdentity = entryResolution?.identity;
  if (!entryIdentity) {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: entryResolution?.failureReason ?? "missing_compaction_entry",
      ...(handoff ? { coveredRange: handoff.coveredRange } : {}),
    };
  }
  if (!handoff) {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: "missing_handoff",
    };
  }
  if (handoff.operationId !== params.operationId) {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: "handoff_operation_mismatch",
      coveredRange: handoff.coveredRange,
    };
  }
  if (
    !compactionResultDetailsMatchHandoff({
      details: params.details,
      operationId: params.operationId,
      handoff,
    })
  ) {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: "result_details_mismatch",
      coveredRange: handoff.coveredRange,
    };
  }
  if (handoff.reportStatus !== "valid" || !handoff.report?.trim()) {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: "reportless_handoff",
      coveredRange: handoff.coveredRange,
    };
  }

  let appendResult: AppendCompactionReportResult;
  try {
    appendResult = deps.appendCompactionReport({
      sessionManager: params.sessionManager,
      sessionKey: params.sessionKey,
      operationId: params.operationId,
      compactionEntryId: entryIdentity.entryId,
      coveredRange: handoff.coveredRange,
      report: handoff.report,
    });
  } catch {
    appendResult = { ok: false, status: "reportless", reason: "append_failed" };
  }
  if (!appendResult.ok) {
    return {
      applicable: true,
      persisted: false,
      status: "reportless",
      reason: appendResult.reason,
      coveredRange: handoff.coveredRange,
    };
  }
  return {
    applicable: true,
    persisted: true,
    status: appendResult.status,
    reportEntryId: appendResult.reportEntryId,
    compactionEntryId: entryIdentity.entryId,
    indexed: appendResult.indexed,
    coveredRange: handoff.coveredRange,
  };
}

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

function readPersistedCompactionProjection(params: {
  sessionManager: Pick<SessionManager, "getBranch" | "getEntries">;
  operationId: string;
  summary: string;
  firstKeptEntryId: string;
}):
  | {
      contextMessages: AgentMessage[];
      checkpointMessages: AgentMessage[];
    }
  | undefined {
  try {
    const branch = params.sessionManager.getBranch();
    let compactionEntry = branch.findLast((entry) => {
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
    compactionEntry ??= branch.findLast(
      (entry) =>
        entry.type === "compaction" &&
        entry.summary === params.summary &&
        entry.firstKeptEntryId === params.firstKeptEntryId,
    );
    if (!compactionEntry) {
      return undefined;
    }
    const checkpointMessages = sessionEntryToContextMessages(compactionEntry);
    if (checkpointMessages.length === 0) {
      return undefined;
    }
    const entries = params.sessionManager.getEntries();
    return {
      contextMessages: buildSessionContext(entries, compactionEntry.id).messages,
      checkpointMessages,
    };
  } catch {
    return undefined;
  }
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
  if (
    sourceContextTokens === undefined ||
    replacementContextTokens === undefined ||
    replacementTokens === undefined
  ) {
    return undefined;
  }

  const retainedSuffixTokens =
    /* secret-scan-ok -- token count */ replacementContextTokens - replacementTokens;
  const savingsTokens =
    /* secret-scan-ok -- token count */ sourceContextTokens - replacementContextTokens;
  const sourcePrefixTokens =
    /* secret-scan-ok -- token count */ sourceContextTokens - retainedSuffixTokens;
  if (
    retainedSuffixTokens < 0 ||
    sourcePrefixTokens < 0 ||
    sourcePrefixTokens - replacementTokens !== savingsTokens
  ) {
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

function buildCompactionReportStatusDiagnostics(
  outcome: CompactionReportPersistenceOutcome,
  details?: CompactionStatusDetails,
): CompactionStatusCompletedDiagnostics | undefined {
  const completedDetails =
    details?.triggerPolicy || details?.reductiveness ? { details } : undefined;
  if (!outcome.applicable) {
    return completedDetails;
  }
  if (!outcome.persisted) {
    return {
      reportStatus: "reportless",
      reportFailureReason: outcome.reason,
      ...completedDetails,
    };
  }
  return {
    reportStatus: "persisted",
    reportWriteStatus: outcome.status,
    reportEntryId: outcome.reportEntryId,
    reportIndexed: outcome.indexed,
    ...completedDetails,
  };
}

async function runCompletedCompactionReportSequence(params: {
  persistReport: () => CompactionReportPersistenceOutcome;
  runAfterReport: (outcome: CompactionReportPersistenceOutcome) => Promise<void>;
  appendCompletedStatus: (outcome: CompactionReportPersistenceOutcome) => void;
}): Promise<CompactionReportPersistenceOutcome> {
  const outcome = params.persistReport();
  await params.runAfterReport(outcome);
  params.appendCompletedStatus(outcome);
  return outcome;
}

export type CompactEmbeddedPiSessionParams = {
  sessionId: string;
  runId?: string;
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
  sessionFile: string;
  /** Optional caller-observed live prompt tokens used for compaction diagnostics. */
  currentTokenCount?: number;
  workspaceDir: string;
  agentDir?: string;
  config?: OpenClawConfig;
  skillsSnapshot?: SkillSnapshot;
  provider?: string;
  model?: string;
  thinkLevel?: ThinkLevel;
  reasoningLevel?: ReasoningLevel;
  bashElevated?: ExecElevatedDefaults;
  customInstructions?: string;
  tokenBudget?: number;
  force?: boolean;
  trigger?: "local_easy" | "manual" | "overflow" | "overflow_recovery";
  triggerPolicy?: CompactionStatusTriggerPolicyDiagnostics;
  diagId?: string;
  attempt?: number;
  maxAttempts?: number;
  lane?: string;
  enqueue?: typeof enqueueCommand;
  extraSystemPrompt?: string;
  ownerNumbers?: string[];
  abortSignal?: AbortSignal;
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

function hasRealConversationContent(
  msg: AgentMessage,
  messages: AgentMessage[],
  index: number,
): boolean {
  return isRealConversationMessage(msg, messages, index);
}

function createCompactionDiagId(): string {
  return `cmp-${Date.now().toString(36)}-${generateSecureToken(4)}`;
}

function normalizeObservedTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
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
    (msg as { toolName?: unknown }).toolName ??
    (msg as { name?: unknown }).name ??
    (msg as { tool?: unknown }).tool;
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
  if (
    text.includes("400") ||
    text.includes("401") ||
    text.includes("403") ||
    text.includes("429")
  ) {
    return "provider_error_4xx";
  }
  if (
    text.includes("500") ||
    text.includes("502") ||
    text.includes("503") ||
    text.includes("504")
  ) {
    return "provider_error_5xx";
  }
  return "unknown";
}

function resolvePostCompactionIndexSyncMode(config?: OpenClawConfig): "off" | "async" | "await" {
  const mode = config?.agents?.defaults?.compaction?.postIndexSync;
  if (mode === "off" || mode === "async" || mode === "await") {
    return mode;
  }
  return "async";
}

async function runPostCompactionSessionMemorySync(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  sessionFile: string;
}): Promise<void> {
  if (!params.config) {
    return;
  }
  try {
    const sessionFile = params.sessionFile.trim();
    if (!sessionFile) {
      return;
    }
    const agentId = resolveSessionAgentId({
      sessionKey: params.sessionKey,
      config: params.config,
    });
    const resolvedMemory = resolveMemorySearchConfig(params.config, agentId);
    if (!resolvedMemory || !resolvedMemory.sources.includes("sessions")) {
      return;
    }
    if (!resolvedMemory.sync.sessions.postCompactionForce) {
      return;
    }
    const { manager } = await getMemorySearchManager({
      cfg: params.config,
      agentId,
    });
    if (!manager?.sync) {
      return;
    }
    const syncTask = manager.sync({
      reason: "post-compaction",
      sessionFiles: [sessionFile],
    });
    await syncTask;
  } catch (err) {
    log.warn(`memory sync skipped (post-compaction): ${String(err)}`);
  }
}

function syncPostCompactionSessionMemory(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  sessionFile: string;
  mode: "off" | "async" | "await";
}): Promise<void> {
  if (params.mode === "off" || !params.config) {
    return Promise.resolve();
  }

  const syncTask = runPostCompactionSessionMemorySync({
    config: params.config,
    sessionKey: params.sessionKey,
    sessionFile: params.sessionFile,
  });
  if (params.mode === "await") {
    return syncTask;
  }
  void syncTask;
  return Promise.resolve();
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
  if (!sessionKey) return;
  const measuredTokens =
    typeof params.tokensAfter === "number" &&
    Number.isFinite(params.tokensAfter) &&
    params.tokensAfter >= 0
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
  config?: OpenClawConfig;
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
  emitSessionTranscriptUpdate(sessionFile);
  await syncPostCompactionSessionMemory({
    config: params.config,
    sessionKey: params.sessionKey,
    sessionFile,
    mode: resolvePostCompactionIndexSyncMode(params.config),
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
      params.observedTokenCount ??
      estimateTokenCountSafe(params.currentMessages, params.estimateTokensFn),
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
  return messages.some((message, index, allMessages) =>
    hasRealConversationContent(message, allMessages, index),
  );
}

function resolveCompactionSystemPrompt(params: {
  engramPromptBuild: EngramPromptBuildResolution | null;
  buildOrdinary: () => string;
}): string {
  return params.engramPromptBuild?.systemPrompt ?? params.buildOrdinary();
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
    tokensAfter >
      (params.observedTokenCount !== undefined ? sanityCheckBaseline : sanityCheckBaseline * 1.1)
  ) {
    return undefined;
  }
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    tokensAfter + Math.max(0, Math.floor(params.immutablePromptTokens ?? 0)),
  );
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
    isEasyManagedCompactionMode(params.config?.agents?.defaults?.compaction?.mode);
  assertEngramExecutionAdmission({
    agentId: headerAgentId,
    sessionKey: params.sessionKey,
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
  const { provider, modelId, authProfileId } = resolveCompactionRuntimeTarget(params);
  const fail = (reason: string): EmbeddedPiCompactResult => {
    log.warn(
      `[compaction-diag] end runId=${runId} sessionKey=${params.sessionKey ?? params.sessionId} ` +
        `diagId=${diagId} trigger=${trigger} mechanism=${mechanism} provider=${provider}/${modelId} ` +
        `attempt=${attempt} maxAttempts=${maxAttempts} outcome=failed reason=${classifyCompactionReason(reason)} ` +
        `durationMs=${Date.now() - startedAt}`,
    );
    return {
      ok: false,
      compacted: false,
      reason,
    };
  };
  const agentDir = params.agentDir ?? resolveOpenClawAgentDir();
  await ensureOpenClawModelsJson(params.config, agentDir);
  const { model, error, authStorage, modelRegistry } = await resolveModelAsync(
    provider,
    modelId,
    agentDir,
    params.config,
  );
  if (!model) {
    const reason = error ?? `Unknown model: ${provider}/${modelId}`;
    return fail(reason);
  }
  let runtimeModel = model;
  let apiKeyInfo: Awaited<ReturnType<typeof getApiKeyForModel>> | null = null;
  try {
    apiKeyInfo = await getApiKeyForModel({
      model: runtimeModel,
      cfg: params.config,
      profileId: authProfileId,
      agentDir,
    });

    if (!apiKeyInfo.apiKey) {
      if (apiKeyInfo.mode !== "aws-sdk") {
        throw new Error(
          `No API key resolved for provider "${runtimeModel.provider}" (auth mode: ${apiKeyInfo.mode}).`,
        );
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
    ? getSessionEntry(
        resolveStorePath(params.config?.session?.store, { agentId: headerAgentId }),
        params.sessionKey,
      )
    : undefined;
  await ensureSessionHeader({
    sessionFile: params.sessionFile,
    sessionId: params.sessionId,
    cwd: effectiveWorkspace,
    easySessionVersion:
      headerSessionEntry?.sessionId === params.sessionId
        ? headerSessionEntry.easySessionVersion
        : undefined,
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
      defaultTokens: DEFAULT_CONTEXT_TOKENS,
    });
    const effectiveModel = applyLocalNoAuthHeaderOverride(
      ctxInfo.tokens < (runtimeModel.contextWindow ?? Infinity)
        ? { ...runtimeModel, contextWindow: ctxInfo.tokens }
        : runtimeModel,
      apiKeyInfo,
    );

    const runAbortController = new AbortController();
    const toolsRaw = usesStandaloneCompactor
      ? []
      : createOpenClawCodingTools({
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
    const bundleMcpRuntime =
      toolsEnabled && !isEngramAgentId(headerAgentId)
        ? await createBundleMcpToolRuntime({
            workspaceDir: effectiveWorkspace,
            agentId: headerAgentId,
            cfg: params.config,
            reservedToolNames: tools.map((tool) => tool.name),
          })
        : undefined;
    const bundleLspRuntime =
      toolsEnabled && !isEngramAgentId(headerAgentId)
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
        if (
          !runtimeCapabilities.some((cap) => String(cap).trim().toLowerCase() === "inlinebuttons")
        ) {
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
      isSubagentSessionKey(params.sessionKey) || isCronSessionKey(params.sessionKey)
        ? "minimal"
        : "full";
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
              sessionLoadedToolNames:
                (headerSessionEntry as { loadedTools?: string[] } | undefined)?.loadedTools ?? [],
              modelAliasLines: buildModelAliasLines(params.config),
              userTimezone,
              userTime,
              userTimeFormat,
              contextFiles,
              memoryCitationsMode: params.config?.memory?.citations,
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
      await repairSessionFileIfNeeded({
        sessionFile: params.sessionFile,
        warn: (message) => log.warn(message),
      });
      await prewarmSessionFile(params.sessionFile);
      const transcriptPolicy = resolveTranscriptPolicy({
        modelApi: model.api,
        provider,
        modelId,
      });
      const sessionManager = guardSessionManager(SessionManager.open(params.sessionFile), {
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
      await ensureRuntimeAuthForModel(modelRegistry as DiscoveredModelRegistry, effectiveModel);

      const { session } = await createHeadlessAgentSession({
        cwd: effectiveWorkspace,
        agentDir,
        // pi 0.8x: createAgentSession takes the composed ModelRuntime instead
        // of authStorage/modelRegistry; the discovered registry carries it.
        modelRuntime: (modelRegistry as DiscoveredModelRegistry).modelRuntime,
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
      // The isolated compactor is a separate provider call, so it must carry
      // the same out-of-band test identity as the ordinary embedded run.
      session.agent.streamFunction = createTestHarnessContextWrapper(session.agent.streamFunction, {
        sessionKey: params.sessionKey,
        runId,
      });
      installToolResultErrorAlignment(session.agent);
      // pi 0.82: per-call api keys reach a custom streamFunction only through
      // the agent's getApiKey callback; wire it to the credential store the
      // runtime keys are injected into.
      installRuntimeApiKeyResolver(session.agent, authStorage as AuthProfilesCredentialStore);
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

      const compactionOperationId = `${runId}:${diagId}`;
      let durableCompactionStarted = false;
      let durableCompactionClosed = false;
      const writeDurableCompactionStatus = (
        state: CompactionStatusState,
        report?: CompactionStatusCompletedDiagnostics,
        reason?: string,
      ): boolean => {
        const statusResult = appendCompactionStatusToLiveSession({
          sessionManager,
          agent: session.agent,
          operationId: compactionOperationId,
          state,
          runId,
          trigger,
          ...(reason ? { reason } : {}),
          ...(report ? { report } : {}),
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
          config: params.config,
          sessionManager,
          sessionId: params.sessionId,
          policy: transcriptPolicy,
        });
        const validatedGemini = transcriptPolicy.validateGeminiTurns
          ? validateGeminiTurns(prior)
          : prior;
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
        const observedTokenCount = normalizeObservedTokenCount(params.currentTokenCount);
        const beforeHookMetrics = buildBeforeCompactionHookMetrics({
          originalMessages,
          currentMessages: session.messages,
          observedTokenCount,
          estimateTokensFn: estimateTokens,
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
              `diagId=${diagId} trigger=${trigger} mechanism=${mechanism} provider=${provider}/${modelId} ` +
              `attempt=${attempt} maxAttempts=${maxAttempts} ` +
              `pre.messages=${preMetrics.messages} pre.historyTextChars=${preMetrics.historyTextChars} ` +
              `pre.toolResultChars=${preMetrics.toolResultChars} pre.estTokens=${preMetrics.estTokens ?? "unknown"}`,
          );
          log.debug(
            `[compaction-diag] contributors diagId=${diagId} top=${JSON.stringify(preMetrics.contributors)}`,
          );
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
        const immutablePromptTokens = Math.min(
          Number.MAX_SAFE_INTEGER,
          Buffer.byteLength(systemPromptOverride(), "utf8"),
        );
        let effectiveImmutablePromptTokens = immutablePromptTokens;
        // The public /compact path reaches this function with force=true. Apply
        // Easy's model-relative cut there as well, otherwise Pi falls back to
        // its fixed keepRecentTokens default and small-window manual compaction
        // can have no eligible prefix before the automatic trigger is reached.
        if (mechanism !== "manual" || params.force === true) {
          const compactionBranchEntries = sessionManager.getBranch();
          const compactableTurns = collectCompactionBranchTurns(compactionBranchEntries);
          const configuredReserveTokens = settingsManager.getCompactionReserveTokens(); // secret-scan-ok
          const configuredKeepRecentTokens = settingsManager.getCompactionKeepRecentTokens(); // secret-scan-ok
          const policy = resolveCompactionPolicy({
            contextWindowTokens: params.tokenBudget ?? ctxInfo.tokens,
            configuredReserveTokens,
            configuredKeepRecentTokens,
            immutablePromptTokens,
            observedContextTokens: observedTokenCount,
            compactableTurns,
            force: mechanism === "overflow_recovery" || params.force === true,
          });
          log.info(
            `[compaction-policy] mechanism=${mechanism} outcome=${policy.ok ? "compact" : policy.reason} ` +
              `contextWindow=${policy.contextWindowTokens} observedContext=${policy.observedContextTokens ?? "unknown"} ` +
              `immutablePrompt=${policy.immutablePromptTokens} immutablePromptSource=${policy.immutablePromptSource} ` +
              `compactableTranscript=${policy.compactableTranscriptTokens} ` +
              `reserveConfigured=${policy.configuredReserveTokens} reserveEffective=${policy.effectiveReserveTokens} ` +
              `keepConfigured=${policy.configuredKeepRecentTokens} keepEffective=${policy.effectiveKeepRecentTokens} ` +
              `compactablePrefix=${policy.compactablePrefixTokens} clamps=${JSON.stringify(policy.clamps)}`,
          );
          if (!policy.ok) {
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
          effectiveImmutablePromptTokens = policy.immutablePromptTokens;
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

        const compactStartedAt = Date.now();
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
        const clearActiveCompactionOperationId =
          compactionRuntimeDeps.setActiveCompactionOperationId(
            sessionManager,
            compactionOperationId,
            { forcedFirstKeptEntryId },
          );
        const result = await (async () => {
          try {
            return await compactWithSafetyTimeout(
              () => session.compact(params.customInstructions),
              compactionTimeoutMs,
              {
                abortSignal: params.abortSignal,
                onCancel: () => {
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
                estimateTokensFn: estimateTokens,
              })
            : undefined;
        if (reductivenessMeasurement) {
          const reductiveness = reductivenessMeasurement.diagnostics;
          const diagnosticFields = {
            sourcePrefixTokens:
              /* secret-scan-ok -- token count */ reductiveness.sourcePrefixTokens,
            replacementTokens: /* secret-scan-ok -- token count */ reductiveness.replacementTokens,
            retainedSuffixTokens:
              /* secret-scan-ok -- token count */ reductivenessMeasurement.retainedSuffixTokens,
            sourceContextTokens:
              /* secret-scan-ok -- token count */ reductivenessMeasurement.sourceContextTokens,
            replacementContextTokens:
              /* secret-scan-ok -- token count */ reductivenessMeasurement.replacementContextTokens,
            minimumSavingsTokens:
              /* secret-scan-ok -- token count */ reductiveness.minimumSavingsTokens,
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
        const completedStatusDetails: CompactionStatusDetails = {
          ...(params.triggerPolicy ? { triggerPolicy: params.triggerPolicy } : {}),
          ...(reductivenessMeasurement
            ? { reductiveness: reductivenessMeasurement.diagnostics }
            : {}),
        };
        let tokensAfter: number | undefined;
        let messageCountAfter = 0;
        let compactedCount = 0;
        const reportOutcome = await runCompletedCompactionReportSequence({
          persistReport: () => {
            const reportsApplicable =
              compactionRuntimeDeps.getCompactionSafeguardRuntime(sessionManager)
                ?.safeguardEnabled === true;
            return persistCompletedCompactionReport({
              sessionManager,
              sessionKey: hookSessionKey,
              operationId: compactionOperationId,
              reportsApplicable,
              details: result.details,
            });
          },
          runAfterReport: async (outcome) => {
            if (outcome.applicable) {
              if (outcome.persisted) {
                const range = outcome.coveredRange;
                log.info("[compaction-report] persisted", {
                  operationId: compactionOperationId,
                  compactionEntryId: outcome.compactionEntryId,
                  reportEntryId: outcome.reportEntryId,
                  writeStatus: outcome.status,
                  indexed: outcome.indexed,
                  firstEntryId: range.firstEntryId,
                  lastEntryId: range.lastEntryId,
                });
              } else {
                const range = outcome.coveredRange;
                log.warn("[compaction-report] reportless", {
                  operationId: compactionOperationId,
                  reason: outcome.reason,
                  ...(range
                    ? {
                        firstEntryId: range.firstEntryId,
                        lastEntryId: range.lastEntryId,
                      }
                    : {}),
                });
              }
            }
            // Estimate tokens after compaction by summing token estimates for remaining messages.
            tokensAfter = estimateTokensAfterCompaction({
              messagesAfter: session.messages,
              immutablePromptTokens: effectiveImmutablePromptTokens,
              observedTokenCount,
              fullSessionTokensBefore,
              estimateTokensFn: estimateTokens,
            });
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
            const postMetrics = diagEnabled
              ? summarizeCompactionMessages(session.messages)
              : undefined;
            if (diagEnabled && preMetrics && postMetrics) {
              log.debug(
                `[compaction-diag] end runId=${runId} sessionKey=${params.sessionKey ?? params.sessionId} ` +
                  `diagId=${diagId} trigger=${trigger} mechanism=${mechanism} provider=${provider}/${modelId} ` +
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
          },
          appendCompletedStatus: (outcome) => {
            if (durableCompactionStarted) {
              durableCompactionClosed = true;
              writeDurableCompactionStatus(
                "completed",
                buildCompactionReportStatusDiagnostics(outcome, completedStatusDetails),
              );
            }
          },
        });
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
            tokensBefore: observedTokenCount ?? result.tokensBefore,
            tokensAfter,
            details: result.details,
          },
        };
      } catch (error) {
        if (durableCompactionStarted && !durableCompactionClosed) {
          durableCompactionClosed = true;
          const description = describeUnknownError(error).toLowerCase();
          writeDurableCompactionStatus(
            params.abortSignal?.aborted || description.includes("cancel") ? "cancelled" : "failed",
          );
        }
        throw error;
      } finally {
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
export async function compactEmbeddedPiSession(
  params: CompactEmbeddedPiSessionParams,
): Promise<EmbeddedPiCompactResult> {
  const sessionLane = resolveSessionLane(params.sessionKey?.trim() || params.sessionId);
  const globalLane = resolveGlobalLane(params.lane);
  const enqueueGlobal =
    params.enqueue ?? ((task, opts) => enqueueCommandInLane(globalLane, task, opts));
  return enqueueCommandInLane(sessionLane, () =>
    enqueueGlobal(async () => {
      const { sessionAgentId } = resolveSessionAgentIds({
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
      const engineCompactionOperationId = `${params.runId ?? params.sessionId}:${
        params.diagId?.trim() || createCompactionDiagId()
      }`;
      let durableEngineCompactionStarted = false;
      let durableEngineCompactionClosed = false;
      const writeDurableEngineCompactionStatus = (
        state: CompactionStatusState,
        reason?: string,
      ): boolean => {
        const statusResult = appendCompactionStatusToTranscript({
          transcriptPath: params.sessionFile,
          operationId: engineCompactionOperationId,
          state,
          runId: params.runId ?? params.sessionId,
          trigger: params.trigger ?? "manual",
          ...(reason ? { reason } : {}),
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
        const ceProvider = (params.provider ?? DEFAULT_PROVIDER).trim() || DEFAULT_PROVIDER;
        const ceModelId = (params.model ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
        const agentDir = params.agentDir ?? resolveOpenClawAgentDir();
        const { model: ceModel } = await resolveModelAsync(
          ceProvider,
          ceModelId,
          agentDir,
          params.config,
        );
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
          writeDurableEngineCompactionStatus(
            terminalState,
            terminalState === "skipped" ? result.reason : undefined,
          );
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
        await contextEngine.dispose?.();
      }
    }),
  );
}

export const __testing = {
  setCompactionReportRuntimeForTest(
    next?: Partial<
      Pick<
        typeof compactionRuntimeDeps,
        "appendCompactionReport" | "getCompactionSafeguardRuntime" | "takeCompactionReportHandoff"
      >
    >,
  ): void {
    compactionRuntimeDeps.appendCompactionReport =
      next?.appendCompactionReport ?? appendCompactionReport;
    compactionRuntimeDeps.getCompactionSafeguardRuntime =
      next?.getCompactionSafeguardRuntime ?? getCompactionSafeguardRuntime;
    compactionRuntimeDeps.takeCompactionReportHandoff =
      next?.takeCompactionReportHandoff ?? takeCompactionReportHandoff;
  },
  setActiveCompactionOperationIdForTest(next?: typeof setActiveCompactionOperationId): void {
    compactionRuntimeDeps.setActiveCompactionOperationId = next ?? setActiveCompactionOperationId;
  },
  hasRealConversationContent,
  hasMeaningfulConversationContent,
  containsRealConversationMessages,
  estimateTokensAfterCompaction,
  readPersistedCompactionProjection,
  measureCompactionReductiveness,
  persistCompletedCompactionReport,
  buildCompactionReportStatusDiagnostics,
  runCompletedCompactionReportSequence,
  resolveCompactionSystemPrompt,
  buildBeforeCompactionHookMetrics,
  runBeforeCompactionHooks,
  runAfterCompactionHooks,
  runPostCompactionSideEffects,
  syncPostCompactionSessionUsage,
} as const;
