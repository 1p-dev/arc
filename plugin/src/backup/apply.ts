// Per-entity-type importers. Each applier takes zip entries from a staged
// import directory and restores them. Collision resolution is per-entity:
//
//   - overwrite: replace existing rows/files
//   - skip: leave existing state untouched
//   - clone: not yet supported (requires id rewriting across dependencies)
//
// When the import runs with includeSecrets=false and the entity being
// overwritten contains secret fields, the existing secret values are
// preserved — the import never wipes live credentials.

import { composeAgentsIntoConfig } from "../config-write.js";
import { readdirSync, readFileSync, statSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { writeConfigAtomicSync } from "../config-atomic-write.js";
import { dirname, join, relative } from "node:path";
import { getConfigPath } from "../openclaw-paths.js";
import { getDb, sqlParams } from "../db.js";
import type { EntityType, ManifestEntity } from "./manifest.js";

export type CollisionResolution = "overwrite" | "skip" | "clone";

export interface ApplyContext {
  /** Directory containing the extracted zip contents (merged from all parts). */
  stagingDir: string;
  /** Resolution chosen by the user for this entity id. */
  resolution: CollisionResolution;
  /** Whether secret fields were included in the export. */
  includeSecrets: boolean;
}

export interface EntityApplier {
  readonly type: EntityType;
  /** True if an entity with this id already exists in live state. */
  exists(id: string): boolean;
  /** Restore the entity from staging. Returns true on write, false on skip. */
  apply(entity: ManifestEntity, ctx: ApplyContext): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function copyTreeInto(srcDir: string, destDir: string): void {
  if (!existsSync(srcDir)) return;
  const stack: string[] = [srcDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = readdirSync(dir);
    for (const name of entries) {
      const abs = join(dir, name);
      const st = statSync(abs);
      const rel = relative(srcDir, abs).split("\\").join("/");
      const target = join(destDir, rel);
      if (st.isDirectory()) {
        mkdirSync(target, { recursive: true });
        stack.push(abs);
      } else if (st.isFile()) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(abs, target);
      }
    }
  }
}

function readJsonFromStaging<T>(stagingDir: string, relPath: string): T {
  const abs = join(stagingDir, relPath);
  return JSON.parse(readFileSync(abs, "utf-8")) as T;
}

// ---------------------------------------------------------------------------
// Skill applier
// ---------------------------------------------------------------------------

let skillApplyRoot: string | null = null;

/** Provide the directory where skill folders should be written (called at init). */
export function configureSkillApplyRoot(root: string): void {
  skillApplyRoot = root;
}

export const skillApplier: EntityApplier = {
  type: "skill",
  exists(id) {
    if (!skillApplyRoot) return false;
    try {
      return statSync(join(skillApplyRoot, id)).isDirectory();
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    if (!skillApplyRoot) {
      throw new Error("skill apply root not configured");
    }
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    if (ctx.resolution === "clone") {
      throw new Error("skill clone resolution not yet supported");
    }
    const srcDir = join(ctx.stagingDir, "skills", entity.id);
    const destDir = join(skillApplyRoot, entity.id);
    mkdirSync(destDir, { recursive: true });
    copyTreeInto(srcDir, destDir);
    return true;
  },
};

// ---------------------------------------------------------------------------
// Job applier
// ---------------------------------------------------------------------------

interface JobBundle {
  job: Record<string, unknown>;
  runs: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
  activities: Record<string, unknown>[];
  messages: Record<string, unknown>[];
}

function upsertRow(
  table: string,
  row: Record<string, unknown>,
  idColumn = "id",
): void {
  const db = getDb();
  const keys = Object.keys(row);
  if (keys.length === 0) return;
  const quoted = keys.map((k) => (k === "order" ? `"order"` : k));
  const placeholders = keys.map(() => "?").join(", ");
  const values = keys.map((k) => row[k] as unknown);
  db.prepare(
    `INSERT OR REPLACE INTO ${table} (${quoted.join(", ")})
     VALUES (${placeholders})`,
  ).run(...sqlParams(...values));
  // Reference idColumn so linters/callers know which column identifies the row.
  void idColumn;
}

export const jobApplier: EntityApplier = {
  type: "job",
  exists(id) {
    const db = getDb();
    const row = db
      .prepare(`SELECT id FROM jobs WHERE id = ?`)
      .get(...sqlParams(id)) as { id: string } | undefined;
    return !!row;
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    if (ctx.resolution === "clone") {
      throw new Error("job clone resolution not yet supported");
    }
    const bundle = readJsonFromStaging<JobBundle>(
      ctx.stagingDir,
      `jobs/${entity.id}/bundle.json`,
    );
    const db = getDb();
    db.exec("BEGIN");
    try {
      upsertRow("jobs", bundle.job);
      // Clear dependents then reinsert to match the exported state exactly.
      db.prepare(`DELETE FROM runs WHERE jobId = ?`).run(...sqlParams(entity.id));
      db.prepare(`DELETE FROM tasks WHERE jobId = ?`).run(...sqlParams(entity.id));
      db.prepare(`DELETE FROM activities WHERE jobId = ?`).run(
        ...sqlParams(entity.id),
      );
      db.prepare(`DELETE FROM messages WHERE jobId = ?`).run(
        ...sqlParams(entity.id),
      );
      for (const r of bundle.runs) upsertRow("runs", r);
      for (const t of bundle.tasks) upsertRow("tasks", t);
      for (const a of bundle.activities) upsertRow("activities", a);
      for (const m of bundle.messages) upsertRow("messages", m);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return true;
  },
};

// ---------------------------------------------------------------------------
// Workspace applier
// ---------------------------------------------------------------------------

export const workspaceApplier: EntityApplier = {
  type: "workspace",
  exists(id) {
    const db = getDb();
    const row = db
      .prepare(`SELECT id FROM workspaces WHERE id = ?`)
      .get(...sqlParams(id)) as { id: string } | undefined;
    return !!row;
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    if (ctx.resolution === "clone") {
      throw new Error("workspace clone resolution not yet supported");
    }
    const meta = readJsonFromStaging<Record<string, unknown>>(
      ctx.stagingDir,
      `workspaces/${entity.id}/metadata.json`,
    );
    upsertRow("workspaces", meta);

    // Restore file tree if it was included in the export.
    const filesDir = join(ctx.stagingDir, "workspaces", entity.id, "files");
    const localPath = meta.localPath as string | undefined;
    if (localPath && existsSync(filesDir)) {
      mkdirSync(localPath, { recursive: true });
      copyTreeInto(filesDir, localPath);
    }
    return true;
  },
};

// ---------------------------------------------------------------------------
// Agent applier
// ---------------------------------------------------------------------------

interface OpenClawAgentEntry {
  id: string;
  [k: string]: unknown;
}

function readOpenClawConfig(): Record<string, unknown> {
  const raw = readFileSync(getConfigPath(), "utf-8");
  return composeAgentsIntoConfig(JSON.parse(raw) as Record<string, any>) as Record<string, unknown>;
}

function writeOpenClawConfig(config: Record<string, unknown>): void {
  writeConfigAtomicSync(getConfigPath(), config);
}

function findAgentIndex(
  config: Record<string, unknown>,
  id: string,
): { list: OpenClawAgentEntry[]; index: number } {
  const agents = (config.agents as Record<string, unknown> | undefined) ?? {};
  const list = (agents.list as OpenClawAgentEntry[] | undefined) ?? [];
  const index = Array.isArray(list) ? list.findIndex((a) => a.id === id) : -1;
  return { list: Array.isArray(list) ? list : [], index };
}

export const agentApplier: EntityApplier = {
  type: "agent",
  exists(id) {
    try {
      const config = readOpenClawConfig();
      const { index } = findAgentIndex(config, id);
      return index >= 0;
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    if (ctx.resolution === "clone") {
      throw new Error("agent clone resolution not yet supported");
    }

    const incoming = readJsonFromStaging<OpenClawAgentEntry>(
      ctx.stagingDir,
      `agents/${entity.id}/config.json`,
    );

    // 1. Upsert openclaw.json entry.
    const config = readOpenClawConfig();
    if (!config.agents) config.agents = {};
    const agents = config.agents as Record<string, unknown>;
    if (!Array.isArray(agents.list)) agents.list = [];
    const list = agents.list as OpenClawAgentEntry[];
    const existingIdx = list.findIndex((a) => a.id === entity.id);

    // Preserve existing secret fields if not in the incoming export.
    if (existingIdx >= 0 && !ctx.includeSecrets) {
      const existing = list[existingIdx];
      mergePreservingSecrets(existing, incoming);
    }

    if (existingIdx >= 0) {
      list[existingIdx] = incoming;
    } else {
      list.push(incoming);
    }
    writeOpenClawConfig(config);

    // 2. Restore workspace dir.
    const workspaceSrc = join(ctx.stagingDir, "agents", entity.id, "workspace");
    const workspacePath = incoming.workspace as string | undefined;
    if (workspacePath && existsSync(workspaceSrc)) {
      mkdirSync(workspacePath, { recursive: true });
      copyTreeInto(workspaceSrc, workspacePath);
    }

    // 3. Upsert workspaces table row.
    const wsRowPath = join(
      ctx.stagingDir,
      "agents",
      entity.id,
      "workspace-row.json",
    );
    if (existsSync(wsRowPath)) {
      const wsRow = JSON.parse(readFileSync(wsRowPath, "utf-8")) as Record<
        string,
        unknown
      >;
      upsertRow("workspaces", wsRow);
    }

    return true;
  },
};

/** When secrets were stripped, copy the relevant fields from existing -> incoming. */
function mergePreservingSecrets(
  existing: OpenClawAgentEntry,
  incoming: OpenClawAgentEntry,
): void {
  const SECRET_KEYS = ["credentials", "apiKeys", "secrets", "tokens"];
  for (const key of SECRET_KEYS) {
    if (incoming[key] === undefined && existing[key] !== undefined) {
      incoming[key] = existing[key];
    }
  }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const appliers: Record<EntityType, EntityApplier | null> = {
  agent: agentApplier,
  skill: skillApplier,
  settings: null,
  workspace: workspaceApplier,
  session: null,
  job: jobApplier,
  cron: null,
};

export function getApplier(type: EntityType): EntityApplier {
  const applier = appliers[type];
  if (!applier) {
    throw new Error(`applier for entity type '${type}' is not yet implemented`);
  }
  return applier;
}

export function hasApplier(type: EntityType): boolean {
  return appliers[type] !== null;
}
