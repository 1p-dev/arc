import { Type } from "@sinclair/typebox";
import {
  buildSearchCacheKey,
  buildUnsupportedSearchFilterResponse,
  connectionEndpoint,
  DEFAULT_SEARCH_COUNT,
  MAX_SEARCH_COUNT,
  readCachedSearchPayload,
  readNumberParam,
  readStringParam,
  mergeScopedSearchConfig,
  resolveProviderWebSearchPluginConfig,
  resolveSearchCacheTtlMs,
  resolveSearchCount,
  resolveSearchTimeoutSeconds,
  type SearchConfigRecord,
  type WebSearchProviderPlugin,
  type WebSearchProviderToolDefinition,
  writeCachedSearchPayload,
} from "player-one/plugin-sdk/provider-web-search";
import {
  buildXaiWebSearchPayload,
  extractXaiWebSearchContent,
  requestXaiWebSearch,
  resolveXaiInlineCitations,
  resolveXaiSearchConfig,
  resolveXaiWebSearchModel,
  XAI_DEFAULT_BASE_URL,
} from "./web-search-shared.js";

function createGrokSchema() {
  return Type.Object({
    query: Type.String({ description: "Search query string." }),
    count: Type.Optional(
      Type.Number({
        description: "Number of results to return (1-10).",
        minimum: 1,
        maximum: MAX_SEARCH_COUNT,
      }),
    ),
    country: Type.Optional(Type.String({ description: "Not supported by Grok." })),
    language: Type.Optional(Type.String({ description: "Not supported by Grok." })),
    freshness: Type.Optional(Type.String({ description: "Not supported by Grok." })),
    date_after: Type.Optional(Type.String({ description: "Not supported by Grok." })),
    date_before: Type.Optional(Type.String({ description: "Not supported by Grok." })),
  });
}

function createGrokToolDefinition(searchConfig?: SearchConfigRecord): WebSearchProviderToolDefinition {
  return {
    description:
      "Search the web using xAI Grok. Returns AI-synthesized answers with citations from real-time web search.",
    parameters: createGrokSchema(),
    execute: async (args, connection) => {
      if (!connection) {
        throw new Error("web_search (grok) ran without its connection");
      }
      const params = args as Record<string, unknown>;
      const unsupportedResponse = buildUnsupportedSearchFilterResponse(params, "grok");
      if (unsupportedResponse) {
        return unsupportedResponse;
      }

      const query = readStringParam(params, "query", { required: true });
      const count = readNumberParam(params, "count", { integer: true }) ?? searchConfig?.maxResults ?? undefined;
      const model = resolveXaiWebSearchModel(searchConfig);
      const inlineCitations = resolveXaiInlineCitations(searchConfig);
      const cacheKey = buildSearchCacheKey([
        "grok",
        connectionEndpoint(connection, XAI_DEFAULT_BASE_URL),
        query,
        resolveSearchCount(count, DEFAULT_SEARCH_COUNT),
        model,
        inlineCitations,
      ]);
      const cached = readCachedSearchPayload(cacheKey);
      if (cached) {
        return cached;
      }

      const start = Date.now();
      const result = await requestXaiWebSearch({
        query,
        connection,
        model,
        timeoutSeconds: resolveSearchTimeoutSeconds(searchConfig),
        inlineCitations,
      });
      const payload = buildXaiWebSearchPayload({
        query,
        provider: "grok",
        model,
        tookMs: Date.now() - start,
        content: result.content,
        citations: result.citations,
        inlineCitations: result.inlineCitations,
      });
      writeCachedSearchPayload(cacheKey, payload, resolveSearchCacheTtlMs(searchConfig));
      return payload;
    },
  };
}

export function createGrokWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "grok",
    label: "Grok (xAI)",
    hint: "Runs on the xAI connection · xAI web-grounded responses",
    connection: "xai",
    autoDetectOrder: 30,
    createTool: (ctx) =>
      createGrokToolDefinition(
        mergeScopedSearchConfig(
          ctx.searchConfig as SearchConfigRecord | undefined,
          "grok",
          resolveProviderWebSearchPluginConfig(ctx.config, "xai"),
        ) as SearchConfigRecord | undefined,
      ),
  };
}

export const __testing = {
  resolveGrokModel: (grok?: Record<string, unknown>) => resolveXaiWebSearchModel(grok ? { grok } : undefined),
  resolveGrokInlineCitations: (grok?: Record<string, unknown>) =>
    resolveXaiInlineCitations(grok ? { grok } : undefined),
  extractGrokContent: extractXaiWebSearchContent,
  extractXaiWebSearchContent,
  resolveXaiInlineCitations,
  resolveXaiSearchConfig,
  resolveXaiWebSearchModel,
  requestXaiWebSearch,
  buildXaiWebSearchPayload,
} as const;
