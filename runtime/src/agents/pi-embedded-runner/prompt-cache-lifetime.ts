import { curatedSupportsExplicitPromptCacheMode } from "../../catalog/curated-models.js";
import { OPENAI_PROMPT_CACHE_TTL, type PromptCacheOptions } from "../openai-ws-connection.js";
import { resolveProviderCapabilities, type ProviderPromptCachePolicy } from "../provider-capabilities.js";
import { resolveCuratedCanonicalTarget } from "../providers/discovered-model-metadata.js";
import { resolveCacheRetention } from "./anthropic-stream-wrappers.js";
import { BEDROCK_CONVERSE_API, planBedrockRequest } from "./bedrock-request-shape.js";
import {
  appliesAnthropicNativeCacheControl,
  isInterimAnthropicMessagesCuratedModel,
  resolveAnthropicNativeCacheControl,
  resolveExplicitGenericAnthropicCacheRetention,
} from "./proxy-stream-wrappers.js";

// How long a provider keeps a request in its prompt cache after the request
// starts, for one route (private-repo/1p/plans/session-compaction-strategies/sections/01-every-provider.md,
// "The cache lifetime resolver"). Driven by `ProviderCapabilities.promptCachePolicy`,
// wire API traits, and catalogue metadata rather than a hardcoded provider switch.

/**
 * A lifetime in milliseconds; "unknown" where a cache exists but no lifetime
 * is published, or the provider was never researched; "none" where nothing is
 * cached.
 */
export type PromptCacheLifetime = number | "unknown" | "none";

export type PromptCacheRoute = {
  provider: string;
  modelId: string;
  /** The transport: the model's `api`. */
  api: string;
  /** What the request asks for: the params the turn's stream wrappers read, the row's merged with the operator's. */
  requestParams: Record<string, unknown> | undefined;
};

type CacheRetention = NonNullable<ReturnType<typeof resolveCacheRetention>>;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const CLAUDE_TTL_MS = { "5m": 5 * MINUTE_MS, "1h": HOUR_MS } as const;
const OPENAI_TTL_MS: Record<NonNullable<PromptCacheOptions["ttl"]>, number> = { "30m": 30 * MINUTE_MS };
const OPENAI_IN_MEMORY_MS = 5 * MINUTE_MS;
const OPENAI_EXTENDED_MS = 30 * MINUTE_MS;
const MAX_FIXED_POLICY_LIFETIME_MS = 2 * HOUR_MS;
const AZURE_OPENAI_LIFETIME_MS = 5 * MINUTE_MS;

/**
 * The longest lifetime the resolver answers, on any route: a request older
 * than this is in no provider's cache. The idle timer re-arms after a restart
 * only for sessions active within it (gateway/idle-compaction.ts).
 */
export const LONGEST_PROMPT_CACHE_LIFETIME_MS = Math.max(
  ...Object.values(CLAUDE_TTL_MS),
  ...Object.values(OPENAI_TTL_MS),
  OPENAI_IN_MEMORY_MS,
  OPENAI_EXTENDED_MS,
  MAX_FIXED_POLICY_LIFETIME_MS,
  AZURE_OPENAI_LIFETIME_MS,
);

function claudeMarkLifetime(mark: { ttl?: "5m" | "1h" }): number {
  return CLAUDE_TTL_MS[mark.ttl ?? "5m"];
}

/** pi-ai's own Claude marks for a retention: none, no ttl for "short", `ttl: "1h"` for "long". */
function claudeRetentionLifetime(retention: CacheRetention): PromptCacheLifetime {
  return retention === "none" ? "none" : CLAUDE_TTL_MS[retention === "long" ? "1h" : "5m"];
}

function claudeLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  const native = appliesAnthropicNativeCacheControl(route.provider, route.modelId, route.api)
    ? resolveAnthropicNativeCacheControl(route.requestParams)
    : undefined;
  if (native) {
    return claudeMarkLifetime(native);
  }
  return claudeRetentionLifetime(resolveCacheRetention(route.requestParams, route.provider, route.modelId) ?? "short");
}

function bedrockLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  if (route.api !== BEDROCK_CONVERSE_API) {
    return "unknown";
  }
  if (resolveCacheRetention(route.requestParams, route.provider) === "none") {
    return "none";
  }
  const plan = planBedrockRequest({ provider: route.provider, id: route.modelId });
  if (!plan) {
    return "unknown";
  }
  return plan.cachePoint ? claudeMarkLifetime(plan.cachePoint) : "none";
}

function openAiLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  if (route.api !== "openai-responses") {
    return "unknown";
  }
  const retention = resolveCacheRetention(route.requestParams, route.provider, route.modelId) ?? "short";
  const curatedTarget = resolveCuratedCanonicalTarget(route.provider, route.modelId);
  const effectiveProvider = curatedTarget?.provider ?? route.provider;
  const effectiveModelId = curatedTarget?.modelId ?? route.modelId;
  if (curatedSupportsExplicitPromptCacheMode(effectiveProvider, effectiveModelId)) {
    return retention === "none" ? "none" : OPENAI_TTL_MS[OPENAI_PROMPT_CACHE_TTL];
  }
  return retention === "long" ? OPENAI_EXTENDED_MS : OPENAI_IN_MEMORY_MS;
}

function evaluatePromptCachePolicy(policy: ProviderPromptCachePolicy, route: PromptCacheRoute): PromptCacheLifetime {
  if (policy === "none") {
    return "none";
  }
  if (policy === "anthropic-native") {
    return route.api === "anthropic-messages" ? claudeLifetime(route) : "unknown";
  }
  if (policy === "bedrock-converse") {
    return bedrockLifetime(route);
  }
  if (policy === "openai-responses") {
    return openAiLifetime(route);
  }
  if (policy === "openrouter-claude") {
    return route.modelId.toLowerCase().startsWith("anthropic/") ? CLAUDE_TTL_MS["5m"] : "unknown";
  }
  if (typeof policy === "object" && policy.kind === "fixed") {
    if (policy.cachedModelIds) {
      return policy.cachedModelIds.includes(route.modelId.toLowerCase()) ? policy.ms : "none";
    }
    return policy.ms;
  }
  return "unknown";
}

/** How long the provider keeps a request in its cache after the request starts, for this route. */
export function resolvePromptCacheLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  // Azure's adapter talks to Azure OpenAI alone, under whatever provider id the operator gave it.
  if (route.api === "azure-openai-responses") {
    return AZURE_OPENAI_LIFETIME_MS;
  }

  const policy = resolveProviderCapabilities(route.provider).promptCachePolicy;
  if (policy !== "unknown") {
    return evaluatePromptCachePolicy(policy, route);
  }

  const curatedTarget = resolveCuratedCanonicalTarget(route.provider, route.modelId);
  if (curatedTarget) {
    const targetPolicy = resolveProviderCapabilities(curatedTarget.provider).promptCachePolicy;
    if (targetPolicy === "anthropic-native" || targetPolicy === "openai-responses") {
      return evaluatePromptCachePolicy(targetPolicy, route);
    }
    return "unknown";
  }

  // INTERIM: non-delegated custom anthropic-messages endpoints (PR #614)
  // confirmed cache reads within seconds but not 1h TTL retention, so report
  // the proven default 5m Claude cache lifetime (safe for idle compaction).
  if (!isInterimAnthropicMessagesCuratedModel(route.provider, route.api, route.modelId)) {
    return "unknown";
  }
  return resolveExplicitGenericAnthropicCacheRetention(route.requestParams) === "none"
    ? "unknown"
    : CLAUDE_TTL_MS["5m"];
}
