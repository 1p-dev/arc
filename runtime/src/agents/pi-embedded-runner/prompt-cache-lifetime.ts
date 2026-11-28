import { curatedSupportsExplicitPromptCacheMode } from "../../catalog/curated-models.js";
import { OPENAI_PROMPT_CACHE_TTL, type PromptCacheOptions } from "../openai-ws-connection.js";
import { resolveEffectiveModelIdentity } from "../providers/router-feature-carry.js";
import { resolveCacheRetention } from "./anthropic-stream-wrappers.js";
import { BEDROCK_CONVERSE_API, planBedrockRequest } from "./bedrock-request-shape.js";
import {
  appliesAnthropicNativeCacheControl,
  isInterimAnthropicMessagesCuratedModel,
  isOpenRouterAnthropicModel,
  OPENROUTER_ANTHROPIC_CACHE_CONTROL,
  resolveAnthropicNativeCacheControl,
  resolveExplicitGenericAnthropicCacheRetention,
} from "./proxy-stream-wrappers.js";

// How long a provider keeps a request in its prompt cache after the request
// starts, for one route (private-repo/1p/plans/session-compaction-strategies/sections/01-every-provider.md,
// "The cache lifetime resolver"). The only place that knows.
//
// What a request asks for is read from the code that builds it: the wrappers
// that place each provider's cache marks, and the operator's cache setting as
// resolveCacheRetention passes it on. Each figure is the provider's own page,
// read 2026-11-12, quoted beside it. Every provider with a figure restarts the
// lifetime on a read, so it counts from the session's latest request.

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

// https://platform.claude.com/docs/en/build-with-claude/prompt-caching: "By default, the cache has a 5-minute
// lifetime. The cache is refreshed for no additional cost each time the cached content is used", and `"ttl": "1h"`
// asks for an hour. The same on Vertex
// (https://docs.cloud.google.com/vertex-ai/generative-ai/docs/partner-models/claude/prompt-caching: "By default, the
// cache has a five-minute lifetime"; "You can extend the TTL to one hour by setting "ttl": "1h"") and on Bedrock
// (https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html: "If no ttl value is provided, the default
// 5-minute caching behavior applies"; the TTL "resets with each successful cache hit").
const CLAUDE_TTL_MS = { "5m": 5 * MINUTE_MS, "1h": HOUR_MS } as const;

// https://developers.openai.com/api/docs/guides/prompt-caching, "GPT-5.6 and later": `"30m"` is the default
// minimum lifetime, "Omitting both settings preserves the default "30m" behavior", and "A 30-minute read refreshes
// coverage to at least 30 minutes after that read."
const OPENAI_TTL_MS: Record<NonNullable<PromptCacheOptions["ttl"]>, number> = { "30m": 30 * MINUTE_MS };
// The same page, "Earlier models": "`in_memory`: Entries typically remain active for around 5 to 10 minutes of
// inactivity, up to one hour". The low end is taken.
const OPENAI_IN_MEMORY_MS = 5 * MINUTE_MS;
// The same page: "`24h`: Extended retention typically keeps entries available for around 30 minutes and can retain
// them for up to 24 hours." Thirty minutes, not a day.
const OPENAI_EXTENDED_MS = 30 * MINUTE_MS;

// https://openrouter.ai/docs/features/prompt-caching, for Claude: "By default, the cache expires after 5 minutes".
// Its marks are Anthropic's, so the lifetime is read from them as Anthropic's is.

// https://console.groq.com/docs/prompt-caching: "All cached data automatically expires after 2 hours without use",
// and "Prompt caching is currently only supported for the following models": these three.
const GROQ_LIFETIME_MS = 2 * HOUR_MS;
const GROQ_CACHED_MODELS: ReadonlySet<string> = new Set([
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-safeguard-20b",
]);

// https://platform.kimi.ai/docs/guide/context-caching.md, for Moonshot's open platform: "When `prompt_cache_options`
// is omitted, the system uses the `5m` TTL by default", and "each hit resets the validity". Player One sends no
// `prompt_cache_options`: resolveCacheRetention does not pass the operator's setting to this provider.
const MOONSHOT_LIFETIME_MS = 5 * MINUTE_MS;

// https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/prompt-caching (updated 2026-11-06), read 2026-11-12,
// for Azure OpenAI. Earlier models, in memory: "The system typically clears caches within 5 to 10 minutes of inactivity
// and always removes them within one hour of the cache's last use"; extended retention, gpt-5.5's default, "keeps
// cached prefixes active for longer, up to a maximum of 24 hours", with no typical figure. GPT-5.6 and later: "Set
// `prompt_cache_options.ttl` to `30m` (the default)", and "A cached prefix remains eligible for reuse for at least the
// selected TTL". pi-ai's Azure adapter sends neither field, so each model gets its default. Five minutes is the low end
// that holds for every model: Azure's rows are not curated, so nothing says which family a deployment serves.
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
  GROQ_LIFETIME_MS,
  MOONSHOT_LIFETIME_MS,
  AZURE_OPENAI_LIFETIME_MS,
);

