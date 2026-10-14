/**
 * Kimi web search: the Kimi Open Platform's standalone search APIs, which
 * return results with no model call.
 *
 * - Pro (`POST /v1/tools/search_pro`, the default): each result carries the
 *   page passages most relevant to the query, ranked (`chunks`). Moonshot
 *   recommends it for web-grounded Q&A, RAG and agents.
 * - Basic (`POST /v1/tools/search`): title, URL, site, date and a snippet.
 *   `tools.web.search.kimi.mode: "basic"` picks it.
 *
 * Price per call, charged only for HTTP 200 with at least one result: Basic
 * $0.002 and Pro $0.003 on api.moonshot.ai; Basic CNY 0.01 and Pro CNY 0.015 on
 * api.moonshot.cn (https://platform.kimi.ai/docs/pricing/websearch and
 * https://platform.moonshot.cn/docs/pricing/websearch, read 2026-09-25). They
 * replace the `$web_search` chat tool ($0.005 a call plus the chat tokens),
 * which Moonshot retires on 2026-10-20
 * (https://platform.kimi.ai/docs/guide/use-web-search).
 *
 * A key works only on the platform that issued it: a platform.kimi.ai key on
 * api.moonshot.ai, a China platform key on api.moonshot.cn; any other pairing
 * is a 401 (https://platform.kimi.ai/docs/api/errors). A Kimi Code
 * subscription key is not a platform key.
 *
 * The key, first found wins (#850):
 * 1. The connected Kimi API account, read through the chat provider's own
 *    credential path (its auth profile, a vault reference resolved), sent to
 *    that connection's base URL, the host chat sends the same key to: a China
 *    account searches on api.moonshot.cn, and a key for a private proxy never
 *    leaves the proxy.
 * 2. A dedicated search key (`tools.web.search.kimi.apiKey`, or the plugin's
 *    `webSearch.apiKey`), sent to `tools.web.search.kimi.baseUrl` or the
 *    international platform.
 * 3. `MOONSHOT_API_KEY`, the same way, unless an account is connected but
 *    unusable: that is reported, never covered by the environment's key.
 *
 * A connected account also counts as Kimi's search key for `models.purposes`
 * (`hasConnectedAccount`), so Settings shows Kimi as ready. Auto-detect never
 * picks Kimi on the account alone: `tools.web.search.provider: "kimi"` does.
 */
