import { setCliSessionId } from "../../agents/cli-session.js";
import {
  deriveSessionTokenUsageSnapshot,
  hasNonzeroUsage,
  type NormalizedUsage,
} from "../../agents/usage.js";
import type { OpenClawConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import {
  type SessionSystemPromptReport,
  type SessionEntry,
  updateSessionStoreEntry,
} from "../../config/sessions.js";
import { ctxWindowProbe } from "../../agents/context-window-probe.js";
import { logVerbose } from "../../globals.js";
import { estimateUsageCost, resolveModelCostConfig } from "../../utils/usage-format.js";

function applyCliSessionIdToSessionPatch(
  params: {
    providerUsed?: string;
    cliSessionId?: string;
  },
  entry: SessionEntry,
  patch: Partial<SessionEntry>,
): Partial<SessionEntry> {
  const cliProvider = params.providerUsed ?? entry.modelProvider;
  if (params.cliSessionId && cliProvider) {
    const nextEntry = { ...entry, ...patch };
    setCliSessionId(nextEntry, cliProvider, params.cliSessionId);
    return {
      ...patch,
      cliSessionIds: nextEntry.cliSessionIds,
      claudeCliSessionId: nextEntry.claudeCliSessionId,
    };
  }
  return patch;
}

function resolveNonNegativeNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function applyMemoryReminderReplyIncrement(
  enabled: boolean | undefined,
  entry: SessionEntry,
  patch: Partial<SessionEntry>,
): void {
  if (!enabled) {
    return;
  }
  const current = resolveNonNegativeNumber(entry.memoryReminderReplyCount) ?? 0;
  patch.memoryReminderReplyCount = Math.floor(current) + 1;
}

function estimateSessionRunCostUsd(params: {
  cfg: OpenClawConfig;
  usage?: NormalizedUsage;
  providerUsed?: string;
  modelUsed?: string;
}): number | undefined {
  if (!hasNonzeroUsage(params.usage)) {
    return undefined;
  }
  const cost = resolveModelCostConfig({
    provider: params.providerUsed,
    model: params.modelUsed,
    config: params.cfg,
  });
  return resolveNonNegativeNumber(estimateUsageCost({ usage: params.usage, cost }));
}

export async function persistSessionUsageUpdate(params: {
  storePath?: string;
  sessionKey?: string;
  cfg?: OpenClawConfig;
  usage?: NormalizedUsage;
  /**
   * Usage from the last individual API call (not accumulated). When provided,
   * this is used for `totalTokens` instead of the accumulated `usage` so that
   * context-window utilization reflects the actual current context size rather
   * than the sum of input tokens across all API calls in the run.
   */
  lastCallUsage?: NormalizedUsage;
  modelUsed?: string;
  providerUsed?: string;
  contextTokensUsed?: number;
  promptTokens?: number;
  systemPromptReport?: SessionSystemPromptReport;
  cliSessionId?: string;
  logLabel?: string;
  /** Coalesce the successful-reply activity counter into this existing point write. */
  incrementMemoryReminderReply?: boolean;
}): Promise<SessionEntry | undefined> {
  const { storePath, sessionKey } = params;
  if (!storePath || !sessionKey) {
    return;
  }

  const label = params.logLabel ? `${params.logLabel} ` : "";
  const cfg = params.cfg ?? loadConfig();
  const tokenSnapshot = deriveSessionTokenUsageSnapshot({
    usage: params.usage,
    lastCallUsage: params.lastCallUsage,
    promptTokens: params.promptTokens,
    contextTokens: params.contextTokensUsed,
    measuredOn: { provider: params.providerUsed, model: params.modelUsed },
  });

  if (tokenSnapshot) {
    try {
      const updated = await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async (entry) => {
          const resolvedContextTokens = params.contextTokensUsed ?? entry.contextTokens;
          ctxWindowProbe("sessionStoreWrite", {
            branch: "tokenSnapshot",
            sessionKey,
            providerUsed: params.providerUsed,
            modelUsed: params.modelUsed,
            fromTurn: params.contextTokensUsed,
            fromExistingRow: entry.contextTokens,
            inheritedOldValue: params.contextTokensUsed === undefined,
            written: resolvedContextTokens,
          });
          const runEstimatedCostUsd = estimateSessionRunCostUsd({
            cfg,
            usage: params.usage,
            providerUsed: params.providerUsed ?? entry.modelProvider,
            modelUsed: params.modelUsed ?? entry.model,
          });
          const existingEstimatedCostUsd = resolveNonNegativeNumber(entry.estimatedCostUsd) ?? 0;
          const patch: Partial<SessionEntry> = {
            modelProvider: params.providerUsed ?? entry.modelProvider,
            model: params.modelUsed ?? entry.model,
            contextTokens: resolvedContextTokens,
            systemPromptReport: params.systemPromptReport ?? entry.systemPromptReport,
            updatedAt: Date.now(),
            ...tokenSnapshot,
          };
          if (runEstimatedCostUsd !== undefined) {
            patch.estimatedCostUsd = existingEstimatedCostUsd + runEstimatedCostUsd;
          } else if (entry.estimatedCostUsd !== undefined) {
            patch.estimatedCostUsd = entry.estimatedCostUsd;
          }
          applyMemoryReminderReplyIncrement(params.incrementMemoryReminderReply, entry, patch);
          return applyCliSessionIdToSessionPatch(params, entry, patch);
        },
      });
      return updated ?? undefined;
    } catch (err) {
      logVerbose(`failed to persist ${label}usage update: ${String(err)}`);
    }
    return undefined;
  }

  if (params.modelUsed || params.contextTokensUsed || params.incrementMemoryReminderReply) {
    try {
      const updated = await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async (entry) => {
          ctxWindowProbe("sessionStoreWrite", {
            branch: "noSnapshot",
            sessionKey,
            providerUsed: params.providerUsed,
            modelUsed: params.modelUsed,
            fromTurn: params.contextTokensUsed,
            fromExistingRow: entry.contextTokens,
            inheritedOldValue: params.contextTokensUsed === undefined,
            written: params.contextTokensUsed ?? entry.contextTokens,
          });
          const patch: Partial<SessionEntry> = {
            modelProvider: params.providerUsed ?? entry.modelProvider,
            model: params.modelUsed ?? entry.model,
            contextTokens: params.contextTokensUsed ?? entry.contextTokens,
            systemPromptReport: params.systemPromptReport ?? entry.systemPromptReport,
            updatedAt: Date.now(),
          };
          applyMemoryReminderReplyIncrement(params.incrementMemoryReminderReply, entry, patch);
          return applyCliSessionIdToSessionPatch(params, entry, patch);
        },
      });
      return updated ?? undefined;
    } catch (err) {
      logVerbose(`failed to persist ${label}model/context update: ${String(err)}`);
    }
  }
  return undefined;
}
