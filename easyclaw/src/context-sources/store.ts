import type { DatabaseSync } from "node:sqlite";
import { getEasyDb } from "../easy-db/database.js";

const LEGACY_IMPORT_MARKER = "fold_sources_legacy_import_v1";

export type FoldSourceConfig = {
  slug: string;
  projectId: string;
  provider?: string;
  rootPath?: string;
  url: string;
  tokenVar: string;
};

export type FoldSource = {
  id: string;
  name: string;
  description: string | null;
  config: FoldSourceConfig | Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type FoldSourceUpsert = {
  id: string;
  name: string;
  description?: string | null;
  config: Record<string, unknown>;
};

export type ProjectFoldSource = {
  projectId: string;
  sourceId: string;
  priority: number;
  createdAt: string;
};

export type LegacyFoldSourcesSnapshot = {
  sources: readonly FoldSource[];
  projectSources: readonly ProjectFoldSource[];
};

export type LegacyFoldSourcesImportResult = {
  imported: boolean;
  sourceCount: number;
  projectSourceCount: number;
  skippedOrphanProjectSourceCount: number;
};

type FoldSourceRow = {
  id: string;
  name: string;
  description: string | null;
  config_json: string;
  created_at: string;
  updated_at: string;
};

type ProjectFoldSourceRow = {
  project_id: string;
  source_id: string;
  priority: number;
  created_at: string;
};

const EMPTY_IMPORT_RESULT: LegacyFoldSourcesImportResult = {
  imported: false,
  sourceCount: 0,
  projectSourceCount: 0,
  skippedOrphanProjectSourceCount: 0,
};

function serializeConfig(config: Record<string, unknown>): string {
  const serialized = JSON.stringify(config);
  if (serialized === undefined) throw new Error("fold_source_config_not_serializable");
  return serialized;
}

function rowToFoldSource(row: FoldSourceRow): FoldSource {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(row.config_json) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`fold_source_config_invalid:${row.id}`, { cause: error });
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    config,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToProjectFoldSource(row: ProjectFoldSourceRow): ProjectFoldSource {
  return {
    projectId: row.project_id,
    sourceId: row.source_id,
    priority: row.priority,
    createdAt: row.created_at,
  };
}

function requireProject(db: DatabaseSync, projectId: string): void {
  const row = db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId);
  if (!row) throw new Error("project_not_found");
}

export function listFoldSources(): FoldSource[] {
  const rows = getEasyDb()
    .prepare(
      `SELECT id, name, description, config_json, created_at, updated_at
         FROM fold_sources
        ORDER BY name COLLATE NOCASE, id`,
    )
    .all() as FoldSourceRow[];
  return rows.map(rowToFoldSource);
}

export function getFoldSource(id: string): FoldSource | null {
  const row = getEasyDb()
    .prepare(
      `SELECT id, name, description, config_json, created_at, updated_at
         FROM fold_sources
        WHERE id = ?`,
    )
    .get(id) as FoldSourceRow | undefined;
  return row ? rowToFoldSource(row) : null;
}

export function upsertFoldSource(source: FoldSourceUpsert): void {
  const now = new Date().toISOString();
  getEasyDb()
    .prepare(
      `INSERT INTO fold_sources
         (id, name, description, config_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         config_json = excluded.config_json,
         updated_at = excluded.updated_at`,
    )
    .run(
      source.id,
      source.name,
      source.description ?? null,
      serializeConfig(source.config),
      now,
      now,
    );
}

export function deleteFoldSource(id: string): void {
  getEasyDb().prepare("DELETE FROM fold_sources WHERE id = ?").run(id);
}

/** List the direct source edges stored for one project. */
export function listProjectFoldSources(projectId: string): ProjectFoldSource[] {
  const db = getEasyDb();
  requireProject(db, projectId);
  const rows = db
    .prepare(
      `SELECT project_id, source_id, priority, created_at
         FROM project_fold_sources
        WHERE project_id = ?
        ORDER BY priority DESC, source_id`,
    )
    .all(projectId) as ProjectFoldSourceRow[];
  return rows.map(rowToProjectFoldSource);
}

