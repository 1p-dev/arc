import type { OpenClawConfig } from "../../config/config.js";
import {
  mutateSessionStoreEntry,
  setSessionRuntimeModel,
  type SessionEntry,
} from "../../config/sessions.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import { estimateUsageCost, resolveModelCostConfig } from "../../utils/usage-format.js";
import { setCliSessionId } from "../cli-session.js";
import { resolveContextTokensForModel } from "../context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { isCliProvider } from "../model-selection.js";
import { deriveSessionTotalTokens, hasNonzeroUsage } from "../usage.js";

type RunResult = Awaited<ReturnType<(typeof import("../pi-embedded.js"))["runEmbeddedPiAgent"]>>;

function resolveNonNegativeNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

type SessionSelectionField =
  | "sessionId"
  | "providerOverride"
  | "modelOverride"
  | "authProfileOverride"
  | "authProfileOverrideSource";
type SessionSelectionSnapshot = {
  [Key in SessionSelectionField]: SessionEntry[Key] | undefined;
};

export function captureSessionSelectionSnapshot(
  entry: SessionEntry | undefined,
): SessionSelectionSnapshot {
  return {
    sessionId: entry?.sessionId,
    providerOverride: entry?.providerOverride,
    modelOverride: entry?.modelOverride,
    authProfileOverride: entry?.authProfileOverride,
    authProfileOverrideSource: entry?.authProfileOverrideSource,
  };
}

function selectionMatchesSnapshot(
  entry: SessionEntry,
  expected: SessionSelectionSnapshot,
): boolean {
  return (
    entry.sessionId === expected.sessionId &&
    entry.providerOverride === expected.providerOverride &&
    entry.modelOverride === expected.modelOverride &&
    entry.authProfileOverride === expected.authProfileOverride &&
    entry.authProfileOverrideSource === expected.authProfileOverrideSource
  );
}

export async function promoteSessionFallbackModel(params: {
  sessionKey: string;
  storePath: string;
  sessionStore: Record<string, SessionEntry>;
  expectedSelection: SessionSelectionSnapshot;
  provider: string;
  model: string;
}): Promise<{ promoted: boolean; entry?: SessionEntry }> {
  let promoted = false;
  const persisted = await mutateSessionStoreEntry({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    mutate: (existing) => {
      if (!existing || !selectionMatchesSnapshot(existing, params.expectedSelection)) {
        // A picker/account change made while the run was in flight is newer
        // operator intent and must win over automatic fallback promotion. A
        // missing or replaced session is a different generation and must not
        // be recreated from the run-start snapshot.
        return existing;
      }
      const next = { ...existing };
      const result = applyModelOverrideToSessionEntry({
        entry: next,
        selection: { provider: params.provider, model: params.model },
        profileOverrideSource: "auto",
      });
      if (!result.updated) {
        return existing;
      }
      promoted = true;
      return next;
    },
  });
  if (persisted) {
    params.sessionStore[params.sessionKey] = persisted;
  } else {
    delete params.sessionStore[params.sessionKey];
  }
  return { promoted, entry: persisted ?? undefined };
}

