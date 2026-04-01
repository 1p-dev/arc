import http from "node:http";
import https from "node:https";
import type { PluginLogger } from "openclaw/plugin-sdk";
import { buildJobSearchDocuments, buildTaskSearchDocuments, buildWorkspaceFileSearchDocuments } from "./search-documents.js";
import type { DomainEvent, DomainEventSink } from "./types.js";

type SearchIndexerConfig = {
  url?: string;
  apiKey?: string;
};

export type SearchIndexerStatusResult = {
  configured: boolean;
  ok: boolean;
  url?: string;
  error?: string;
  version?: string;
  indexName?: string;
  documents?: {
    total: number;
    lastIndexedAt?: string;
    meiliNumberOfDocuments?: number;
    byType?: Record<string, number>;
  };
  runs?: {
    total: number;
    successful: number;
    failed: number;
    lastFinishedAt?: string;
    latest?: {
      id?: string;
      runType?: string;
      source?: string;
      status?: string;
      startedAt?: string;
      finishedAt?: string;
      processedCount?: number;
      upsertedCount?: number;
      deletedCount?: number;
      errorCount?: number;
      errorText?: string;
    } | null;
    recent?: Array<{
      id?: string;
      runType?: string;
      source?: string;
      status?: string;
      startedAt?: string;
      finishedAt?: string;
      processedCount?: number;
      upsertedCount?: number;
      deletedCount?: number;
      errorCount?: number;
      errorText?: string;
    }>;
  };
};

export type SearchIndexerReindexResult = {
  ok: boolean;
  runId?: string;
  indexed?: number;
  deleted?: number;
  error?: string;
};

export type SearchQueryParams = {
  q: string;
  type?: string;
  filter?: string;
  limit?: number;
  offset?: number;
  sort?: string[];
};

export type SearchQueryResult = {
  hits: Array<Record<string, unknown>>;
  query: string;
  processingTimeMs: number;
  estimatedTotalHits?: number;
  offset?: number;
  limit?: number;
};