/** Add or reprioritize one direct edge without disturbing the project's other sources. */
export function addProjectFoldSource(
  projectId: string,
  sourceId: string,
  priority: number,
): void {
  if (!Number.isSafeInteger(priority)) throw new Error("invalid_project_fold_source_priority");
  const db = getEasyDb();
  requireProject(db, projectId);
  if (!db.prepare("SELECT 1 FROM fold_sources WHERE id = ?").get(sourceId)) {
    throw new Error("fold_source_not_found");
  }
  db.prepare(
    `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(project_id, source_id) DO UPDATE SET priority = excluded.priority`,
  ).run(projectId, sourceId, priority, new Date().toISOString());
}

export function replaceProjectFoldSources(projectId: string, sourceIds: string[]): void {
  const db = getEasyDb();
  const uniqueSourceIds = [...new Set(sourceIds)];
  const listExisting = db.prepare(
    "SELECT source_id, created_at FROM project_fold_sources WHERE project_id = ?",
  );
  const remove = db.prepare("DELETE FROM project_fold_sources WHERE project_id = ?");
  const insert = db.prepare(
    `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
     VALUES (?, ?, ?, ?)`,
  );

  db.exec("BEGIN IMMEDIATE");
  try {
    requireProject(db, projectId);
    const existingRows = listExisting.all(projectId) as Array<{
      source_id: string;
      created_at: string;
    }>;
    const existingCreatedAt = new Map(
      existingRows.map((row) => [row.source_id, row.created_at] as const),
    );
    remove.run(projectId);
    const now = new Date().toISOString();
    for (let index = 0; index < uniqueSourceIds.length; index += 1) {
      const sourceId = uniqueSourceIds[index];
      insert.run(
        projectId,
        sourceId,
        uniqueSourceIds.length - index,
        existingCreatedAt.get(sourceId) ?? now,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Resolve the effective source IDs for a project. This is direct-only today;
 * project hierarchy can expand this seam without materializing inherited rows.
 */
export function resolveProjectFoldSourceIds(projectId: string): string[] {
  return listProjectFoldSources(projectId).map((entry) => entry.sourceId);
}

export function importLegacyFoldSourcesOnce(
  snapshot: LegacyFoldSourcesSnapshot,
): LegacyFoldSourcesImportResult {
  const db = getEasyDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const marker = db
      .prepare("SELECT value FROM easy_meta WHERE key = ?")
      .get(LEGACY_IMPORT_MARKER) as { value: string } | undefined;
    if (marker) {
      db.exec("COMMIT");
      return { ...EMPTY_IMPORT_RESULT };
    }

    const destination = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM fold_sources) AS source_count,
           (SELECT COUNT(*) FROM project_fold_sources) AS project_source_count`,
      )
      .get() as { source_count: number; project_source_count: number };
    if (destination.source_count > 0 || destination.project_source_count > 0) {
      throw new Error("fold_sources_legacy_import_destination_not_empty");
    }

    const insertSource = db.prepare(
      `INSERT INTO fold_sources
         (id, name, description, config_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const importedSourceIds = new Set<string>();
    for (const source of snapshot.sources) {
      insertSource.run(
        source.id,
        source.name,
        source.description,
        serializeConfig(source.config),
        source.createdAt,
        source.updatedAt,
      );
      importedSourceIds.add(source.id);
    }

    const projectIds = new Set(
      (db.prepare("SELECT id FROM projects").all() as Array<{ id: string }>).map((row) => row.id),
    );
    const insertProjectSource = db.prepare(
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    let projectSourceCount = 0;
    let skippedOrphanProjectSourceCount = 0;
    for (const entry of snapshot.projectSources) {
      if (!projectIds.has(entry.projectId) || !importedSourceIds.has(entry.sourceId)) {
        skippedOrphanProjectSourceCount += 1;
        continue;
      }
      insertProjectSource.run(entry.projectId, entry.sourceId, entry.priority, entry.createdAt);
      projectSourceCount += 1;
    }

    const result: LegacyFoldSourcesImportResult = {
      imported: true,
      sourceCount: importedSourceIds.size,
      projectSourceCount,
      skippedOrphanProjectSourceCount,
    };
    db.prepare("INSERT INTO easy_meta (key, value) VALUES (?, ?)").run(
      LEGACY_IMPORT_MARKER,
      JSON.stringify({ completedAt: new Date().toISOString(), ...result }),
    );
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
