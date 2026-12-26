import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { normalizeFastMode } from "../../auto-reply/thinking.shared.js";
import type { AccountKind } from "../../canon/account-kind.js";
import { curatedModelParams, isCuratedModel, isCuratedProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  prepareProviderExtraParams as prepareProviderExtraParamsRuntime,
  resolveProviderMessagesForward as resolveProviderMessagesForwardRuntime,
  wrapProviderStreamFn as wrapProviderStreamFnRuntime,
} from "../../plugins/provider-runtime.js";
import type { ProviderMessagesForward } from "../../plugins/types.js";
import { streamSimple } from "../pi-api-registry.js";
import { resolveProviderCapabilities } from "../provider-capabilities.js";
import { resolveCuratedCanonicalTarget } from "../providers/discovered-model-metadata.js";
import { createRouterAffinityScopeWrapper } from "../providers/router-affinity-scope.js";
import {
  createAnthropicEffortWrapper,
  createAnthropicOAuthPreambleWrapper,
  createAnthropicToolPayloadCompatibilityWrapper,
  resolveCacheRetention,
} from "./anthropic-stream-wrappers.js";
import { createCatalogueFastModeWrapper } from "./catalogue-fast-mode.js";
import { createGoogleThinkingPayloadWrapper } from "./google-stream-wrappers.js";
import { log } from "./logger.js";
import {
  createMoonshotThinkingWrapper,
  createSiliconFlowThinkingWrapper,
  resolveMoonshotThinkingType,
} from "./moonshot-stream-wrappers.js";
import {
  createOpenAIResponsesContextManagementWrapper,
  createOpenAIResponsesToolStrictDefaultWrapper,
} from "./openai-stream-wrappers.js";
import { createAgentPromptCacheKeyWrapper } from "./prompt-cache-key.js";
import {
  appliesAnthropicNativeCacheControl,
  appliesAnthropicRunToolPlan,
  createAnthropicMessagesStableCachePlacementWrapper,
  createAnthropicNativeCacheControlWrapper,
  createInterimAnthropicMessagesCacheControlWrapper,
} from "./proxy-stream-wrappers.js";
import type { RunToolPlan, RunToolPlanDrift } from "./run-tool-plan.js";

type MessagesForwardWithStreamWrapper = ProviderMessagesForward & {
  wrapMessagesStreamFn?: (params: {
    streamFn: StreamFn | undefined;
    provider: string;
    modelId: string;
    extraParams?: Record<string, unknown>;
    agentId?: string;
    onWarn?: (message: string) => void;
    onDebug?: (message: string) => void;
  }) => StreamFn;
};

const defaultProviderRuntimeDeps = {
  prepareProviderExtraParams: prepareProviderExtraParamsRuntime,
  wrapProviderStreamFn: wrapProviderStreamFnRuntime,
  resolveProviderMessagesForward: resolveProviderMessagesForwardRuntime,
};

const providerRuntimeDeps = {
  ...defaultProviderRuntimeDeps,
};

export const __testing = {
  setProviderRuntimeDepsForTest(deps: Partial<typeof defaultProviderRuntimeDeps> | undefined): void {
    providerRuntimeDeps.prepareProviderExtraParams =
      deps?.prepareProviderExtraParams ?? defaultProviderRuntimeDeps.prepareProviderExtraParams;
    providerRuntimeDeps.wrapProviderStreamFn =
      deps?.wrapProviderStreamFn ?? defaultProviderRuntimeDeps.wrapProviderStreamFn;
    providerRuntimeDeps.resolveProviderMessagesForward =
      deps?.resolveProviderMessagesForward ?? defaultProviderRuntimeDeps.resolveProviderMessagesForward;
  },
  resetProviderRuntimeDepsForTest(): void {
    providerRuntimeDeps.prepareProviderExtraParams = defaultProviderRuntimeDeps.prepareProviderExtraParams;
    providerRuntimeDeps.wrapProviderStreamFn = defaultProviderRuntimeDeps.wrapProviderStreamFn;
    providerRuntimeDeps.resolveProviderMessagesForward = defaultProviderRuntimeDeps.resolveProviderMessagesForward;
  },
};

/**
 * Resolve provider-specific extra params from model config.
 * Used to pass through stream params like temperature/maxTokens.
 *
 * @internal Exported for testing only
 */
