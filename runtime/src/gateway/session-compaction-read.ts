import { basePromptTokensOn, isMeasuredBasePrompt } from "../agents/compaction-base-prompt.js";
import {
  type CompactionIdleRead,
  type CompactionSettingsRead,
  describeCompactionSettings,
} from "../agents/compaction-settings-read.js";
import { resolveCompactionCharsPerToken } from "../agents/compaction.js";
import { resolveContextTokensForModel } from "../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import { resolveExtraParams } from "../agents/pi-embedded-runner/extra-params.js";
import { getHistoryLimitFromSessionKey } from "../agents/pi-embedded-runner/history.js";
import { shouldEnableOpenAIResponsesServerCompaction } from "../agents/pi-embedded-runner/openai-stream-wrappers.js";
import { resolvePromptCacheLifetime } from "../agents/pi-embedded-runner/prompt-cache-lifetime.js";
import { readStoredSessionLastTurn } from "../agents/pi-embedded-runner/run/session-last-turn-store.js";
import {
  DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS,
  isPlayerOneManagedCompactionMode,
  resolveCompactionReserveTokensFloor,
} from "../agents/pi-settings.js";
import { curatedMaxOutputTokens, curatedModelApi, curatedProviderApi } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { resolveSessionModelRef } from "./session-utils.js";

// Gathers what the one read of a session's compaction settings needs
// (agents/compaction-settings-read.ts) from the configuration, the catalogue
// and the session's row, and nothing from its transcript: the base prompt and
// the last request are the ones the row records. `sessions.compaction.get`
// answers with it.

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function configuredProvider(cfg: PlayerOneConfig, provider: string): Partial<ModelProviderConfig> | undefined {
  const providers = cfg.models?.providers as Record<string, Partial<ModelProviderConfig>> | undefined;
  return providers?.[provider];
}

function configuredModel(
  cfg: PlayerOneConfig,
  provider: string,
  model: string,
): Partial<ModelDefinitionConfig> | undefined {
  const models = configuredProvider(cfg, provider)?.models;
  return Array.isArray(models) ? models.find((row) => row?.id === model) : undefined;
}

/** The model's API as the registry gives it: the configured row's, the configured provider's, else the catalogue's. */
function resolveModelApi(cfg: PlayerOneConfig, provider: string, model: string): string | undefined {
  return (
    configuredModel(cfg, provider, model)?.api ??
    configuredProvider(cfg, provider)?.api ??
    curatedModelApi(provider, model) ??
    curatedProviderApi(provider)
  );
}

/** Whether OpenAI compacts the session on its own server: only where the operator turned it on for the model. */
function resolveServerCompaction(params: {
  cfg: PlayerOneConfig;
  provider: string;
  model: string;
  extraParams: Record<string, unknown> | undefined;
}): boolean {
  if (params.extraParams?.responsesServerCompaction !== true) {
    return false;
  }
  return shouldEnableOpenAIResponsesServerCompaction(
    {
      api: resolveModelApi(params.cfg, params.provider, params.model),
      provider: params.provider,
      baseUrl: configuredProvider(params.cfg, params.provider)?.baseUrl,
      compat: configuredModel(params.cfg, params.provider, params.model)?.compat,
    },
    params.extraParams,
  );
}

