import { Type } from "@sinclair/typebox";
import {
  buildSearchCacheKey,
  connectionEndpoint,
  DEFAULT_SEARCH_COUNT,
  MAX_SEARCH_COUNT,
  isoToPerplexityDate,
  mergeScopedSearchConfig,
  normalizeFreshness,
  normalizeToIsoDate,
  readCachedSearchPayload,
  readNumberParam,
  readStringArrayParam,
  readStringParam,
  resolveProviderWebSearchPluginConfig,
  resolveSearchCacheTtlMs,
  resolveSearchCount,
  resolveSearchTimeoutSeconds,
  resolveSiteName,
  throwWebSearchApiError,
  type SearchConfigRecord,
  type WebSearchConnection,
  type WebSearchProviderPlugin,
  type WebSearchProviderToolDefinition,
  withTrustedWebSearchEndpoint,
  wrapWebContent,
  writeCachedSearchPayload,
} from "player-one/plugin-sdk/provider-web-search";
import { PERPLEXITY_BASE_URL, PERPLEXITY_PROVIDER_ID } from "../provider-catalog.js";

// Perplexity web search: Perplexity's Search API (POST /search on the API
// host), on the Perplexity connection only (Settings, Providers). The core hands
// the search that connection's key and endpoint when it runs; nothing here reads
// a key or a base URL from the config or the environment, and an OpenRouter key
// never serves it: Perplexity's Sonar on an OpenRouter key is OpenRouter's own
// search provider (extensions/openrouter), on the OpenRouter connection (plan
// one-provider-connection, phase 4).

type PerplexitySearchApiResponse = {
  results?: Array<{
    title?: string;
    url?: string;
    snippet?: string;
    date?: string;
  }>;
};

/**
 * The Search API's address: the connection's host, with the chat API's `/v1`
 * taken off (https://api.perplexity.ai/v1 searches at https://api.perplexity.ai/search).
 */
function perplexitySearchEndpoint(connection: WebSearchConnection): string {
  const base = connectionEndpoint(connection, PERPLEXITY_BASE_URL).replace(/\/v1$/i, "");
  return `${base}/search`;
}

