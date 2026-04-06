/**
 * Context sources -- registry of dynamic searchable sources and per-agent defaults.
 *
 * Built-in providers (FTS5, skills) are not stored here; they always run.
 * This module manages dynamic sources (Fold projects) that agents opt into.
 *
 * Supports multiple Fold endpoints. Each source stores its own url + key
 * so context_search can query remote/hosted Fold instances directly.
 */

import { getDb, sqlParams } from "./db.js";
import { FoldClient, getFoldClient, isFoldConfigured, type FoldProject } from "./tools/fold-client.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FoldSourceConfig = {
  slug: string;
  projectId: string;
  provider?: string;
  rootPath?: string;
  /** Fold endpoint URL */
  url: string;
  /** Name of the env var holding the API key (e.g. "FOLD_TOKEN", "FOLD_G1_TOKEN") */
  tokenVar: string;
};

export type ContextSource = {
  id: string;
  type: "fold";
  name: string;
  description: string | null;
  config: FoldSourceConfig | Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type AgentContextDefault = {
  agentId: string;
  sourceId: string;
  included: boolean;
  maxResults: number | null;
  priority: number;
};

// ---------------------------------------------------------------------------
// Fold endpoint config
// ---------------------------------------------------------------------------

export type FoldEndpoint = {
  url: string;
  /** Name of env var holding the token (e.g. "FOLD_TOKEN") */
  tokenVar: string;
  label?: string;
};

/**
 * Resolve all configured Fold endpoints.
 * 1. Default endpoint from FOLD_URL + FOLD_TOKEN env vars
 * 2. Additional endpoints from FOLD_ENDPOINTS env var (JSON array)
 *    Format: [{ "url": "https://fold.example.com", "tokenVar": "FOLD_G1_TOKEN", "label": "g1" }]
 */
export function resolveFoldEndpoints(): FoldEndpoint[] {
  const endpoints: FoldEndpoint[] = [];

  // Default from env
  const url = process.env.FOLD_URL?.trim();
  if (url && process.env.FOLD_TOKEN) {
    endpoints.push({ url, tokenVar: "FOLD_TOKEN", label: "local" });
  }

  // Additional from FOLD_ENDPOINTS
  const extra = process.env.FOLD_ENDPOINTS?.trim();
  if (extra) {
    try {
      const parsed = JSON.parse(extra);
      if (Array.isArray(parsed)) {
        for (const ep of parsed) {
          if (ep.url && ep.tokenVar && process.env[ep.tokenVar]) {
            endpoints.push({
              url: ep.url,
              tokenVar: ep.tokenVar,
              label: ep.label ?? new URL(ep.url).hostname,
            });
          }
        }
      }
    } catch {
      // Malformed JSON -- skip
    }
  }

  return endpoints;
}

// ---------------------------------------------------------------------------
// Per-source Fold client cache
// ---------------------------------------------------------------------------

const _clientCache = new Map<string, FoldClient>();

/**
 * Get a FoldClient for a specific source.
 * Reads the token from the env var named in config.tokenVar.
 * Falls back to the global client if no url/tokenVar stored.
 */
export function getClientForSource(source: ContextSource): FoldClient | null {
  const cfg = source.config as Partial<FoldSourceConfig>;
  const url = cfg.url;
  const tokenVar = cfg.tokenVar;

  if (!url || !tokenVar) {
    // Legacy source without endpoint info -- use global client
    return getFoldClient();
  }

  const token = process.env[tokenVar];
  if (!token) {
    // Env var not set -- can't authenticate
    return null;
  }

  const normUrl = url.replace(/\/+$/, "");
  const cacheKey = `${normUrl}|${tokenVar}`;
  let client = _clientCache.get(cacheKey);
  if (!client) {
    client = new FoldClient(normUrl, token);
    _clientCache.set(cacheKey, client);
  }
  return client;
}

// ---------------------------------------------------------------------------
// Source CRUD
// ---------------------------------------------------------------------------

export function listSources(): ContextSource[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM context_sources ORDER BY type, name")
    .all() as Record<string, unknown>[];
  return rows.map(rowToSource);
}

export function getSource(id: string): ContextSource | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM context_sources WHERE id = ?")
    .get(...sqlParams(id)) as Record<string, unknown> | undefined;
  return row ? rowToSource(row) : null;
}