export async function updateSessionStoreAfterAgentRun(params: {
  cfg: OpenClawConfig;
  contextTokensOverride?: number;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  sessionStore: Record<string, SessionEntry>;
  expectedSelection: SessionSelectionSnapshot;
  defaultProvider: string;
  defaultModel: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  result: RunResult;
  incrementMemoryReminderReply?: boolean;
}) {
  const {
    cfg,
    sessionId,
    sessionKey,
    storePath,
    sessionStore,
    expectedSelection,
    defaultProvider,
    defaultModel,
    fallbackProvider,
    fallbackModel,
    result,
  } = params;

  const usage = result.meta.agentMeta?.usage;
  const promptTokens = result.meta.agentMeta?.promptTokens;
  const compactionsThisRun = Math.max(0, result.meta.agentMeta?.compactionCount ?? 0);
  const modelUsed = result.meta.agentMeta?.model ?? fallbackModel ?? defaultModel;
  const providerUsed = result.meta.agentMeta?.provider ?? fallbackProvider ?? defaultProvider;
  const contextTokens =
    resolveContextTokensForModel({
      cfg,
      provider: providerUsed,
      model: modelUsed,
      contextTokensOverride: params.contextTokensOverride,
      fallbackContextTokens: DEFAULT_CONTEXT_TOKENS,
    }) ?? DEFAULT_CONTEXT_TOKENS;

  const updatedAt = Date.now();
  const cliSessionId = isCliProvider(providerUsed, cfg)
    ? result.meta.agentMeta?.sessionId?.trim()
    : undefined;
  let input: number | undefined;
  let output: number | undefined;
  let totalTokens: number | undefined;
  let totalTokensFresh: boolean | undefined;
  let cacheRead: number | undefined;
  let cacheWrite: number | undefined;
  let runEstimatedCostUsd: number | undefined;
  if (hasNonzeroUsage(usage)) {
    input = usage.input ?? 0;
    output = usage.output ?? 0;
    const derivedTotalTokens = /* secret-scan-ok */ deriveSessionTotalTokens({
      usage,
      contextTokens,
      promptTokens,
    });
    runEstimatedCostUsd = resolveNonNegativeNumber(
      estimateUsageCost({
        usage,
        cost: resolveModelCostConfig({
          provider: providerUsed,
          model: modelUsed,
          config: cfg,
        }),
      }),
    );
    if (
      typeof derivedTotalTokens === "number" &&
      Number.isFinite(derivedTotalTokens) &&
      derivedTotalTokens > 0
    ) {
      totalTokens = derivedTotalTokens; // secret-scan-ok: token count, not a credential
      totalTokensFresh = true;
    } else {
      totalTokens = undefined;
      totalTokensFresh = false;
    }
    cacheRead = usage.cacheRead ?? 0;
    cacheWrite = usage.cacheWrite ?? 0;
  }
  // Point write (O(1)): the post-run persist only ever touches this one session's
  // row. Previously a whole-store read-modify-write (updateSessionStore) that
  // parsed + reserialised every row on every turn -- ~300ms post-run on a
  // 22k-session tenant.
  const persisted = await mutateSessionStoreEntry({
    storePath,
    sessionKey,
    mutate: (existing) => {
      // resolveSessionTranscriptFile persists the row before the run starts. If
      // it is now absent or has a different sessionId, the session was deleted
      // or reset while this run drained; never recreate or overwrite it.
      if (!existing || existing.sessionId !== sessionId) {
        return existing;
      }
      const base = existing;
      const selectionUnchanged = selectionMatchesSnapshot(base, expectedSelection);
      const next: SessionEntry = {
        ...base,
        updatedAt,
        abortedLastRun: result.meta.aborted ?? false,
      };
      if (selectionUnchanged) {
        next.contextTokens = contextTokens; // secret-scan-ok: token count, not a credential
        setSessionRuntimeModel(next, {
          provider: providerUsed,
          model: modelUsed,
        });
        if (cliSessionId) {
          setCliSessionId(next, providerUsed, cliSessionId);
        }
      }
      if (result.meta.systemPromptReport) {
        next.systemPromptReport = result.meta.systemPromptReport;
      }
      if (hasNonzeroUsage(usage)) {
        next.inputTokens = input;
        next.outputTokens = output;
        next.totalTokens = totalTokens; // secret-scan-ok: token count, not a credential
        next.totalTokensFresh = totalTokensFresh;
        next.cacheRead = cacheRead;
        next.cacheWrite = cacheWrite;
        if (runEstimatedCostUsd !== undefined) {
          next.estimatedCostUsd =
            (resolveNonNegativeNumber(base.estimatedCostUsd) ?? 0) + runEstimatedCostUsd;
        }
      }
      if (compactionsThisRun > 0) {
        next.compactionCount = (base.compactionCount ?? 0) + compactionsThisRun;
      }
      if (params.incrementMemoryReminderReply) {
        next.memoryReminderReplyCount =
          Math.floor(resolveNonNegativeNumber(base.memoryReminderReplyCount) ?? 0) + 1;
      }
      return next;
    },
  });
  if (persisted) {
    sessionStore[sessionKey] = persisted;
  } else {
    delete sessionStore[sessionKey];
  }
}
