import { Type } from "@sinclair/typebox";
import { curatedDefaultFor, curatedDispatchModelId } from "player-one/plugin-sdk/curated-models";
import {
  buildSearchCacheKey,
  connectionEndpoint,
  MAX_SEARCH_COUNT,
  normalizeFreshness,
  readCachedSearchPayload,
  readStringParam,
  resolveProviderWebSearchPluginConfig,
  resolveSearchCacheTtlMs,
  resolveSearchTimeoutSeconds,
  throwWebSearchApiError,
  type SearchConfigRecord,
  type WebSearchConnection,
  type WebSearchProviderPlugin,
  type WebSearchProviderToolDefinition,
  withTrustedWebSearchEndpoint,
  wrapWebContent,
  writeCachedSearchPayload,
} from "player-one/plugin-sdk/provider-web-search";
import { OPENROUTER_BASE_URL, OPENROUTER_PROVIDER_ID } from "../provider-catalog.js";

// OpenRouter's own web search: a web-grounded model (Perplexity's Sonar, the
// catalogue's OpenRouter row for web search) asked through OpenRouter's chat
// completions, on the OpenRouter connection (Settings, Providers) and nothing
// else. It is where Perplexity's search on an OpenRouter key went: Perplexity's
// own search runs on the Perplexity connection only (plan
// one-provider-connection, phase 4). The one setting is the model,
// `plugins.entries.openrouter.config.webSearch.model`.

type OpenRouterSearchConfig = { model?: unknown };

type ChatCompletionsResponse = {
  choices?: Array<{
    message?: {
      content?: string;
      annotations?: Array<{
        type?: string;
        url?: string;
        url_citation?: { url?: string };
      }>;
    };
  }>;
  citations?: string[];
};

/** The configured model (as the catalogue's current id for it), else the catalogue's OpenRouter row for web search. */
function resolveOpenRouterSearchModel(config?: OpenRouterSearchConfig): string | undefined {
  const model = typeof config?.model === "string" ? config.model.trim() : "";
  return model
    ? curatedDispatchModelId(OPENROUTER_PROVIDER_ID, model)
    : curatedDefaultFor(OPENROUTER_PROVIDER_ID, "web-search");
}

/** The answer's sources: the top-level `citations`, else the message's URL annotations, once each. */
function extractOpenRouterCitations(data: ChatCompletionsResponse): string[] {
  const topLevel = (data.citations ?? []).filter(
    (url): url is string => typeof url === "string" && Boolean(url.trim()),
  );
  if (topLevel.length > 0) {
    return [...new Set(topLevel)];
  }
  const citations: string[] = [];
  for (const choice of data.choices ?? []) {
    for (const annotation of choice.message?.annotations ?? []) {
      if (annotation.type !== "url_citation") {
        continue;
      }
      const url = annotation.url_citation?.url ?? annotation.url;
      if (typeof url === "string" && url.trim()) {
        citations.push(url.trim());
      }
    }
  }
  return [...new Set(citations)];
}

async function runOpenRouterSearch(params: {
  query: string;
  connection: WebSearchConnection;
  model: string;
  timeoutSeconds: number;
  freshness?: string;
}): Promise<{ content: string; citations: string[] }> {
  const body: Record<string, unknown> = {
    model: params.model,
    messages: [{ role: "user", content: params.query }],
    ...(params.freshness ? { search_recency_filter: params.freshness } : {}),
  };
  return withTrustedWebSearchEndpoint(
    {
      url: `${connectionEndpoint(params.connection, OPENROUTER_BASE_URL)}/chat/completions`,
      timeoutSeconds: params.timeoutSeconds,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.connection.apiKey}`,
          "HTTP-Referer": "https://1p.dev",
          "X-Title": "Player One Web Search",
        },
        body: JSON.stringify(body),
      },
    },
    async (res) => {
      if (!res.ok) {
        return await throwWebSearchApiError(res, "OpenRouter");
      }
      const data = (await res.json()) as ChatCompletionsResponse;
      return {
        content: data.choices?.[0]?.message?.content ?? "No response",
        citations: extractOpenRouterCitations(data),
      };
    },
  );
}

function createOpenRouterSearchSchema() {
  return Type.Object({
    query: Type.String({ description: "Search query string." }),
    count: Type.Optional(
      Type.Number({
        description: "Number of results to return (1-10).",
        minimum: 1,
        maximum: MAX_SEARCH_COUNT,
      }),
    ),
    freshness: Type.Optional(Type.String({ description: "Filter by time: 'day' (24h), 'week', 'month', or 'year'." })),
  });
}

function createOpenRouterSearchTool(
  searchConfig: SearchConfigRecord | undefined,
  pluginConfig: OpenRouterSearchConfig | undefined,
): WebSearchProviderToolDefinition {
  return {
    description:
      "Search the web using Perplexity Sonar through OpenRouter. Returns an AI-synthesized answer with citations from web-grounded search.",
    parameters: createOpenRouterSearchSchema(),
    execute: async (args, connection) => {
      if (!connection) {
        throw new Error("web_search (openrouter) ran without its connection");
      }
      const model = resolveOpenRouterSearchModel(pluginConfig);
      if (!model) {
        return {
          error: "missing_openrouter_search_model",
          message:
            "web_search (openrouter) has no model to search with: the model catalogue names none. Set plugins.entries.openrouter.config.webSearch.model.",
        };
      }
      const query = readStringParam(args, "query", { required: true });
      const rawFreshness = readStringParam(args, "freshness");
      const freshness = rawFreshness ? normalizeFreshness(rawFreshness, "perplexity") : undefined;
      if (rawFreshness && !freshness) {
        return { error: "invalid_freshness", message: "freshness must be day, week, month, or year." };
      }
      const endpoint = connectionEndpoint(connection, OPENROUTER_BASE_URL);
      const cacheKey = buildSearchCacheKey(["openrouter", endpoint, model, query, freshness]);
      const cached = readCachedSearchPayload(cacheKey);
      if (cached) {
        return cached;
      }

      const start = Date.now();
      const result = await runOpenRouterSearch({
        query,
        connection,
        model,
        timeoutSeconds: resolveSearchTimeoutSeconds(searchConfig),
        freshness,
      });
      const payload = {
        query,
        provider: "openrouter",
        model,
        tookMs: Date.now() - start,
        externalContent: { untrusted: true, source: "web_search", provider: "openrouter", wrapped: true },
        content: wrapWebContent(result.content, "web_search"),
        citations: result.citations,
      };
      writeCachedSearchPayload(cacheKey, payload, resolveSearchCacheTtlMs(searchConfig));
      return payload;
    },
  };
}

export function createOpenRouterWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "openrouter",
    label: "OpenRouter (Perplexity Sonar)",
    hint: "Runs on the OpenRouter connection · AI-synthesized answers with citations",
    connection: OPENROUTER_PROVIDER_ID,
    autoDetectOrder: 55,
    createTool: (ctx) =>
      createOpenRouterSearchTool(
        ctx.searchConfig as SearchConfigRecord | undefined,
        resolveProviderWebSearchPluginConfig(ctx.config, OPENROUTER_PROVIDER_ID),
      ),
  };
}

export const __testing = {
  extractOpenRouterCitations,
  resolveOpenRouterSearchModel,
} as const;