export function resolveExtraParams(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  modelId: string;
  agentId?: string;
}): Record<string, unknown> | undefined {
  const modelKey = `${params.provider}/${params.modelId}`;
  let catalogueParams = curatedModelParams(params.provider, params.modelId);
  if (!catalogueParams) {
    const canonical = resolveCuratedCanonicalTarget(params.provider, params.modelId);
    if (canonical) {
      catalogueParams = curatedModelParams(canonical.provider, canonical.modelId);
    }
  }
  const modelConfig = params.cfg?.agents?.defaults?.models?.[modelKey];
  const globalParams = modelConfig?.params ? { ...modelConfig.params } : undefined;
  const agentParams =
    params.agentId && params.cfg?.agents?.list
      ? params.cfg.agents.list.find((agent) => agent.id === params.agentId)?.params
      : undefined;

  if (!catalogueParams && !globalParams && !agentParams) {
    return undefined;
  }

  const merged = Object.assign({}, catalogueParams, globalParams, agentParams);
  const resolvedParallelToolCalls = resolveAliasedParamValue(
    [catalogueParams, globalParams, agentParams],
    "parallel_tool_calls",
    "parallelToolCalls",
  );
  if (resolvedParallelToolCalls !== undefined) {
    merged.parallel_tool_calls = resolvedParallelToolCalls;
    delete merged.parallelToolCalls;
  }

  return merged;
}

type CacheRetentionStreamOptions = Partial<SimpleStreamOptions> & {
  cacheRetention?: "none" | "short" | "long";
};

function createStreamFnWithExtraParams(
  baseStreamFn: StreamFn | undefined,
  extraParams: Record<string, unknown> | undefined,
  provider: string,
  modelId?: string,
): StreamFn | undefined {
  if (!extraParams || Object.keys(extraParams).length === 0) {
    return undefined;
  }

  const streamParams: CacheRetentionStreamOptions = {};
  if (typeof extraParams.temperature === "number") {
    streamParams.temperature = extraParams.temperature;
  }
  if (typeof extraParams.maxTokens === "number") {
    streamParams.maxTokens = extraParams.maxTokens;
  }
  const transport = extraParams.transport;
  if (transport === "sse" || transport === "websocket" || transport === "auto") {
    streamParams.transport = transport;
  } else if (transport != null) {
    const transportSummary = typeof transport === "string" ? transport : typeof transport;
    log.warn(`ignoring invalid transport param: ${transportSummary}`);
  }
  const cacheRetention = resolveCacheRetention(extraParams, provider, modelId);
  if (cacheRetention) {
    streamParams.cacheRetention = cacheRetention;
  }

  if (Object.keys(streamParams).length === 0) {
    return undefined;
  }

  log.debug(`creating streamFn wrapper with params: ${JSON.stringify(streamParams)}`);

  const underlying = baseStreamFn ?? streamSimple;
  const wrappedStreamFn: StreamFn = (model, context, options) => {
    return underlying(model, context, {
      ...streamParams,
      ...options,
    });
  };

  return wrappedStreamFn;
}

function resolveAliasedParamValue(
  sources: Array<Record<string, unknown> | undefined>,
  snakeCaseKey: string,
  camelCaseKey: string,
): unknown {
  let resolved: unknown = undefined;
  let seen = false;
  for (const source of sources) {
    if (!source) {
      continue;
    }
    const hasSnakeCaseKey = Object.hasOwn(source, snakeCaseKey);
    const hasCamelCaseKey = Object.hasOwn(source, camelCaseKey);
    if (!hasSnakeCaseKey && !hasCamelCaseKey) {
      continue;
    }
    resolved = hasSnakeCaseKey ? source[snakeCaseKey] : source[camelCaseKey];
    seen = true;
  }
  return seen ? resolved : undefined;
}

function createParallelToolCallsWrapper(baseStreamFn: StreamFn | undefined, enabled: boolean): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.api !== "openai-completions" && model.api !== "openai-responses") {
      return underlying(model, context, options);
    }
    log.debug(
      `applying parallel_tool_calls=${enabled} for ${model.provider ?? "unknown"}/${model.id ?? "unknown"} api=${model.api}`,
    );
    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object") {
          (payload as Record<string, unknown>).parallel_tool_calls = enabled;
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

function resolveConfiguredAnthropicBetas(extraParams: Record<string, unknown> | undefined): string[] | undefined {
  const betas = new Set<string>();
  const configured = extraParams?.anthropicBeta;
  if (typeof configured === "string" && configured.trim()) {
    betas.add(configured.trim());
  } else if (Array.isArray(configured)) {
    for (const beta of configured) {
      if (typeof beta === "string" && beta.trim()) {
        betas.add(beta.trim());
      }
    }
  }
  return betas.size > 0 ? [...betas] : undefined;
}