async function runPerplexitySearchApi(params: {
  query: string;
  connection: WebSearchConnection;
  count: number;
  timeoutSeconds: number;
  country?: string;
  searchDomainFilter?: string[];
  searchRecencyFilter?: string;
  searchLanguageFilter?: string[];
  searchAfterDate?: string;
  searchBeforeDate?: string;
  maxTokens?: number;
  maxTokensPerPage?: number;
}): Promise<Array<Record<string, unknown>>> {
  const body: Record<string, unknown> = {
    query: params.query,
    max_results: params.count,
  };
  if (params.country) body.country = params.country;
  if (params.searchDomainFilter?.length) body.search_domain_filter = params.searchDomainFilter;
  if (params.searchRecencyFilter) body.search_recency_filter = params.searchRecencyFilter;
  if (params.searchLanguageFilter?.length) body.search_language_filter = params.searchLanguageFilter;
  if (params.searchAfterDate) body.search_after_date = params.searchAfterDate;
  if (params.searchBeforeDate) body.search_before_date = params.searchBeforeDate;
  if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;
  if (params.maxTokensPerPage !== undefined) body.max_tokens_per_page = params.maxTokensPerPage;

  return withTrustedWebSearchEndpoint(
    {
      url: perplexitySearchEndpoint(params.connection),
      timeoutSeconds: params.timeoutSeconds,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${params.connection.apiKey}`,
          "HTTP-Referer": "https://1p.dev",
          "X-Title": "Player One Web Search",
        },
        body: JSON.stringify(body),
      },
    },
    async (res) => {
      if (!res.ok) {
        return await throwWebSearchApiError(res, "Perplexity Search");
      }
      const data = (await res.json()) as PerplexitySearchApiResponse;
      return (data.results ?? []).map((entry) => ({
        title: entry.title ? wrapWebContent(entry.title, "web_search") : "",
        url: entry.url ?? "",
        description: entry.snippet ? wrapWebContent(entry.snippet, "web_search") : "",
        published: entry.date ?? undefined,
        siteName: resolveSiteName(entry.url) || undefined,
      }));
    },
  );
}

function createPerplexitySchema() {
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
    country: Type.Optional(Type.String({ description: "2-letter country code." })),
    language: Type.Optional(Type.String({ description: "ISO 639-1 language code." })),
    date_after: Type.Optional(Type.String({ description: "Only results published after this date (YYYY-MM-DD)." })),
    date_before: Type.Optional(Type.String({ description: "Only results published before this date (YYYY-MM-DD)." })),
    domain_filter: Type.Optional(Type.Array(Type.String(), { description: "Domain filter (max 20)." })),
    max_tokens: Type.Optional(
      Type.Number({
        description: "Total content budget across all results.",
        minimum: 1,
        maximum: 1000000,
      }),
    ),
    max_tokens_per_page: Type.Optional(
      Type.Number({
        description: "Max tokens extracted per page.",
        minimum: 1,
      }),
    ),
  });
}

function createPerplexityToolDefinition(searchConfig?: SearchConfigRecord): WebSearchProviderToolDefinition {
  return {
    description:
      "Search the web using the Perplexity Search API. Returns ranked results with snippets, and supports country, language, date and domain filters.",
    parameters: createPerplexitySchema(),
    execute: async (args, connection) => {
      if (!connection) {
        throw new Error("web_search (perplexity) ran without its connection");
      }
      const params = args as Record<string, unknown>;
      const query = readStringParam(params, "query", { required: true });
      const count = readNumberParam(params, "count", { integer: true }) ?? searchConfig?.maxResults ?? undefined;
      const rawFreshness = readStringParam(params, "freshness");
      const freshness = rawFreshness ? normalizeFreshness(rawFreshness, "perplexity") : undefined;
      if (rawFreshness && !freshness) {
        return {
          error: "invalid_freshness",
          message: "freshness must be day, week, month, or year.",
        };
      }

      const country = readStringParam(params, "country");
      const language = readStringParam(params, "language");
      const rawDateAfter = readStringParam(params, "date_after");
      const rawDateBefore = readStringParam(params, "date_before");
      const domainFilter = readStringArrayParam(params, "domain_filter");
      const maxTokens = readNumberParam(params, "max_tokens", { integer: true });
      const maxTokensPerPage = readNumberParam(params, "max_tokens_per_page", { integer: true });

      if (language && !/^[a-z]{2}$/i.test(language)) {
        return {
          error: "invalid_language",
          message: "language must be a 2-letter ISO 639-1 code like 'en', 'de', or 'fr'.",
        };
      }
      if (rawFreshness && (rawDateAfter || rawDateBefore)) {
        return {
          error: "conflicting_time_filters",
          message:
            "freshness and date_after/date_before cannot be used together. Use either freshness (day/week/month/year) or a date range (date_after/date_before), not both.",
        };
      }
      const dateAfter = rawDateAfter ? normalizeToIsoDate(rawDateAfter) : undefined;
      const dateBefore = rawDateBefore ? normalizeToIsoDate(rawDateBefore) : undefined;
      if (rawDateAfter && !dateAfter) {
        return {
          error: "invalid_date",
          message: "date_after must be YYYY-MM-DD format.",
        };
      }
      if (rawDateBefore && !dateBefore) {
        return {
          error: "invalid_date",
          message: "date_before must be YYYY-MM-DD format.",
        };
      }
      if (dateAfter && dateBefore && dateAfter > dateBefore) {
        return {
          error: "invalid_date_range",
          message: "date_after must be before date_before.",
        };
      }
      if (domainFilter?.length) {
        const hasDeny = domainFilter.some((entry) => entry.startsWith("-"));
        const hasAllow = domainFilter.some((entry) => !entry.startsWith("-"));
        if (hasDeny && hasAllow) {
          return {
            error: "invalid_domain_filter",
            message:
              "domain_filter cannot mix allowlist and denylist entries. Use either all positive entries (allowlist) or all entries prefixed with '-' (denylist).",
          };
        }
        if (domainFilter.length > 20) {
          return {
            error: "invalid_domain_filter",
            message: "domain_filter supports a maximum of 20 domains.",
          };
        }
      }

      const endpoint = perplexitySearchEndpoint(connection);
      const searchCount = resolveSearchCount(count, DEFAULT_SEARCH_COUNT);
      const cacheKey = buildSearchCacheKey([
        "perplexity",
        endpoint,
        query,
        searchCount,
        country,
        language,
        freshness,
        dateAfter,
        dateBefore,
        domainFilter?.join(","),
        maxTokens,
        maxTokensPerPage,
      ]);
      const cached = readCachedSearchPayload(cacheKey);
      if (cached) {
        return cached;
      }

      const start = Date.now();
      const results = await runPerplexitySearchApi({
        query,
        connection,
        count: searchCount,
        timeoutSeconds: resolveSearchTimeoutSeconds(searchConfig),
        country: country ?? undefined,
        searchDomainFilter: domainFilter,
        searchRecencyFilter: freshness,
        searchLanguageFilter: language ? [language] : undefined,
        searchAfterDate: dateAfter ? isoToPerplexityDate(dateAfter) : undefined,
        searchBeforeDate: dateBefore ? isoToPerplexityDate(dateBefore) : undefined,
        maxTokens: maxTokens ?? undefined,
        maxTokensPerPage: maxTokensPerPage ?? undefined,
      });
      const payload = {
        query,
        provider: "perplexity",
        count: results.length,
        tookMs: Date.now() - start,
        externalContent: {
          untrusted: true,
          source: "web_search",
          provider: "perplexity",
          wrapped: true,
        },
        results,
      };
      writeCachedSearchPayload(cacheKey, payload, resolveSearchCacheTtlMs(searchConfig));
      return payload;
    },
  };
}

export function createPerplexityWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "perplexity",
    label: "Perplexity Search",
    hint: "Runs on the Perplexity connection · structured results",
    connection: PERPLEXITY_PROVIDER_ID,
    autoDetectOrder: 50,
    createTool: (ctx) =>
      createPerplexityToolDefinition(
        mergeScopedSearchConfig(
          ctx.searchConfig as SearchConfigRecord | undefined,
          "perplexity",
          resolveProviderWebSearchPluginConfig(ctx.config, "perplexity"),
        ) as SearchConfigRecord | undefined,
      ),
  };
}

export const __testing = {
  perplexitySearchEndpoint,
  normalizeToIsoDate,
  isoToPerplexityDate,
} as const;
