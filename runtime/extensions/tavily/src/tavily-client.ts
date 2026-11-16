import {
  connectionEndpoint,
  DEFAULT_CACHE_TTL_MINUTES,
  normalizeCacheKey,
  postTrustedWebToolsJson,
  readCache,
  resolveCacheTtlMs,
  writeCache,
  type WebSearchConnection,
} from "player-one/plugin-sdk/provider-web-search";
import { wrapExternalContent, wrapWebContent } from "player-one/plugin-sdk/security-runtime";
import {
  DEFAULT_TAVILY_BASE_URL,
  resolveTavilyExtractTimeoutSeconds,
  resolveTavilySearchTimeoutSeconds,
} from "./config.js";

const SEARCH_CACHE = new Map<string, { value: Record<string, unknown>; expiresAt: number; insertedAt: number }>();
const EXTRACT_CACHE = new Map<string, { value: Record<string, unknown>; expiresAt: number; insertedAt: number }>();
const DEFAULT_SEARCH_COUNT = 5;

// Wire code only: the caller hands over the Tavily connection's key and endpoint.

export type TavilySearchParams = {
  connection: WebSearchConnection;
  query: string;
  searchDepth?: string;
  topic?: string;
  maxResults?: number;
  includeAnswer?: boolean;
  timeRange?: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  timeoutSeconds?: number;
};

export type TavilyExtractParams = {
  connection: WebSearchConnection;
  urls: string[];
  query?: string;
  extractDepth?: string;
  chunksPerSource?: number;
  includeImages?: boolean;
  timeoutSeconds?: number;
};

/** The connection's endpoint (a reverse-proxy path prefix kept) with Tavily's path after it. */
function tavilyEndpoint(connection: WebSearchConnection, pathname: string): string {
  return `${connectionEndpoint(connection, DEFAULT_TAVILY_BASE_URL)}${pathname}`;
}

export async function runTavilySearch(params: TavilySearchParams): Promise<Record<string, unknown>> {
  const count =
    typeof params.maxResults === "number" && Number.isFinite(params.maxResults)
      ? Math.max(1, Math.min(20, Math.floor(params.maxResults)))
      : DEFAULT_SEARCH_COUNT;
  const timeoutSeconds = resolveTavilySearchTimeoutSeconds(params.timeoutSeconds);
  const url = tavilyEndpoint(params.connection, "/search");

  const cacheKey = normalizeCacheKey(
    JSON.stringify({
      type: "tavily-search",
      q: params.query,
      count,
      url,
      searchDepth: params.searchDepth,
      topic: params.topic,
      includeAnswer: params.includeAnswer,
      timeRange: params.timeRange,
      includeDomains: params.includeDomains,
      excludeDomains: params.excludeDomains,
    }),
  );
  const cached = readCache(SEARCH_CACHE, cacheKey);
  if (cached) {
    return { ...cached.value, cached: true };
  }

  const body: Record<string, unknown> = {
    query: params.query,
    max_results: count,
  };
  if (params.searchDepth) body.search_depth = params.searchDepth;
  if (params.topic) body.topic = params.topic;
  if (params.includeAnswer) body.include_answer = true;
  if (params.timeRange) body.time_range = params.timeRange;
  if (params.includeDomains?.length) body.include_domains = params.includeDomains;
  if (params.excludeDomains?.length) body.exclude_domains = params.excludeDomains;

  const start = Date.now();
  const payload = await postTrustedWebToolsJson(
    {
      url,
      timeoutSeconds,
      apiKey: params.connection.apiKey, // secret-scan-ok: inert fixture or the connection's key passed on
      body,
      errorLabel: "Tavily Search",
    },
    async (response) => (await response.json()) as Record<string, unknown>,
  );

  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const results = rawResults.map((r: Record<string, unknown>) => ({
    title: typeof r.title === "string" ? wrapWebContent(r.title, "web_search") : "",
    url: typeof r.url === "string" ? r.url : "",
    snippet: typeof r.content === "string" ? wrapWebContent(r.content, "web_search") : "",
    score: typeof r.score === "number" ? r.score : undefined,
    ...(typeof r.published_date === "string" ? { published: r.published_date } : {}),
  }));

  const result: Record<string, unknown> = {
    query: params.query,
    provider: "tavily",
    count: results.length,
    tookMs: Date.now() - start,
    externalContent: {
      untrusted: true,
      source: "web_search",
      provider: "tavily",
      wrapped: true,
    },
    results,
  };
  if (typeof payload.answer === "string" && payload.answer) {
    result.answer = wrapWebContent(payload.answer, "web_search");
  }

  writeCache(SEARCH_CACHE, cacheKey, result, resolveCacheTtlMs(undefined, DEFAULT_CACHE_TTL_MINUTES));
  return result;
}

export async function runTavilyExtract(params: TavilyExtractParams): Promise<Record<string, unknown>> {
  const url = tavilyEndpoint(params.connection, "/extract");
  const timeoutSeconds = resolveTavilyExtractTimeoutSeconds(params.timeoutSeconds);

  const cacheKey = normalizeCacheKey(
    JSON.stringify({
      type: "tavily-extract",
      urls: params.urls,
      url,
      query: params.query,
      extractDepth: params.extractDepth,
      chunksPerSource: params.chunksPerSource,
      includeImages: params.includeImages,
    }),
  );
  const cached = readCache(EXTRACT_CACHE, cacheKey);
  if (cached) {
    return { ...cached.value, cached: true };
  }

  const body: Record<string, unknown> = { urls: params.urls };
  if (params.query) body.query = params.query;
  if (params.extractDepth) body.extract_depth = params.extractDepth;
  if (params.chunksPerSource) body.chunks_per_source = params.chunksPerSource;
  if (params.includeImages) body.include_images = true;

  const start = Date.now();
  const payload = await postTrustedWebToolsJson(
    {
      url,
      timeoutSeconds,
      apiKey: params.connection.apiKey, // secret-scan-ok: inert fixture or the connection's key passed on
      body,
      errorLabel: "Tavily Extract",
    },
    async (response) => (await response.json()) as Record<string, unknown>,
  );

  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const results = rawResults.map((r: Record<string, unknown>) => ({
    url: typeof r.url === "string" ? r.url : "",
    rawContent:
      typeof r.raw_content === "string"
        ? wrapExternalContent(r.raw_content, { source: "web_fetch", includeWarning: false })
        : "",
    ...(typeof r.content === "string"
      ? { content: wrapExternalContent(r.content, { source: "web_fetch", includeWarning: false }) }
      : {}),
    ...(Array.isArray(r.images)
      ? {
          images: (r.images as string[]).map((img) =>
            wrapExternalContent(String(img), { source: "web_fetch", includeWarning: false }),
          ),
        }
      : {}),
  }));

  const failedResults = Array.isArray(payload.failed_results) ? payload.failed_results : [];

  const result: Record<string, unknown> = {
    provider: "tavily",
    count: results.length,
    tookMs: Date.now() - start,
    externalContent: {
      untrusted: true,
      source: "web_fetch",
      provider: "tavily",
      wrapped: true,
    },
    results,
    ...(failedResults.length > 0 ? { failedResults } : {}),
  };

  writeCache(EXTRACT_CACHE, cacheKey, result, resolveCacheTtlMs(undefined, DEFAULT_CACHE_TTL_MINUTES));
  return result;
}