export function createSearchIndexerSink(logger?: PluginLogger): DomainEventSink | null {
  const config = resolveConfig();
  if (!config.url) {
    logger?.info?.("[events] search indexer sink disabled (SEARCH_INDEXER_URL not set)");
    return null;
  }

  // Debounce session reindexing: collect session keys and flush after 10s idle
  const SESSION_DEBOUNCE_MS = 10_000;
  const pendingSessions = new Map<string, { agentId?: string; timer: ReturnType<typeof setTimeout> }>();

  function scheduleSessionReindex(sessionKey: string, agentId?: string): void {
    const existing = pendingSessions.get(sessionKey);
    if (existing) clearTimeout(existing.timer);
    pendingSessions.set(sessionKey, {
      agentId,
      timer: setTimeout(() => {
        pendingSessions.delete(sessionKey);
        logger?.info?.(`[events] search-indexer: flushing session reindex for ${sessionKey}`);
        reindexScope(config, { scope: "session", sessionKey, agentId }).catch((err) => {
          logger?.warn?.(`[events] search indexer session reindex failed for ${sessionKey}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }, SESSION_DEBOUNCE_MS),
    });
  }

  // Debounce workspace file reindexing (10s) -- prevents constant re-indexing of large workspaces
  const WORKSPACE_DEBOUNCE_MS = 10_000;
  const pendingWorkspaces = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleWorkspaceReindex(workspaceId: string): void {
    const existing = pendingWorkspaces.get(workspaceId);
    if (existing) clearTimeout(existing);
    pendingWorkspaces.set(workspaceId, setTimeout(() => {
      pendingWorkspaces.delete(workspaceId);
      logger?.info?.(`[events] search-indexer: flushing workspace reindex for ${workspaceId}`);
      buildWorkspaceFileSearchDocuments(workspaceId).then((docs) => {
        return replaceScope(config, `workspace_files:${workspaceId}`, docs);
      }).catch((err) => {
        logger?.warn?.(`[events] search indexer workspace reindex failed for ${workspaceId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, WORKSPACE_DEBOUNCE_MS));
  }

  // Debounce skills/agents reindexing (60s debounce)
  const SCOPE_DEBOUNCE_MS = 60_000;
  const pendingScopes = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleScopeReindex(scope: "agents" | "skills"): void {
    const existing = pendingScopes.get(scope);
    if (existing) clearTimeout(existing);
    pendingScopes.set(scope, setTimeout(() => {
      pendingScopes.delete(scope);
      logger?.info?.(`[events] search-indexer: flushing scope reindex for ${scope}`);
      reindexScope(config, { scope }).catch((err) => {
        logger?.warn?.(`[events] search indexer ${scope} reindex failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, SCOPE_DEBOUNCE_MS));
  }

  return {
    name: "search-indexer",
    mode: "background",
    handle: async (event) => {
      switch (event.type) {
        case "job.updated":
          await replaceScope(config, `job:${event.entityId}`, await buildJobSearchDocuments(event.entityId));
          return;
        case "job.deleted":
          await replaceScope(config, `job:${event.entityId}`, []);
          await replaceScope(config, `job_tasks:${event.entityId}`, []);
          return;
        case "tasks.updated":
          await replaceScope(config, `job_tasks:${event.entityId}`, await buildTaskSearchDocuments(event.entityId));
          return;
        case "workspace.updated":
        case "workspace.files.updated":
          scheduleWorkspaceReindex(event.entityId);
          return;
        case "workspace.deleted":
          await replaceScope(config, `workspace_files:${event.entityId}`, []);
          return;
        case "session_index.updated": {
          const sessionKey = event.entityId;
          const agentId = typeof event.payload?.agentId === "string" ? event.payload.agentId : undefined;
          const action = typeof event.payload?.action === "string" ? event.payload.action : undefined;
          if (sessionKey && sessionKey !== "*") {
            if (action === "delete") {
              // Replace with empty docs to remove from index
              await replaceScope(config, `session:${sessionKey}`, []);
            } else {
              scheduleSessionReindex(sessionKey, agentId);
            }
          }
          return;
        }
        case "skills.updated":
          scheduleScopeReindex("skills");
          return;
        case "agents.updated":
          scheduleScopeReindex("agents");
          return;
        default:
          return;
      }
    },
  };
}

function resolveConfig(): SearchIndexerConfig {
  return {
    url: process.env.SEARCH_INDEXER_URL?.trim() || undefined,
    apiKey: process.env.SEARCH_INDEXER_API_KEY?.trim() || undefined,
  };
}

async function reindexScope(config: SearchIndexerConfig, body: { scope: string; sessionKey?: string; agentId?: string }): Promise<void> {
  if (!config.url) return;
  const endpoint = new URL("/ingest/reindex-scope", config.url);
  await requestJson(endpoint, body, config.apiKey);
}

async function replaceScope(config: SearchIndexerConfig, scopeKey: string, documents: unknown[]): Promise<void> {
  if (!config.url) return;
  const endpoint = new URL("/ingest/replace", config.url);
  await requestJson(endpoint, { scopeKey, documents }, config.apiKey);
}

export async function getSearchIndexerStatus(): Promise<SearchIndexerStatusResult> {
  const config = resolveConfig();
  if (!config.url) {
    return {
      configured: false,
      ok: false,
      error: "SEARCH_INDEXER_URL not set",
    };
  }

  try {
    const endpoint = new URL("/admin/status", config.url);
    const payload = await requestJson<SearchIndexerStatusResult>(endpoint, undefined, config.apiKey, "GET");
    return {
      configured: true,
      ok: payload?.ok === true,
      url: config.url,
      version: payload?.version,
      indexName: payload?.indexName,
      documents: payload?.documents,
      runs: payload?.runs,
    };
  } catch (error) {
    return {
      configured: true,
      ok: false,
      url: config.url,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function triggerSearchIndexerFullReindex(): Promise<SearchIndexerReindexResult> {
  const config = resolveConfig();
  if (!config.url) {
    return {
      ok: false,
      error: "SEARCH_INDEXER_URL not set",
    };
  }

  const endpoint = new URL("/admin/reindex/full", config.url);
  const payload = await requestJson<{
    ok?: boolean;
    runId?: string;
    indexed?: number;
    deleted?: number;
    error?: string;
  }>(endpoint, {}, config.apiKey, "POST");

  return {
    ok: payload?.ok === true,
    runId: payload?.runId,
    indexed: payload?.indexed,
    deleted: payload?.deleted,
    error: payload?.error,
  };
}

export async function querySearchIndex(params: SearchQueryParams): Promise<SearchQueryResult> {
  const config = resolveConfig();
  if (!config.url) {
    return { hits: [], query: params.q, processingTimeMs: 0 };
  }

  const endpoint = new URL("/search", config.url);
  endpoint.searchParams.set("q", params.q);
  if (params.type) endpoint.searchParams.set("type", params.type);
  if (params.filter) endpoint.searchParams.set("filter", params.filter);
  if (typeof params.limit === "number") endpoint.searchParams.set("limit", String(params.limit));
  if (typeof params.offset === "number") endpoint.searchParams.set("offset", String(params.offset));
  if (params.sort?.length) endpoint.searchParams.set("sort", params.sort.join(","));

  const payload = await requestJson<SearchQueryResult>(endpoint, undefined, config.apiKey, "GET");
  return {
    hits: Array.isArray(payload?.hits) ? payload.hits : [],
    query: payload?.query ?? params.q,
    processingTimeMs: typeof payload?.processingTimeMs === "number" ? payload.processingTimeMs : 0,
    estimatedTotalHits: typeof payload?.estimatedTotalHits === "number" ? payload.estimatedTotalHits : undefined,
    offset: typeof payload?.offset === "number" ? payload.offset : undefined,
    limit: typeof payload?.limit === "number" ? payload.limit : undefined,
  };
}

const REQUEST_TIMEOUT_MS = 10_000;

async function requestJson<T>(
  url: URL,
  body: unknown,
  apiKey?: string,
  method: "GET" | "POST" = "POST",
): Promise<T> {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const client = url.protocol === "https:" ? https : http;

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error(`search_indexer_timeout: ${method} ${url.pathname} did not respond within ${REQUEST_TIMEOUT_MS}ms`));
      }
    }, REQUEST_TIMEOUT_MS);

    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...(method === "POST"
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const status = res.statusCode ?? 500;
          if (status >= 200 && status < 300) {
            const text = Buffer.concat(chunks).toString("utf8").trim();
            resolve((text ? JSON.parse(text) : {}) as T);
            return;
          }
          reject(new Error(`search_indexer_http_${status}:${Buffer.concat(chunks).toString("utf8")}`));
        });
      },
    );

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    if (method === "POST" && payload) {
      req.write(payload);
    }
    req.end();
  });
}
