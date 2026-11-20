import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { memoryConnectionOf } from "../memory-providers/accounts/connection.js";
import { providerIdOfSource } from "../memory-providers/space-providers.js";

/**
 * The one registry of memory spaces in 1p.db (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md). Called
 * from `migratePlayerOneDb`, the one migration owner, on every open, after the
 * Fold source identity columns it reads. `memory-space-registry/store.ts` is the
 * only module that reads or writes the table.
 *
 * A row is one memory space of any kind. `id` is its registry id, the id every
 * project link, every-project link and search setting names it by: for the
 * instance's own space its `memory_id`, otherwise an id minted here. Its
 * identity is `provider` and `space_id`, the id that provider gives it, and the
 * unique index holds a space connected once. `kind` is `instance` (made on the
 * instance; its files, guides and sleep stay in orchestration.db's
 * `memory_systems`) or `connected` (from a memory account). For a connected
 * space, `account` is the memory account, `held_json` what the account held on
 * it when it was connected (its level, who pays), `yes` the migration card's yes,
 * and `index_source` the Fold source that is its provider's own index record.
 * `index_made` is the id of the index the instance itself created for the
 * space: only that index is ever deleted from here. None of the text columns is
 * a CHECK on its values, so a later image can add a kind without a rebuild.
 *
 * The step that moves connected memories in runs on every open and is
 * idempotent on its own: it reads only Fold sources whose config still carries
 * a memory connection, and deletes that connection in the same transaction.
 */
export function ensureMemorySpacesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_spaces (
      id            TEXT PRIMARY KEY CHECK (length(id) > 0),
      kind          TEXT NOT NULL CHECK (length(kind) > 0),
      provider      TEXT NOT NULL CHECK (length(provider) > 0),
      space_id      TEXT NOT NULL CHECK (length(space_id) > 0),
      title         TEXT,
      account       TEXT,
      held_json     TEXT,
      yes           TEXT,
      index_source  TEXT,
      index_made    TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    )
  `);
  // A space is connected once: one row for each provider and space id.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_spaces_identity ON memory_spaces(provider, space_id)");
  // A Fold source is the index record of one space at most.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_spaces_index_source ON memory_spaces(index_source) WHERE index_source IS NOT NULL",
  );
  moveConnectedMemories(db);
}

type SourceRow = { id: string; name: string; config_json: string; fold_project_id: string | null };

function parsedConfig(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Moves every memory connected from an account out of its Fold source and into
 * the registry, with its links, in one transaction (Frank, 2026-11-20: there
 * are no rollbacks, so the old copies go in the same step). Its project edges
 * become memory links, its every-project flag a Global link, its search
 * settings memory settings, all by the new registry id; access `use` stays
 * `use` and `update` becomes `manage`. A space the registry already holds, by
 * its provider and id, keeps that row.
 */
function moveConnectedMemories(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT id, name, config_json, fold_project_id FROM fold_sources
        WHERE json_valid(config_json) AND json_type(config_json, '$.memory') = 'object'`,
    )
    .all() as SourceRow[];
  if (rows.length === 0) {
    return;
  }
  const now = Date.now();
  const iso = new Date(now).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      moveOne(db, row, now, iso);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function moveOne(db: DatabaseSync, row: SourceRow, now: number, iso: string): void {
  const config = parsedConfig(row.config_json);
  if (!config) {
    return;
  }
  const { memory: _moved, ...rest } = config;
  const connection = memoryConnectionOf(config);
  const spaceId =
    row.fold_project_id?.trim() || (typeof config.projectId === "string" ? config.projectId.trim() : "") || null;
  // The old copy goes whatever happens to it: a connection that cannot be read,
  // or has no space, could only ever have read as a plain source.
  db.prepare("UPDATE fold_sources SET config_json = ?, updated_at = ? WHERE id = ?").run(
    JSON.stringify(rest),
    iso,
    row.id,
  );
  if (!connection || !spaceId) {
    return;
  }
  const provider = providerIdOfSource({ config });
  const existing = db
    .prepare("SELECT id FROM memory_spaces WHERE provider = ? AND space_id = ?")
    .get(provider, spaceId) as { id: string } | undefined;
  const id = existing?.id ?? randomUUID();
  if (!existing) {
    db.prepare(
      `INSERT INTO memory_spaces
         (id, kind, provider, space_id, title, account, held_json, yes, index_source, created_at, updated_at)
       VALUES (?, 'connected', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      provider,
      spaceId,
      row.name,
      connection.account,
      connection.held ? JSON.stringify(connection.held) : null,
      connection.yes ?? null,
      row.id,
      now,
      now,
    );
  }
  const access = connection.access === "update" ? "manage" : "use";
  // search-scope-allow: the migration moves a connected memory's source edges into memory links; it decides no search.
  const edgeQuery = db.prepare("SELECT project_id, created_at FROM project_fold_sources WHERE source_id = ?");
  const edges = edgeQuery.all(row.id) as Array<{ project_id: string; created_at: string }>;
  const link = db.prepare(
    `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
     VALUES (?, 'memory', ?, ?, ?)
     ON CONFLICT(project_id, entity_type, entity_id) DO UPDATE SET access = excluded.access`,
  );
  for (const edge of edges) {
    link.run(edge.project_id, id, edge.created_at || iso, access);
  }
  // search-scope-allow: the old copy of those edges, deleted in the same step.
  db.prepare("DELETE FROM project_fold_sources WHERE source_id = ?").run(row.id);
  if (connection.everyProject) {
    db.prepare(
      `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
       VALUES ('memory', ?, ?, ?, ?)
       ON CONFLICT(entity_type, entity_id) DO UPDATE SET access = excluded.access, updated_at = excluded.updated_at`,
    ).run(id, access, iso, iso);
  }
  moveSettings(db, row.id, id);
}

/** The source's search and inheritance settings, renamed to the memory's; a memory row already there wins. */
function moveSettings(db: DatabaseSync, sourceId: string, memoryId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO project_knowledge_settings
       (project_id, item_type, item_id, pass_on, inherited_access, updated_at, search_mode)
     SELECT project_id, 'memory', ?, pass_on, inherited_access, updated_at, search_mode
       FROM project_knowledge_settings WHERE item_type = 'source' AND item_id = ?`,
  ).run(memoryId, sourceId);
  db.prepare("DELETE FROM project_knowledge_settings WHERE item_type = 'source' AND item_id = ?").run(sourceId);
}
