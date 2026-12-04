import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { normalizeFastMode } from "../../auto-reply/thinking.shared.js";
import { curatedModelParams, isCuratedModel, isCuratedProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  prepareProviderExtraParams as prepareProviderExtraParamsRuntime,
  wrapProviderStreamFn as wrapProviderStreamFnRuntime,
} from "../../plugins/provider-runtime.js";
import { streamSimple } from "../pi-api-registry.js";
import {
  createRouterAccountTraceCheckWrapper,
  type ResolvedRouterAccount,
} from "../providers/router-account-trace-check.js";
import { resolveEffectiveModelIdentity } from "../providers/router-feature-carry.js";
import {
  createAnthropicBetaHeadersWrapper,
  createAnthropicEffortWrapper,
  createAnthropicOAuthPreambleWrapper,
  createAnthropicSystemRoleMessagesWrapper,
  createAnthropicToolPayloadCompatibilityWrapper,
  resolveAnthropicBetas,
  resolveCacheRetention,
} from "./anthropic-stream-wrappers.js";
import { createCatalogueFastModeWrapper } from "./catalogue-fast-mode.js";
import { createGoogleThinkingPayloadWrapper } from "./google-stream-wrappers.js";
import { log } from "./logger.js";
import {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingType,
  createSiliconFlowThinkingWrapper,
  shouldApplyMoonshotPayloadCompat,
  shouldApplySiliconFlowThinkingOffCompat,
} from "./moonshot-stream-wrappers.js";
import {
  createOpenAIAttributionHeadersWrapper,
  createOpenAICodexDeveloperInstructionsWrapper,
  createOpenAICodexEffortWrapper,
  createOpenAIDefaultTransportWrapper,
  createOpenAIResponsesContextManagementWrapper,
  createOpenAIServiceTierWrapper,
  resolveOpenAIServiceTier,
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
import { createXaiEffortWrapper, createXaiPromptCacheAffinityWrapper } from "./xai-stream-wrappers.js";
import { createZaiEffortWrapper } from "./zai-stream-wrappers.js";

const defaultProviderRuntimeDeps = {
  prepareProviderExtraParams: prepareProviderExtraParamsRuntime,
  wrapProviderStreamFn: wrapProviderStreamFnRuntime,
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
  },
  resetProviderRuntimeDepsForTest(): void {
    providerRuntimeDeps.prepareProviderExtraParams = defaultProviderRuntimeDeps.prepareProviderExtraParams;
    providerRuntimeDeps.wrapProviderStreamFn = defaultProviderRuntimeDeps.wrapProviderStreamFn;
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
    const identity = resolveEffectiveModelIdentity({
      provider: params.provider,
      modelId: params.modelId,
    });
    if (identity.isDelegated) {
      const inherited = curatedModelParams(identity.effectiveProvider, identity.effectiveModelId);
      if (inherited) {
        if (
          identity.routerCapabilities?.promptCache === "dropped" ||
          identity.routerCapabilities?.nativeAnthropicWire === "dropped"
        ) {
          const { cache_control: _droppedCacheControl, ...rest } = inherited;
          catalogueParams = Object.keys(rest).length > 0 ? rest : undefined;
        } else {
          catalogueParams = inherited;
        }
      }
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

/**
 * Apply extra params (like temperature) to an agent's streamFn.
 * Also applies verified provider-specific request wrappers, such as OpenRouter attribution.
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
  /**
   * The turn's account, when it is one derived from an account behind a router (full-integration S5): the provider's
   * wrapper sends `<prefix>/<model>`, and the router's trace is checked against the account after the turn.
   */
  routerAccount?: ResolvedRouterAccount,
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

  if (provider === "openai" || provider === "openai-codex") {
    if (provider === "openai") {
      // Default OpenAI Responses to WebSocket-first with transparent SSE fallback.
      agent.streamFn = createOpenAIDefaultTransportWrapper(agent.streamFn);
    }
    agent.streamFn = createOpenAIAttributionHeadersWrapper(agent.streamFn);
  }

  const wrappedStreamFn = createStreamFnWithExtraParams(agent.streamFn, effectiveExtraParams, provider, modelId);

  if (wrappedStreamFn) {
    log.debug(`applying extraParams to agent streamFn for ${provider}/${modelId}`);
    agent.streamFn = wrappedStreamFn;
  }

  const anthropicBetas = resolveAnthropicBetas(effectiveExtraParams, provider, modelId);
  if (anthropicBetas?.length) {
    log.debug(`applying Anthropic beta header for ${provider}/${modelId}: ${anthropicBetas.join(",")}`);
    agent.streamFn = createAnthropicBetaHeadersWrapper(agent.streamFn, anthropicBetas);
  }

  // Re-assert the system blocks for Anthropic OAuth requests, plus the Player One
  // identity overlay (suppressed for passthrough and Engram). The wrapper self-gates on
  // api + OAuth token, so it is a no-op for API-key and non-Anthropic paths.
  agent.streamFn = createAnthropicOAuthPreambleWrapper(agent.streamFn, { agentId });

  if (shouldApplySiliconFlowThinkingOffCompat({ provider, modelId, thinkingLevel })) {
    log.debug(`normalizing thinking=off to thinking=null for SiliconFlow compatibility (${provider}/${modelId})`);
    agent.streamFn = createSiliconFlowThinkingWrapper(agent.streamFn);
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
      ...(routerAccount ? { routerAccount: routerAccount.route } : {}),
    },
  });
  agent.streamFn = pluginWrappedStreamFn ?? providerStreamBase;
  if (routerAccount && pluginWrappedStreamFn) {
    // Outside the provider's own wrapper, which puts the router's trace on the finished message.
    agent.streamFn = createRouterAccountTraceCheckWrapper(agent.streamFn, {
      provider,
      profileId: routerAccount.route.profileId,
      ref: routerAccount.ref,
    });
  }
  const providerWrapperHandled = pluginWrappedStreamFn !== undefined && pluginWrappedStreamFn !== providerStreamBase;

  if (appliesAnthropicNativeCacheControl(provider, modelId)) {
    // Catalogue params stay provider-native. Anthropic owns cache_control, on
    // its own API and on Vertex; absent native params leave pi-ai's default
    // prompt caching enabled. Either way the final message breakpoint is moved
    // off ephemeral content. The run's tool plan shapes the tools array only
    // where `appliesAnthropicRunToolPlan` agrees with `attempt.ts`, so Vertex,
    // the masked Player One AI plan row (until defer_loading billing is proven
    // — T-1202) and unsupported routes keep pi-ai's own tool placement.
    agent.streamFn = createAnthropicNativeCacheControlWrapper(
      agent.streamFn,
      effectiveExtraParams,
      appliesAnthropicRunToolPlan(provider, modelId) ? toolPlan : undefined,
      onToolPlanDrift,
    );
  } else if (
    !resolveEffectiveModelIdentity({ provider, modelId }).isDelegated &&
    !isCuratedProvider(provider) &&
    isCuratedModel("anthropic", modelId)
  ) {
    // INTERIM: replaced by router step 1's cache split.
    // Custom or router (non-curated) rows talking `anthropic-messages` with a
    // curated Anthropic id get 1h cache_control, system-block split, and
    // tool-schema caching (self-gated on `model.api`; RunToolPlan / defer_loading
    // stays off).
    agent.streamFn = createInterimAnthropicMessagesCacheControlWrapper(agent.streamFn, effectiveExtraParams);
  }
  // Every other route that sends Anthropic's message format (Kimi, MiniMax, the
  // gateways' Claude rows) keeps pi-ai's own marks, and nothing above
  // translates a row's cache_control for them. The placement rule still holds
  // there: the final message mark stays off a one-off message. After the
  // wrapper above it changes nothing.
  agent.streamFn = createAnthropicMessagesStableCachePlacementWrapper(agent.streamFn);

  if (!providerWrapperHandled && shouldApplyMoonshotPayloadCompat({ provider, modelId })) {
    // Preserve the legacy Moonshot compatibility path when no plugin wrapper
    // actually handled the stream function. This covers platform-tests/disabled plugins
    // and Ollama Cloud Kimi models until they gain a dedicated runtime hook.
    const thinkingType = resolveMoonshotThinkingType({
      configuredThinking: effectiveExtraParams?.thinking,
      thinkingLevel,
    });
    agent.streamFn = createMoonshotThinkingWrapper(agent.streamFn, thinkingType);
  }

  // Guard Google payloads against invalid negative thinking budgets emitted by
  // upstream model-ID heuristics for Gemini 3.1 variants.
  agent.streamFn = createGoogleThinkingPayloadWrapper(agent.streamFn, thinkingLevel);

  // Rewrite Anthropic thinking/output_config from the catalogue effort spec —
  // pi-ai only speaks adaptive thinking to 4.6-generation ids; Opus 4.7/4.8,
  // Fable 5 and Sonnet 5 reject its legacy budget shape and were silently
  // failing over to thinking-off (private-repo/1p/plans/models/sections/07-effort-control.md §6.1).
  agent.streamFn = createAnthropicEffortWrapper(agent.streamFn, thinkingLevel, { cfg });

  // Re-emit typed system transcript entries as mid-conversation
  // `role: "system"` messages on Anthropic models that support them (Opus
  // 4.8/5, Fable 5, Mythos 5). Wire-only; self-gates on api/provider/model and
  // enforces the API's placement rules on the exact payload, so every other
  // model keeps the labeled user-role fallback unchanged.
  agent.streamFn = createAnthropicSystemRoleMessagesWrapper(agent.streamFn);

  // Send xAI's top-level reasoning_effort per the catalogue spec (pi-ai drops
  // the level for xai models entirely; grok-4.3 always ran at provider-default
  // low). Fixed always-on models (grok-build) never receive the param.
  agent.streamFn = createXaiEffortWrapper(agent.streamFn, thinkingLevel);

  // xAI caches prompts automatically, but its cache is server-local. Reuse
  // the stable agent session ID as the documented Chat Completions routing
  // header so later turns are sent back to the same cache server.
  agent.streamFn = createXaiPromptCacheAffinityWrapper(agent.streamFn);

  // OpenAI-Codex: rewrite reasoning.effort for the levels pi-core cannot
  // express (max), clamped to the curated ladder.
  agent.streamFn = createOpenAICodexEffortWrapper(agent.streamFn, thinkingLevel);

  // OpenAI-Codex: move the standing system prompt out of top-level
  // `instructions` into `input[0]` as a `developer` message so GPT-6.2 prefix
  // caching covers it across growing turns.
  agent.streamFn = createOpenAICodexDeveloperInstructionsWrapper(agent.streamFn);

  // Z.AI GLM-5.2: reasoning_effort high/max on top of pi-ai's binary
  // enable_thinking compat; binary GLMs pass through untouched.
  agent.streamFn = createZaiEffortWrapper(agent.streamFn, thinkingLevel);

  // Fast mode: the curated row declares the mechanism (CuratedModel.fast) and
  // the one catalogue wrapper applies it. MiniMax's faster tier is a row of its
  // own, priced as such, so it declares none.
  const fastMode = normalizeFastMode(
    (effectiveExtraParams?.fastMode ?? effectiveExtraParams?.fast_mode) as string | boolean | null | undefined,
  );
  if (fastMode) {
    log.debug(`applying catalogue fast mode for ${provider}/${modelId}`);
    agent.streamFn = createCatalogueFastModeWrapper(agent.streamFn, true, { cfg, routerAccount });
  }

  const openAIServiceTier = resolveOpenAIServiceTier(effectiveExtraParams);
  if (openAIServiceTier) {
    log.debug(`applying OpenAI service_tier=${openAIServiceTier} for ${provider}/${modelId}`);
    agent.streamFn = createOpenAIServiceTierWrapper(agent.streamFn, openAIServiceTier);
  }

  // Work around upstream pi-ai hardcoding `store: false` for Responses API.
  // Force `store=true` for direct OpenAI Responses models and auto-enable
  // server-side compaction for compatible OpenAI Responses payloads.
  agent.streamFn = createOpenAIResponsesContextManagementWrapper(agent.streamFn, effectiveExtraParams);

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

  // Outermost, so every wrapper above sees the agent's key and this rewrite
  // runs after theirs: one prompt cache key per agent and model, not per chat,
  // so a new chat reuses the cache its agent's other chats wrote (#849).
  agent.streamFn = createAgentPromptCacheKeyWrapper(agent.streamFn, agentId);
  return effectiveExtraParams;
}
