/**
 * Context sources -- registry of dynamic searchable sources and per-agent defaults.
 *
 * Built-in providers (FTS5, skills) are not stored here; they always run.
 * This module manages dynamic sources (Fold projects) that agents opt into.
 */

import { getDb, sqlParams } from "./db.js";
import { getFoldClient, isFoldConfigured, type FoldProject } from "./tools/fold-client.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ContextSource = {
  id: string;
  type: "fold";
  name: string;
  description: string | null;
  config: Record<string, unknown>;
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
// Sync -- discover sources from Fold
// ---------------------------------------------------------------------------

export async function syncSources(): Promise<{
  synced: number;
  sources: ContextSource[];
}> {
  let synced = 0;

  // Fold projects
  if (isFoldConfigured()) {
    const client = getFoldClient();
    if (client) {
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
            },
          });
          synced++;
        }
      } catch {
        // Fold unavailable -- skip, keep existing sources
      }
    }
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