// Researched and found to publish no lifetime, so "unknown" like any provider not listed here: google (implicit
// caching, https://aistudio.google.com/docs/caching), google-vertex (Gemini on Vertex, implicit caching:
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/context-cache/context-cache-overview, read 2026-11-12, "A
// cached prefix expires no later than 24 hours after it's created, and most entries are evicted earlier"; the explicit
// cache, 60 minutes by default, is one pi-ai never creates), xai ("can be evicted at any time",
// https://docs.x.ai/developers/advanced-api-usage/prompt-caching/how-it-works), mistral on either API
// (https://docs.mistral.ai/studio/conversations/advanced/prompt-caching, read again 2026-11-12: a cache key and
// 64-token blocks, no lifetime), zai (https://docs.z.ai/guides/capabilities/cache), deepseek ("a few hours to a few
// days", https://api-docs.deepseek.com/guides/kv_cache), openai-codex, OpenRouter's upstreams other than Claude, and
// kimi (Kimi Code, a separate service from Moonshot's open platform, documents no cache).

function claudeMarkLifetime(mark: { ttl?: "5m" | "1h" }): number {
  return CLAUDE_TTL_MS[mark.ttl ?? "5m"];
}

/** pi-ai's own Claude marks for a retention: none, no ttl for "short", `ttl: "1h"` for "long" (anthropic-messages getCacheControl). */
function claudeRetentionLifetime(retention: CacheRetention): PromptCacheLifetime {
  return retention === "none" ? "none" : CLAUDE_TTL_MS[retention === "long" ? "1h" : "5m"];
}

/**
 * Anthropic direct and Claude on Vertex. The row's own mark where the native
 * wrapper applies it, which it does on both; otherwise pi-ai's marks, from the
 * operator's setting where it reaches the request, else pi-ai's default,
 * "short". The operator's generic setting never reaches a Vertex request, so
 * there it turns the row's mark off and leaves pi-ai's five minutes.
 */
function claudeLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  const native = appliesAnthropicNativeCacheControl(route.provider, route.modelId, route.api)
    ? resolveAnthropicNativeCacheControl(route.requestParams)
    : undefined;
  if (native) {
    return claudeMarkLifetime(native);
  }
  return claudeRetentionLifetime(resolveCacheRetention(route.requestParams, route.provider, route.modelId) ?? "short");
}

/** Bedrock: the row's cache points, as createBedrockRequestShapeWrapper places them. */
function bedrockLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  if (route.api !== BEDROCK_CONVERSE_API) {
    return "unknown";
  }
  // The operator's explicit "none" turns the row's cache points off.
  if (resolveCacheRetention(route.requestParams, route.provider) === "none") {
    return "none";
  }
  const plan = planBedrockRequest({ provider: route.provider, id: route.modelId });
  if (!plan) {
    // An id the catalogue does not carry is not shaped from a row, and is not dispatched.
    return "unknown";
  }
  // A row with no cache points has them all removed: its notes record no cache read on Converse.
  return plan.cachePoint ? claudeMarkLifetime(plan.cachePoint) : "none";
}

/** OpenAI direct, over WebSocket or HTTP: both send the same retention fields. */
function openAiLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  if (route.api !== "openai-responses") {
    return "unknown";
  }
  const retention = resolveCacheRetention(route.requestParams, route.provider, route.modelId) ?? "short";
  const identity = resolveEffectiveModelIdentity({ provider: route.provider, modelId: route.modelId });
  if (curatedSupportsExplicitPromptCacheMode(identity.effectiveProvider, identity.effectiveModelId)) {
    // "none" sends explicit mode with no breakpoint: "When no explicit breakpoints are placed, the request does not
    // use prompt caching or create cache writes." Otherwise the WebSocket transport asks for OPENAI_PROMPT_CACHE_TTL,
    // and HTTP asks for nothing, which keeps the same default.
    return retention === "none" ? "none" : OPENAI_TTL_MS[OPENAI_PROMPT_CACHE_TTL];
  }
  // Earlier models cache automatically ("Prompt caching is enabled by default"); "none" only drops the cache key.
  return retention === "long" ? OPENAI_EXTENDED_MS : OPENAI_IN_MEMORY_MS;
}

/** How long the provider keeps a request in its cache after the request starts, for this route. */
export function resolvePromptCacheLifetime(route: PromptCacheRoute): PromptCacheLifetime {
  // Azure's adapter talks to Azure OpenAI alone, under whatever provider id the operator gave it.
  if (route.api === "azure-openai-responses") {
    return AZURE_OPENAI_LIFETIME_MS;
  }
  switch (route.provider) {
    case "anthropic":
    case "anthropic-vertex":
      return route.api === "anthropic-messages" ? claudeLifetime(route) : "unknown";
    case "amazon-bedrock":
      return bedrockLifetime(route);
    case "openai":
      return openAiLifetime(route);
    case "openrouter":
      return isOpenRouterAnthropicModel(route.provider, route.modelId)
        ? claudeMarkLifetime(OPENROUTER_ANTHROPIC_CACHE_CONTROL)
        : "unknown";
    case "groq":
      return GROQ_CACHED_MODELS.has(route.modelId.toLowerCase()) ? GROQ_LIFETIME_MS : "none";
    case "moonshot":
      return MOONSHOT_LIFETIME_MS;
    case "cloud-ollama":
      // https://docs.ollama.com/cloud documents no cache.
      return "none";
    default: {
      const identity = resolveEffectiveModelIdentity({ provider: route.provider, modelId: route.modelId });
      if (identity.isDelegated) {
        if (identity.routerCapabilities?.promptCache === "dropped") {
          return "none";
        }
        if (identity.effectiveProvider === "anthropic") {
          if (route.api !== "anthropic-messages" || identity.routerCapabilities?.nativeAnthropicWire === "dropped") {
            return "unknown";
          }
          return claudeLifetime(route);
        }
        if (identity.effectiveProvider === "openai") {
          return openAiLifetime(route);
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
  }
}