import { Type } from "@sinclair/typebox";
import {
  ensureAuthProfileStore,
  listProfilesForProvider,
  resolveApiKeyForProvider,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-auth";
import {
  buildSearchCacheKey,
  buildUnsupportedSearchFilterResponse,
  DEFAULT_SEARCH_COUNT,
  getScopedCredentialValue,
  MAX_SEARCH_COUNT,
  mergeScopedSearchConfig,
  readCachedSearchPayload,
  readConfiguredSecretString,
  readNumberParam,
  readProviderEnvValue,
  readResponseText,
  readStringParam,
  resolveProviderWebSearchPluginConfig,
  resolveSearchCacheTtlMs,
  resolveSearchCount,
  resolveSearchTimeoutSeconds,
  resolveSiteName,
  setScopedCredentialValue,
  setProviderWebSearchPluginConfigValue,
  type SearchConfigRecord,
  type WebSearchProviderPlugin,
  type WebSearchProviderToolDefinition,
  withTrustedWebSearchEndpoint,
  wrapWebContent,
  writeCachedSearchPayload,
} from "player-one/plugin-sdk/provider-web-search";
import { MOONSHOT_PROVIDER_ID, resolveConfiguredMoonshotProvider } from "../configured-provider.js";
import { MOONSHOT_BASE_URL } from "../provider-catalog.js";

/** Moonshot's ceiling for `timeout_seconds`. */
const KIMI_MAX_TIMEOUT_SECONDS = 60;
const KIMI_KEY_PAGES =
  "https://platform.kimi.ai/console/api-keys (or https://platform.kimi.com/console/api-keys for the China platform)";

type KimiSearchMode = "pro" | "basic";

const KIMI_SEARCH_PATHS: Record<KimiSearchMode, string> = {
  pro: "/tools/search_pro",
  basic: "/tools/search",
};

type KimiConfig = {
  apiKey?: string;
  baseUrl?: string;
  mode?: string;
  // `model` is deprecated and ignored: the search APIs run no model.
};

type KimiSearchResult = {
  title?: string;
  url?: string;
  site_name?: string;
  date?: string;
  snippet?: string;
  /** Pro only: the passages most relevant to the query. */
  chunks?: Array<{ text?: string; score?: number }>;
};

type KimiSearchResponse = {
  search_results?: KimiSearchResult[];
};

type KimiResultEntry = {
  title: string;
  url: string;
  description: string;
  published?: string;
  siteName?: string;
  snippets: string[];
};

function resolveKimiConfig(searchConfig?: SearchConfigRecord): KimiConfig {
  const kimi = searchConfig?.kimi;
  return kimi && typeof kimi === "object" && !Array.isArray(kimi) ? (kimi as KimiConfig) : {};
}

type KimiCredential = { apiKey: string; baseUrl: string };

type KimiCredentialResolution = {
  credential?: KimiCredential;
  /** Why a connected Kimi API account could not be used, when one is connected and could not. */
  accountProblem?: string;
};

/**
 * Whether a Kimi API account is connected: an API-key auth profile for Moonshot,
 * what the providers card stores. The search reads its key first, and the web
 * search credential check counts it as Kimi's key (`hasConnectedAccount`), so
 * the two cannot disagree.
 */
function isKimiApiAccountConnected(store = ensureAuthProfileStore()): boolean {
  return listProfilesForProvider(store, MOONSHOT_PROVIDER_ID).some(
    (profileId) => store.profiles[profileId]?.type === "api_key",
  );
}

/**
 * The connected Kimi API account's key and its connection's base URL. Empty
 * when no account is connected, or when the chat path picks no account (every
 * one switched off); `accountProblem` when one is connected and its key cannot
 * be read, or its platform cannot be told.
 */
async function resolveConnectedMoonshotAccount(config?: PlayerOneConfig): Promise<KimiCredentialResolution> {
  try {
    const store = ensureAuthProfileStore();
    if (!isKimiApiAccountConnected(store)) {
      return {};
    }
    const connection = resolveConfiguredMoonshotProvider(config?.models?.providers);
    if (connection.ambiguous) {
      return {
        accountProblem:
          "two Kimi API connections name different base URLs, so the platform its key belongs to is unknown",
      };
    }
    const auth = await resolveApiKeyForProvider({
      provider: MOONSHOT_PROVIDER_ID,
      cfg: config,
      store,
      apiKeyOnly: true,
      allowProviderPlugins: false,
    });
    // Only an account counts here: an environment key the chat path fell back to is step 3's.
    const apiKey = auth.profileId ? auth.apiKey?.trim() : undefined; // secret-scan-ok
    return apiKey ? { credential: { apiKey, baseUrl: connection.provider?.baseUrl?.trim() || MOONSHOT_BASE_URL } } : {};
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).trim().replace(/\.+$/, "");
    return { accountProblem: reason || "its key could not be read" };
  }
}

/** The key and base URL a search uses, in the order the header gives. */
async function resolveKimiCredential(kimi: KimiConfig, config?: PlayerOneConfig): Promise<KimiCredentialResolution> {
  const account = await resolveConnectedMoonshotAccount(config);
  if (account.credential) {
    return account;
  }
  const baseUrl = resolveKimiBaseUrl(kimi);
  const configured = readConfiguredSecretString(kimi.apiKey, "tools.web.search.kimi.apiKey");
  if (configured) {
    return { credential: { apiKey: configured, baseUrl } };
  }
  if (account.accountProblem) {
    return account;
  }
  const fromEnv = readProviderEnvValue(["MOONSHOT_API_KEY"]);
  return fromEnv ? { credential: { apiKey: fromEnv, baseUrl } } : {};
}

/** Pro unless the config asks for Basic. */
function resolveKimiMode(kimi?: KimiConfig): KimiSearchMode {
  const mode = typeof kimi?.mode === "string" ? kimi.mode.trim().toLowerCase() : "";
  return mode === "basic" ? "basic" : "pro";
}

/** The base URL a dedicated search key or `MOONSHOT_API_KEY` goes to. */
function resolveKimiBaseUrl(kimi?: KimiConfig): string {
  const baseUrl = typeof kimi?.baseUrl === "string" ? kimi.baseUrl.trim() : "";
  return baseUrl || MOONSHOT_BASE_URL;
}

function resolveKimiEndpoint(baseUrl: string, mode: KimiSearchMode): string {
  return `${baseUrl.replace(/\/+$/, "")}${KIMI_SEARCH_PATHS[mode]}`;
}