/**
 * Apply extra params (like temperature) to an agent's streamFn.
 * Provider-owned request shaping lives in each provider extension's
 * `prepareExtraParams` / `wrapStreamFn` hooks; core keeps only generic
 * extraParams merging and wire-protocol helpers.
 * Returns the params the wrappers read, which is what each request asks for
 * (its cache retention among them, for prompt-cache-lifetime.ts).
 *
 * @internal Exported for testing
 */
export function applyExtraParamsToAgent(
  agent: { streamFn?: StreamFn },
  cfg: PlayerOneConfig | undefined,
  provider: string,
  modelId: string,
  extraParamsOverride?: Record<string, unknown>,
  thinkingLevel?: ThinkLevel,
  agentId?: string,
  workspaceDir?: string,
  toolPlan?: RunToolPlan,
  onToolPlanDrift?: (drift: RunToolPlanDrift) => void,
  /** Optional account hint (profileId / canon accountKind) so catalogue fast mode knows sign-in vs API key. */
  fastModeAccount?: { profileId?: string; accountKind?: AccountKind },
): Record<string, unknown> | undefined {
  const resolvedExtraParams = resolveExtraParams({
    cfg,
    provider,
    modelId,
    agentId,
  });
  const override =
    extraParamsOverride && Object.keys(extraParamsOverride).length > 0
      ? Object.fromEntries(Object.entries(extraParamsOverride).filter(([, value]) => value !== undefined))
      : undefined;
  const merged = Object.assign({}, resolvedExtraParams, override);
  const effectiveExtraParams =
    providerRuntimeDeps.prepareProviderExtraParams({
      provider,
      config: cfg,
      context: {
        config: cfg,
        provider,
        modelId,
        extraParams: merged,
        thinkingLevel,
      },
    }) ?? merged;

  const wrappedStreamFn = createStreamFnWithExtraParams(agent.streamFn, effectiveExtraParams, provider, modelId);

  if (wrappedStreamFn) {
    log.debug(`applying extraParams to agent streamFn for ${provider}/${modelId}`);
    agent.streamFn = wrappedStreamFn;
  }

  agent.streamFn = createAnthropicToolPayloadCompatibilityWrapper(agent.streamFn, {
    config: cfg,
    workspaceDir,
  });

  const providerStreamBase = agent.streamFn;
  const pluginWrappedStreamFn = providerRuntimeDeps.wrapProviderStreamFn({
    provider,
    config: cfg,
    context: {
      config: cfg,
      provider,
      modelId,
      extraParams: effectiveExtraParams,
      thinkingLevel,
      streamFn: providerStreamBase,
    },
  });
  agent.streamFn = pluginWrappedStreamFn ?? providerStreamBase;
  const providerWrapperHandled = pluginWrappedStreamFn !== undefined && pluginWrappedStreamFn !== providerStreamBase;

  // Generic `anthropic-messages` hook delegator for custom rows (e.g. a user's
  // custom Claude row carrying a sign-in token) and `plugins.enabled: false` /
  // disabled-plugin configs where `wrapProviderStreamFn` did not already run the
  // provider's own wrapper. Delegates completely to `ProviderMessagesForward`
  // with zero Anthropic constants in core.
  if (!providerWrapperHandled) {
    const forward = providerRuntimeDeps.resolveProviderMessagesForward({
      provider,
      config: cfg,
      workspaceDir,
    }) as MessagesForwardWithStreamWrapper | undefined;
    if (forward?.wrapMessagesStreamFn) {
      agent.streamFn = forward.wrapMessagesStreamFn({
        streamFn: agent.streamFn,
        provider,
        modelId,
        extraParams: effectiveExtraParams,
        agentId,
        onWarn: (message) => log.warn(message),
        onDebug: (message) => log.debug(message),
      });
    } else {
      agent.streamFn = createAnthropicOAuthPreambleWrapper(agent.streamFn, {
        agentId,
        betas: resolveConfiguredAnthropicBetas(effectiveExtraParams),
      });
    }
  }

  if (appliesAnthropicNativeCacheControl(provider, modelId)) {
    agent.streamFn = createAnthropicNativeCacheControlWrapper(
      agent.streamFn,
      effectiveExtraParams,
      appliesAnthropicRunToolPlan(provider, modelId) ? toolPlan : undefined,
      onToolPlanDrift,
    );
  } else if (!isCuratedProvider(provider) && isCuratedModel("anthropic", modelId)) {
    agent.streamFn = createInterimAnthropicMessagesCacheControlWrapper(agent.streamFn, effectiveExtraParams);
  }
  agent.streamFn = createAnthropicMessagesStableCachePlacementWrapper(agent.streamFn);

  // Capability-driven OpenAI-compatible payload normalization for providers
  // without an active plugin wrapper (e.g. non-bundled / disabled-plugin paths).
  if (!providerWrapperHandled) {
    const payloadNormalization = resolveProviderCapabilities(provider, {
      config: cfg,
      workspaceDir,
    }).openAiPayloadNormalizationMode;
    if (payloadNormalization === "moonshot-thinking") {
      const thinkingType = resolveMoonshotThinkingType({
        configuredThinking: effectiveExtraParams?.thinking,
        thinkingLevel,
      });
      agent.streamFn = createMoonshotThinkingWrapper(agent.streamFn, thinkingType);
    } else if (
      payloadNormalization === "siliconflow-thinking-off" &&
      thinkingLevel === "off" &&
      modelId.startsWith("Pro/")
    ) {
      log.debug(`normalizing thinking=off to thinking=null (${provider}/${modelId})`);
      agent.streamFn = createSiliconFlowThinkingWrapper(agent.streamFn);
    }

    // Generic `google-generative-ai` wire thinking-budget guard when no provider
    // extension wrapped the stream (e.g. custom Gemini-compatible endpoints).
    agent.streamFn = createGoogleThinkingPayloadWrapper(agent.streamFn, thinkingLevel);
  }

  // Generic `anthropic-messages` wire-level effort & request-shape wrapper
  // (catalogue-driven across Anthropic, Vertex, routers, and custom endpoints).
  agent.streamFn = createAnthropicEffortWrapper(agent.streamFn, thinkingLevel, { cfg });

  // Fast mode: the curated row declares the mechanism (CuratedModel.fast) and
  // the one catalogue wrapper applies it.
  const fastMode = normalizeFastMode(
    (effectiveExtraParams?.fastMode ?? effectiveExtraParams?.fast_mode) as string | boolean | null | undefined,
  );
  if (fastMode) {
    log.debug(`applying catalogue fast mode for ${provider}/${modelId}`);
    agent.streamFn = createCatalogueFastModeWrapper(agent.streamFn, true, {
      cfg,
      ...(fastModeAccount?.accountKind ? { accountKind: fastModeAccount.accountKind } : {}),
      ...(fastModeAccount?.profileId ? { profileId: fastModeAccount.profileId } : {}),
    });
  }

  // Generic `openai-responses` wire compat (strips unsupported `store` and
  // prompt-cache fields on non-OpenAI hosts, plus Azure direct store handling).
  // Direct OpenAI applies its own context management inside `extensions/openai`.
  if (!providerWrapperHandled) {
    agent.streamFn = createOpenAIResponsesContextManagementWrapper(agent.streamFn, effectiveExtraParams);
  }

  const rawParallelToolCalls = resolveAliasedParamValue(
    [resolvedExtraParams, override],
    "parallel_tool_calls",
    "parallelToolCalls",
  );
  if (rawParallelToolCalls !== undefined) {
    if (typeof rawParallelToolCalls === "boolean") {
      agent.streamFn = createParallelToolCallsWrapper(agent.streamFn, rawParallelToolCalls);
    } else if (rawParallelToolCalls === null) {
      log.debug("parallel_tool_calls suppressed by null override, skipping injection");
    } else {
      const summary = typeof rawParallelToolCalls === "string" ? rawParallelToolCalls : typeof rawParallelToolCalls;
      log.warn(`ignoring invalid parallel_tool_calls param: ${summary}`);
    }
  }

  // Safety net across every OpenAI Responses and Codex Responses route
  // (direct OpenAI, ChatGPT Codex, CLIProxyAPI, Player One Provider, Copilot,
  // OpenCode): ensure non-strict function tools send explicit `strict: false`
  // rather than omitted/`null` (T-1212).
  agent.streamFn = createOpenAIResponsesToolStrictDefaultWrapper(agent.streamFn);

  // Outside the router's own wrapper, which reads it.
  agent.streamFn = createRouterAffinityScopeWrapper(agent.streamFn);

  // Outermost, so every wrapper above sees the agent's key and `agentId` symbol
  // and this rewrite runs after theirs: one prompt cache key per agent and model,
  // not per chat, so a new chat reuses the cache its agent's other chats wrote (#849).
  agent.streamFn = createAgentPromptCacheKeyWrapper(agent.streamFn, agentId);
  return effectiveExtraParams;
}