export function readSessionCompactionSettings(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry: SessionEntry | undefined;
  agentId: string;
}): CompactionSettingsRead {
  const { cfg, entry, agentId } = params;
  const ref = resolveSessionModelRef(cfg, entry, agentId);
  const current = ref.provider && ref.model ? { provider: ref.provider, model: ref.model } : undefined;
  const compactionConfig = cfg.agents?.defaults?.compaction;

  const model = current
    ? {
        ...current,
        contextWindowTokens:
          resolveContextTokensForModel({
            cfg,
            ...current,
            contextTokensCap: cfg.agents?.defaults?.contextTokens,
          }) ?? DEFAULT_CONTEXT_TOKENS,
        modelContextWindowTokens: /* secret-scan-ok -- token count */ resolveContextTokensForModel({ cfg, ...current }),
        maxOutputTokens:
          positiveInteger(configuredModel(cfg, current.provider, current.model)?.maxTokens) ??
          curatedMaxOutputTokens(current.provider, current.model),
      }
    : undefined;
  const recordedBase = entry?.measuredBasePrompt;
  const measuredBasePromptTokens =
    current && isMeasuredBasePrompt(recordedBase)
      ? basePromptTokensOn(
          recordedBase,
          { provider: current.provider, id: current.model },
          resolveCompactionCharsPerToken,
        )
      : undefined;
  const serverCompaction = current
    ? resolveServerCompaction({
        cfg,
        ...current,
        extraParams: resolveExtraParams({ cfg, provider: current.provider, modelId: current.model, agentId }),
      })
    : false;

  // Idle compacts on the route of the last reply, where its cache is.
  const lastTurn = readStoredSessionLastTurn(entry);
  const lastRequest = lastTurn.ok ? lastTurn.request : undefined;
  const lastRequestApi = lastRequest
    ? (lastRequest.api ?? resolveModelApi(cfg, lastRequest.provider, lastRequest.model))
    : undefined;
  const idleRoute: CompactionIdleRead["route"] = lastRequest
    ? {
        provider: lastRequest.provider,
        model: lastRequest.model,
        ...(lastRequestApi ? { api: lastRequestApi } : {}),
        source: "last_request",
      }
    : current
      ? { ...current, api: resolveModelApi(cfg, current.provider, current.model), source: "current_model" }
      : undefined;
  // The threshold idle arms against is on that route's window and base.
  const idleRouteContextWindowTokens = /* secret-scan-ok -- token count */ idleRoute
    ? idleRoute.source === "current_model" && model
      ? model.contextWindowTokens
      : (resolveContextTokensForModel({
          cfg,
          provider: idleRoute.provider,
          model: idleRoute.model,
          contextTokensCap: cfg.agents?.defaults?.contextTokens,
        }) ?? DEFAULT_CONTEXT_TOKENS)
    : undefined;
  const idleRouteBasePromptTokens =
    /* secret-scan-ok -- token count */
    idleRoute && isMeasuredBasePrompt(recordedBase)
      ? basePromptTokensOn(
          recordedBase,
          { provider: idleRoute.provider, id: idleRoute.model },
          resolveCompactionCharsPerToken,
        )
      : undefined;
  const idleCacheLifetime = idleRoute
    ? resolvePromptCacheLifetime({
        provider: idleRoute.provider,
        modelId: idleRoute.model,
        api: idleRoute.api ?? "",
        requestParams: resolveExtraParams({ cfg, provider: idleRoute.provider, modelId: idleRoute.model, agentId }),
      })
    : "unknown";

  return describeCompactionSettings({
    config: cfg,
    sessionKey: params.sessionKey,
    entry,
    ...(model ? { model } : {}),
    ...(measuredBasePromptTokens !== undefined ? { measuredBasePromptTokens } : {}),
    managed: isPlayerOneManagedCompactionMode(compactionConfig?.mode),
    memorySession: isEngramAgentId(agentId),
    serverCompaction,
    historyLimited: getHistoryLimitFromSessionKey(params.sessionKey, cfg) !== undefined,
    keepRecentTokens:
      positiveInteger(compactionConfig?.keepRecentTokens) ?? DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS,
    // What Pi's settings come to (pi-settings.ts, applyPiCompactionSettingsFromConfig); read only in Pi's own mode.
    reserveTokens: Math.max(
      positiveInteger(compactionConfig?.reserveTokens) ?? 0,
      resolveCompactionReserveTokensFloor(cfg),
    ),
    ...(idleRoute ? { idleRoute } : {}),
    ...(idleRouteContextWindowTokens !== undefined ? { idleRouteContextWindowTokens } : {}),
    ...(idleRouteBasePromptTokens !== undefined ? { idleRouteBasePromptTokens } : {}),
    idleCacheLifetime,
    ...(lastRequest ? { lastRequest } : {}),
  });
}