export function upsertSource(source: {
  id: string;
  type: "fold";
  name: string;
  description?: string | null;
  config: Record<string, unknown>;
}): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO context_sources (id, type, name, description, config, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       config = excluded.config,
       updatedAt = excluded.updatedAt`,
  ).run(
    ...sqlParams(
      source.id,
      source.type,
      source.name,
      source.description ?? null,
      JSON.stringify(source.config),
      now,
      now,
    ),
  );
}

export function deleteSource(id: string): void {
  const db = getDb();
  db.prepare("DELETE FROM context_sources WHERE id = ?").run(...sqlParams(id));
  db.prepare("DELETE FROM agent_context_defaults WHERE sourceId = ?").run(...sqlParams(id));
}

// ---------------------------------------------------------------------------
// Agent defaults
// ---------------------------------------------------------------------------

export function getAgentDefaults(agentId: string): AgentContextDefault[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM agent_context_defaults WHERE agentId = ? ORDER BY priority DESC",
    )
    .all(...sqlParams(agentId)) as Record<string, unknown>[];
  return rows.map(rowToDefault);
}

export function setAgentDefaults(
  agentId: string,
  sourceIds: string[],
): void {
  const db = getDb();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM agent_context_defaults WHERE agentId = ?").run(
      ...sqlParams(agentId),
    );
    const stmt = db.prepare(
      `INSERT INTO agent_context_defaults (agentId, sourceId, included, maxResults, priority)
       VALUES (?, ?, 1, NULL, ?)`,
    );
    for (let i = 0; i < sourceIds.length; i++) {
      stmt.run(...sqlParams(agentId, sourceIds[i], sourceIds.length - i));
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function getAgentSourceIds(agentId: string): string[] {
  const defaults = getAgentDefaults(agentId);
  return defaults.filter((d) => d.included).map((d) => d.sourceId);
}

// ---------------------------------------------------------------------------
// Sync -- discover sources from all Fold endpoints
// ---------------------------------------------------------------------------

async function syncFromEndpoint(
  endpoint: FoldEndpoint,
): Promise<number> {
  const token = process.env[endpoint.tokenVar];
  if (!token) return 0;

  const client = new FoldClient(endpoint.url, token);
  let synced = 0;

  try {
    const { projects } = await client.listProjects();
    for (const p of projects) {
      upsertSource({
        id: `fold:${p.slug}`,
        type: "fold",
        name: p.name,
        description: p.description ?? null,
        config: {
          slug: p.slug,
          projectId: p.id,
          provider: p.provider,
          rootPath: p.root_path,
          url: endpoint.url,
          tokenVar: endpoint.tokenVar,
        },
      });
      synced++;
    }
  } catch {
    // Endpoint unavailable -- skip, keep existing sources
  }

  return synced;
}

export async function syncSources(): Promise<{
  synced: number;
  sources: ContextSource[];
}> {
  const endpoints = resolveFoldEndpoints();
  let synced = 0;

  // Sync from all endpoints in parallel
  const results = await Promise.allSettled(
    endpoints.map((ep) => syncFromEndpoint(ep)),
  );

  for (const r of results) {
    if (r.status === "fulfilled") synced += r.value;
  }

  return { synced, sources: listSources() };
}

/**
 * Ensure sources are populated. Called on first search.
 * Returns true if a sync was performed.
 */
export async function ensureSourcesSynced(): Promise<boolean> {
  const existing = listSources();
  if (existing.length > 0) return false;
  await syncSources();
  return true;
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function rowToSource(row: Record<string, unknown>): ContextSource {
  return {
    id: row.id as string,
    type: row.type as "fold",
    name: row.name as string,
    description: (row.description as string) ?? null,
    config: JSON.parse((row.config as string) || "{}"),
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
  };
}

function rowToDefault(row: Record<string, unknown>): AgentContextDefault {
  return {
    agentId: row.agentId as string,
    sourceId: row.sourceId as string,
    included: (row.included as number) === 1,
    maxResults:
      row.maxResults != null ? (row.maxResults as number) : null,
    priority: (row.priority as number) ?? 0,
  };
}