function buildKimiSearchBody(params: { query: string; count: number; timeoutSeconds: number }) {
  return {
    text_query: params.query,
    limit: params.count,
    timeout_seconds: Math.max(1, Math.min(KIMI_MAX_TIMEOUT_SECONDS, Math.floor(params.timeoutSeconds))),
  };
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Each result as the tool returns it, before its text is wrapped; Pro's passages best first. */
function mapKimiResults(data: KimiSearchResponse): KimiResultEntry[] {
  const results = Array.isArray(data.search_results) ? data.search_results : [];
  return results.map((entry) => {
    const url = trimmed(entry.url);
    const chunks = Array.isArray(entry.chunks) ? entry.chunks : [];
    const snippets = chunks
      .map((chunk, index) => ({
        text: trimmed(chunk?.text),
        score: typeof chunk?.score === "number" ? chunk.score : 0,
        index,
      }))
      .filter((chunk) => chunk.text)
      .toSorted((a, b) => b.score - a.score || a.index - b.index)
      .map((chunk) => chunk.text);
    return {
      title: trimmed(entry.title),
      url,
      description: trimmed(entry.snippet),
      published: trimmed(entry.date) || undefined,
      siteName: trimmed(entry.site_name) || resolveSiteName(url) || undefined,
      snippets,
    };
  });
}

/** The results' URLs, once each: every result is its own citation. */
function extractKimiCitations(data: KimiSearchResponse): string[] {
  const urls = (Array.isArray(data.search_results) ? data.search_results : [])
    .map((entry) => trimmed(entry.url))
    .filter(Boolean);
  return [...new Set(urls)];
}

async function describeKimiSearchError(res: Response): Promise<string> {
  const detail = (await readResponseText(res, { maxBytes: 64_000 })).text.trim();
  const parts = [`Kimi search API error (${res.status}): ${detail || res.statusText || "no detail"}.`];
  if (res.status === 401) {
    parts.push(
      `The key must be a Kimi Open Platform API key from the platform the base URL belongs to (api.moonshot.ai takes a platform.kimi.ai key, api.moonshot.cn a China platform key); a Kimi Code key does not work. Keys: ${KIMI_KEY_PAGES}.`,
    );
  }
  const trackId = res.headers.get("x-msh-track-id")?.trim();
  if (trackId) {
    parts.push(`Moonshot track id: ${trackId}.`);
  }
  return parts.join(" ");
}

async function runKimiSearch(params: {
  query: string;
  count: number;
  apiKey: string;
  baseUrl: string;
  mode: KimiSearchMode;
  timeoutSeconds: number;
}): Promise<KimiSearchResponse> {
  return withTrustedWebSearchEndpoint(
    {
      url: resolveKimiEndpoint(params.baseUrl, params.mode),
      timeoutSeconds: params.timeoutSeconds,
      init: {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify(buildKimiSearchBody(params)),
      },
    },
    async (res) => {
      if (!res.ok) {
        throw new Error(await describeKimiSearchError(res));
      }
      return (await res.json()) as KimiSearchResponse;
    },
  );
}

function createKimiSchema() {
  return Type.Object({
    query: Type.String({ description: "Search query string." }),
    count: Type.Optional(
      Type.Number({
        description: "Number of results to return (1-10).",
        minimum: 1,
        maximum: MAX_SEARCH_COUNT,
      }),
    ),
    country: Type.Optional(Type.String({ description: "Not supported by Kimi." })),
    language: Type.Optional(Type.String({ description: "Not supported by Kimi." })),
    freshness: Type.Optional(Type.String({ description: "Not supported by Kimi." })),
    date_after: Type.Optional(Type.String({ description: "Not supported by Kimi." })),
    date_before: Type.Optional(Type.String({ description: "Not supported by Kimi." })),
  });
}

function createKimiToolDefinition(
  searchConfig?: SearchConfigRecord,
  config?: PlayerOneConfig,
): WebSearchProviderToolDefinition {
  return {
    description:
      "Search the web using the Kimi search API. Returns titles, URLs, sites, dates and snippets, and in Pro mode (the default) the page passages most relevant to the query.",
    parameters: createKimiSchema(),
    execute: async (params) => {
      const unsupportedResponse = buildUnsupportedSearchFilterResponse(params, "kimi");
      if (unsupportedResponse) {
        return unsupportedResponse;
      }

      const kimiConfig = resolveKimiConfig(searchConfig);
      const { credential, accountProblem } = await resolveKimiCredential(kimiConfig, config);
      if (!credential && accountProblem) {
        return {
          error: "kimi_account_key_unavailable",
          message: `web_search (kimi) could not use the connected Kimi API account: ${accountProblem}. Reconnect the account under Settings → Providers, or configure tools.web.search.kimi.apiKey.`,
          docs: "https://docs.openclaw.ai/tools/web",
        };
      }
      if (!credential) {
        return {
          error: "missing_kimi_api_key",
          message: `web_search (kimi) needs a Kimi Open Platform API key (pay as you go), from ${KIMI_KEY_PAGES}. Connect a Kimi API account under Settings → Providers, configure tools.web.search.kimi.apiKey, or set MOONSHOT_API_KEY in the Gateway environment. A Kimi Code subscription key does not work.`,
          docs: "https://docs.openclaw.ai/tools/web",
        };
      }
      const { apiKey, baseUrl } = credential;

      const query = readStringParam(params, "query", { required: true });
      const count = resolveSearchCount(
        readNumberParam(params, "count", { integer: true }) ?? searchConfig?.maxResults ?? undefined,
        DEFAULT_SEARCH_COUNT,
      );
      const mode = resolveKimiMode(kimiConfig);
      const cacheKey = buildSearchCacheKey(["kimi", mode, query, count, baseUrl]);
      const cached = readCachedSearchPayload(cacheKey);
      if (cached) {
        return cached;
      }

      const start = Date.now();
      const data = await runKimiSearch({
        query,
        count,
        apiKey,
        baseUrl,
        mode,
        timeoutSeconds: resolveSearchTimeoutSeconds(searchConfig),
      });
      const results = mapKimiResults(data);
      const payload = {
        query,
        provider: "kimi",
        mode,
        count: results.length,
        tookMs: Date.now() - start,
        externalContent: {
          untrusted: true,
          source: "web_search",
          provider: "kimi",
          wrapped: true,
        },
        results: results.map((entry) => ({
          title: entry.title ? wrapWebContent(entry.title, "web_search") : "",
          url: entry.url,
          description: entry.description ? wrapWebContent(entry.description, "web_search") : "",
          published: entry.published,
          siteName: entry.siteName,
          ...(entry.snippets.length > 0
            ? { snippets: entry.snippets.map((snippet) => wrapWebContent(snippet, "web_search")) }
            : {}),
        })),
        citations: extractKimiCitations(data),
      };
      writeCachedSearchPayload(cacheKey, payload, resolveSearchCacheTtlMs(searchConfig));
      return payload;
    },
  };
}

export function createKimiWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "kimi",
    label: "Kimi API",
    hint: "Requires a pay-as-you-go Kimi API key",
    credentialLabel: "Kimi API key",
    envVars: ["MOONSHOT_API_KEY"],
    placeholder: "sk-...",
    signupUrl: "https://platform.kimi.ai/console/api-keys",
    docsUrl: "https://docs.openclaw.ai/tools/web",
    autoDetectOrder: 40,
    credentialPath: "plugins.entries.moonshot.config.webSearch.apiKey",
    inactiveSecretPaths: ["plugins.entries.moonshot.config.webSearch.apiKey"],
    getCredentialValue: (searchConfig) => getScopedCredentialValue(searchConfig, "kimi"),
    setCredentialValue: (searchConfigTarget, value) => setScopedCredentialValue(searchConfigTarget, "kimi", value),
    getConfiguredCredentialValue: (config) => resolveProviderWebSearchPluginConfig(config, "moonshot")?.apiKey,
    setConfiguredCredentialValue: (configTarget, value) => {
      setProviderWebSearchPluginConfigValue(configTarget, "moonshot", "apiKey", value);
    },
    hasConnectedAccount: () => isKimiApiAccountConnected(),
    createTool: (ctx) =>
      createKimiToolDefinition(
        mergeScopedSearchConfig(
          ctx.searchConfig as SearchConfigRecord | undefined,
          "kimi",
          resolveProviderWebSearchPluginConfig(ctx.config, "moonshot"),
        ) as SearchConfigRecord | undefined,
        ctx.config,
      ),
  };
}

export const __testing = {
  resolveKimiCredential,
  resolveKimiMode,
  resolveKimiBaseUrl,
  resolveKimiEndpoint,
  buildKimiSearchBody,
  mapKimiResults,
  extractKimiCitations,
} as const;
