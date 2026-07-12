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

import { composeAgentsIntoConfig, mutateConfigFile } from "../config-write.js";
import {
  readdirSync,
  readFileSync,
  statSync,
  mkdirSync,
  copyFileSync,
  existsSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { getConfigPath, statePath } from "../openclaw-paths.js";
import { getDb, sqlParams } from "../db.js";
import type { EntityType, ManifestEntity } from "./manifest.js";
import { restoreRedacted } from "./redact.js";
import { splitFlowId, flowArchiveSegment } from "./pack.js";
import { mergeNoteContents } from "../skill-notes.js";
import { getFlowProvider } from "../flowProviderRegistry.js";
import {
  exportProjectsBackupState,
  restoreProjectsBackupState,
  type ProjectsBackupState,
} from "../projects.js";

export type CollisionResolution = "overwrite" | "skip" | "clone";

export interface ApplyContext {
  /** Directory containing the extracted zip contents (merged from all parts). */
  stagingDir: string;
  /** Resolution chosen by the user for this entity id. */
  resolution: CollisionResolution;
  /** Whether secret fields were included in the export. */
  includeSecrets: boolean;
  /**
   * Filesystem undo closures, run in reverse by the import orchestrator if the
   * apply transaction fails. The SQLite transaction covers DB rows; these cover
   * file writes (which it can't). Optional: callers that don't need rollback
   * (e.g. unit tests) may omit it, and writes then happen without snapshots.
   */
  fsUndo?: Array<() => void>;
  /** Cleanup closures, run after a successful commit (e.g. drop snapshots). */
  fsCleanup?: Array<() => void>;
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

/**
 * Resolve `relPath` under `baseDir` and assert it cannot escape — a path
 * traversal guard for manifest-supplied relative paths used as fs destinations.
 */
function assertUnder(baseDir: string, relPath: string): string {
  const root = resolve(baseDir);
  const abs = resolve(root, relPath);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`path escapes target dir: ${relPath}`);
  }
  return abs;
}

/** List regular files under `root` as posix-style relative paths (sync). */
function listFilesRel(root: string): string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) stack.push(abs);
      else if (st.isFile()) out.push(relative(root, abs).split("\\").join("/"));
    }
  }
  return out;
}

/**
 * Copy `srcDir` over `destDir` (merge semantics: existing files survive unless
 * overwritten), registering a filesystem-undo closure on `ctx` so the import
 * can roll the directory back if a later entity fails. When `ctx.fsUndo` is
 * absent the snapshot is skipped and this behaves like a plain merge copy.
 */
function mergeDirWithUndo(
  ctx: ApplyContext,
  destDir: string,
  srcDir: string,
): void {
  if (!ctx.fsUndo) {
    mkdirSync(destDir, { recursive: true });
    copyTreeInto(srcDir, destDir);
    return;
  }
  if (existsSync(destDir)) {
    // Snapshot the live dir by renaming it aside, restore the original content,
    // then merge the import on top.
    const backup = `${destDir}.preimport-${randomUUID().slice(0, 8)}`;
    renameSync(destDir, backup);
    ctx.fsUndo.push(() => {
      // Atomic-ish swap: move the merged dir aside (reversible) BEFORE deleting
      // anything, restore the snapshot, then delete the merged copy last — so a
      // failing rename can never leave destDir empty with the snapshot gone.
      const merged = `${destDir}.failed-${randomUUID().slice(0, 8)}`;
      let movedMerged = false;
      if (existsSync(destDir)) {
        renameSync(destDir, merged);
        movedMerged = true;
      }
      try {
        renameSync(backup, destDir);
      } catch (err) {
        if (movedMerged) {
          try {
            renameSync(merged, destDir);
          } catch {
            // both copies remain on disk for manual recovery
          }
        }
        throw err;
      }
      try {
        rmSync(merged, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });
    ctx.fsCleanup?.push(() => {
      try {
        rmSync(backup, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });
    mkdirSync(destDir, { recursive: true });
    copyTreeInto(backup, destDir);
  } else {
    ctx.fsUndo.push(() => {
      try {
        rmSync(destDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });
    mkdirSync(destDir, { recursive: true });
  }
  copyTreeInto(srcDir, destDir);
}

/**
 * Capture the current agent store and return an undo closure that restores it.
 * The agent applier writes openclaw.json via the production writer, which in the
 * default "only" mode strips agents.list and mirrors each agent to
 * <state>/agents/<id>/agent.json (upsert-only — it never restores prior bytes).
 * So snapshotting openclaw.json alone is NOT enough: we must also snapshot the
 * mirror files, or a failed import leaves the imported/overwritten agent live.
 * The import pushes this once so an agent apply can roll back atomically with
 * the DB transaction.
 */
export function snapshotOpenClawConfigUndo(): () => void {
  const cfgPath = getConfigPath();
  const cfgPrior = existsSync(cfgPath) ? readFileSync(cfgPath) : null;

  const agentsDir = statePath("agents");
  const priorAgentFiles = new Map<string, Buffer>();
  for (const rel of listFilesRel(agentsDir)) {
    try {
      priorAgentFiles.set(rel, readFileSync(join(agentsDir, rel)));
    } catch {
      // ignore unreadable file
    }
  }

  return () => {
    try {
      if (cfgPrior == null) rmSync(cfgPath, { force: true });
      else writeFileSync(cfgPath, cfgPrior);
    } catch {
      // best-effort
    }
    try {
      const nowFiles = new Set(listFilesRel(agentsDir));
      for (const [rel, bytes] of priorAgentFiles) {
        const abs = join(agentsDir, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, bytes);
      }
      // Remove any mirror file the import newly created.
      for (const rel of nowFiles) {
        if (!priorAgentFiles.has(rel)) {
          try {
            rmSync(join(agentsDir, rel), { force: true });
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // best-effort
    }
  };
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
    // entity.id comes from a (possibly hostile) manifest and is used as a path
    // segment — guard against traversal out of staging or the skills root.
    const srcDir = assertUnder(join(ctx.stagingDir, "skills"), entity.id);
    const destDir = assertUnder(skillApplyRoot, entity.id);
    mergeDirWithUndo(ctx, destDir, srcDir);
    return true;
  },
};

// ---------------------------------------------------------------------------
// System-note applier: restore an operator NOTES.md refinement for a BUNDLED
// system skill. The gate stays "only if that skill is present on this
// instance" (checked against the bundled dirs), but the restore destination
// is the SHARED notes home (`<skillApplyRoot>/<id>/NOTES.md`, i.e.
// custom-skills) — never the deploy-managed skill dir itself, which
// skills-sync overwrites and which loaders no longer read notes from. An
// existing shared NOTES.md is merged, not clobbered.
// ---------------------------------------------------------------------------

let systemNoteApplyRoots: string[] = [];

/** Directories holding bundled system skills (e.g. ~/.openclaw/skills and
 *  ~/.openclaw/skill-data) — used only to check the skill exists here. */
export function configureSystemNoteApplyRoots(roots: string[]): void {
  systemNoteApplyRoots = roots.slice();
}

/** The system-skill dir for `id` across the apply roots, or null if absent. */
function findSystemSkillDirForApply(id: string): string | null {
  for (const root of systemNoteApplyRoots) {
    const dir = join(root, id);
    try {
      if (statSync(dir).isDirectory()) return dir;
    } catch {
      // try next root
    }
  }
  return null;
}

export const systemNoteApplier: EntityApplier = {
  type: "systemNote",
  exists(id) {
    // Notes live in the shared home now — that's what a restore would touch.
    if (!skillApplyRoot) return false;
    try {
      return statSync(join(assertUnder(skillApplyRoot, id), "NOTES.md")).isFile();
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    if (ctx.resolution === "clone") {
      throw new Error("system note clone resolution not yet supported");
    }
    // assertUnder validates the (untrusted) id can't escape the staging dir.
    const srcFile = join(
      assertUnder(join(ctx.stagingDir, "system-notes"), entity.id),
      "NOTES.md",
    );
    if (!existsSync(srcFile)) return false;
    // Only attach notes for a bundled system skill that exists on this instance.
    if (!findSystemSkillDirForApply(entity.id)) return false;
    if (!skillApplyRoot) {
      throw new Error("skill apply root not configured");
    }
    const destDir = assertUnder(skillApplyRoot, entity.id);
    const destFile = join(destDir, "NOTES.md");
    const prior = existsSync(destFile) ? readFileSync(destFile) : null;
    ctx.fsUndo?.push(() => {
      try {
        if (prior == null) rmSync(destFile, { force: true });
        else writeFileSync(destFile, prior);
      } catch {
        // best effort
      }
    });
    mkdirSync(destDir, { recursive: true });
    if (prior != null && ctx.resolution === "overwrite") {
      // Merge rather than clobber: the shared file may hold newer lessons
      // saved since the backup was taken.
      writeFileSync(destFile, mergeNoteContents(prior.toString("utf-8"), readFileSync(srcFile, "utf-8")));
    } else {
      copyFileSync(srcFile, destFile);
    }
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
    // No inner transaction: applyImport wraps the whole import in a single
    // SQLite transaction and node:sqlite cannot nest BEGIN — an inner BEGIN
    // would throw "cannot start a transaction within a transaction".
    const existingJob = db
      .prepare(`SELECT * FROM jobs WHERE id = ?`)
      .get(...sqlParams(entity.id)) as Record<string, unknown> | undefined;
    const clean = (row: Record<string, unknown>, existing: Record<string, unknown> | null) =>
      ctx.includeSecrets
        ? row
        : (restoreRedacted(row, existing) as Record<string, unknown>);
    upsertRow("jobs", clean(bundle.job, existingJob ?? null));
    // Clear dependents then reinsert to match the exported state exactly.
    db.prepare(`DELETE FROM runs WHERE jobId = ?`).run(...sqlParams(entity.id));
    db.prepare(`DELETE FROM tasks WHERE jobId = ?`).run(...sqlParams(entity.id));
    db.prepare(`DELETE FROM activities WHERE jobId = ?`).run(...sqlParams(entity.id));
    db.prepare(`DELETE FROM messages WHERE jobId = ?`).run(...sqlParams(entity.id));
    for (const r of bundle.runs) upsertRow("runs", clean(r, null));
    for (const t of bundle.tasks) upsertRow("tasks", clean(t, null));
    for (const a of bundle.activities) upsertRow("activities", clean(a, null));
    for (const m of bundle.messages) upsertRow("messages", clean(m, null));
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
    const incoming = readJsonFromStaging<Record<string, unknown>>(
      ctx.stagingDir,
      `workspaces/${entity.id}/metadata.json`,
    );
    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM workspaces WHERE id = ?`)
      .get(...sqlParams(entity.id)) as Record<string, unknown> | undefined;
    const meta = ctx.includeSecrets
      ? incoming
      : (restoreRedacted(incoming, existing ?? null) as Record<string, unknown>);
    upsertRow("workspaces", meta);

    // Restore file tree if it was included in the export.
    const filesDir = join(ctx.stagingDir, "workspaces", entity.id, "files");
    const localPath = meta.localPath as string | undefined;
    if (localPath && existsSync(filesDir)) {
      mergeDirWithUndo(ctx, localPath, filesDir);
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

    const rawIncoming = readJsonFromStaging<OpenClawAgentEntry>(
      ctx.stagingDir,
      `agents/${entity.id}/config.json`,
    );

    // 1. Upsert openclaw.json entry -- under the shared config lock with a
    //    fresh in-lock read and a runtime snapshot refresh (#139). The raw
    //    write this replaces was invisible to the running gateway, whose next
    //    own write mirror-upserted its STALE agents list back over the freshly
    //    restored agent (restore silently reverted until restart).
    let incoming: OpenClawAgentEntry = rawIncoming;
    await mutateConfigFile((fresh) => {
      if (!fresh.agents) fresh.agents = {};
      const agents = fresh.agents as Record<string, unknown>;
      if (!Array.isArray(agents.list)) agents.list = [];
      const list = agents.list as OpenClawAgentEntry[];
      const existingIdx = list.findIndex((a) => a.id === entity.id);

      // When the export carried no secrets, restore redacted fields from the
      // live entry (or drop them) so we never overwrite a live credential with
      // the sentinel and never persist the literal sentinel.
      incoming = ctx.includeSecrets
        ? rawIncoming
        : (restoreRedacted(
            rawIncoming,
            existingIdx >= 0 ? list[existingIdx] : null,
          ) as OpenClawAgentEntry);

      if (existingIdx >= 0) {
        list[existingIdx] = incoming;
      } else {
        list.push(incoming);
      }
      return true;
    });

    // 2. Restore workspace dir (working files; the skills/ subdir was excluded
    //    on pack and is restored separately below).
    const workspaceSrc = join(ctx.stagingDir, "agents", entity.id, "workspace");
    const workspacePath = incoming.workspace as string | undefined;
    if (workspacePath && existsSync(workspaceSrc)) {
      mergeDirWithUndo(ctx, workspacePath, workspaceSrc);
    }

    // 2b. Restore per-agent skills into <workspace>/skills/.
    const skillsSrc = join(ctx.stagingDir, "agents", entity.id, "skills");
    if (workspacePath && existsSync(skillsSrc)) {
      mergeDirWithUndo(ctx, join(workspacePath, "skills"), skillsSrc);
    }

    // 3. Upsert workspaces table row.
    const wsRowPath = join(
      ctx.stagingDir,
      "agents",
      entity.id,
      "workspace-row.json",
    );
    if (existsSync(wsRowPath)) {
      const rawWsRow = JSON.parse(readFileSync(wsRowPath, "utf-8")) as Record<
        string,
        unknown
      >;
      const db = getDb();
      const existingWs = db
        .prepare(`SELECT * FROM workspaces WHERE id = ?`)
        .get(...sqlParams(rawWsRow.id as string)) as
        | Record<string, unknown>
        | undefined;
      const wsRow = ctx.includeSecrets
        ? rawWsRow
        : (restoreRedacted(rawWsRow, existingWs ?? null) as Record<string, unknown>);
      upsertRow("workspaces", wsRow);
    }

    return true;
  },
};

// ---------------------------------------------------------------------------
// Flow applier: restore the source dir byte-exact (so sourceHash matches and
// triggers survive) and re-path the build row to the target host.
// ---------------------------------------------------------------------------

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Collision proxy: a flow is "live" if it has any build row in this workspace. */
function flowExistsLive(workspaceId: string, flowName: string): boolean {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT 1 FROM flow_builds WHERE workspaceId = ? AND flowName = ? LIMIT 1`,
    )
    .get(...sqlParams(workspaceId, flowName));
  return !!row;
}

export const flowApplier: EntityApplier = {
  type: "flow",
  exists(id) {
    const { workspaceId, flowName } = splitFlowId(id);
    return flowExistsLive(workspaceId, flowName);
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    if (ctx.resolution === "clone") {
      throw new Error("flow clone resolution not yet supported");
    }
    const { workspaceId } = splitFlowId(entity.id);
    const seg = flowArchiveSegment(entity.id);
    const meta = readJsonFromStaging<{ flowPathRel: string; flowDirRel: string }>(
      ctx.stagingDir,
      `flows/${seg}/flow.json`,
    );
    const ws = getDb()
      .prepare(`SELECT localPath FROM workspaces WHERE id = ?`)
      .get(...sqlParams(workspaceId)) as { localPath?: string } | undefined;
    if (!ws?.localPath) {
      throw new Error(
        `flow target workspace missing or has no localPath: ${workspaceId}`,
      );
    }
    // flowDirRel / flowPathRel come from a (possibly hostile) manifest and are
    // used as fs destinations — assert they stay inside the workspace dir.
    const destFlowDir = assertUnder(ws.localPath, meta.flowDirRel);
    const srcDir = join(ctx.stagingDir, "flows", seg, "source");
    mergeDirWithUndo(ctx, destFlowDir, srcDir);

    // Restore the build row, re-pathed from the old host's flow dir to this one.
    const buildPath = join(ctx.stagingDir, "flows", seg, "build.json");
    if (existsSync(buildPath)) {
      const build = JSON.parse(readFileSync(buildPath, "utf-8")) as Record<
        string,
        unknown
      >;
      const newFlowPath = assertUnder(ws.localPath, meta.flowPathRel);
      const toPosix = (p: string) => p.split("\\").join("/");
      const oldFlowPath = typeof build.flowPath === "string" ? build.flowPath : "";
      // Normalise to posix for the prefix match so a Windows<->Linux restore
      // still re-paths absolute artifact references (dirname() is platform-bound).
      const oldFlowDirPosix = oldFlowPath
        ? toPosix(oldFlowPath).split("/").slice(0, -1).join("/")
        : "";
      const destFlowDirPosix = toPosix(destFlowDir);
      build.flowPath = newFlowPath;
      if (typeof build.artifact === "string") {
        try {
          const art = JSON.parse(build.artifact) as Record<string, unknown>;
          const rePath = (s: unknown): unknown => {
            if (typeof s !== "string" || !oldFlowDirPosix) return s;
            const sp = toPosix(s);
            return sp.startsWith(oldFlowDirPosix)
              ? destFlowDirPosix + sp.slice(oldFlowDirPosix.length)
              : s;
          };
          art.cwd = destFlowDir;
          if (typeof art.command === "string") art.command = rePath(art.command);
          if (Array.isArray(art.args)) art.args = art.args.map(rePath);
          // Restore the live build's artifact.env when the no-secrets export
          // deleted it, so an overwrite import never wipes live runtime env.
          if (
            !ctx.includeSecrets &&
            art.env === undefined &&
            typeof build.id === "string"
          ) {
            const live = getDb()
              .prepare(`SELECT artifact FROM flow_builds WHERE id = ?`)
              .get(...sqlParams(build.id)) as { artifact?: string } | undefined;
            if (live?.artifact) {
              try {
                const liveArt = JSON.parse(live.artifact) as Record<string, unknown>;
                if (liveArt.env !== undefined) art.env = liveArt.env;
              } catch {
                // leave env absent
              }
            }
          }
          build.artifact = JSON.stringify(art);
        } catch {
          // leave artifact as-is if it doesn't parse
        }
      }
      upsertRow("flow_builds", build);
    }
    return true;
  },
};

// ---------------------------------------------------------------------------
// Flow-provider applier: upsert the row, but force it back to a non-running
// "draft" state so the operator re-approves on the target (providers execute
// code and carry their own approval lifecycle).
// ---------------------------------------------------------------------------

export const flowProviderApplier: EntityApplier = {
  type: "flowProvider",
  exists(id) {
    return getFlowProvider(id) != null;
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    if (ctx.resolution === "clone") {
      throw new Error("flow provider clone resolution not yet supported");
    }
    const rawRow = readJsonFromStaging<Record<string, unknown>>(
      ctx.stagingDir,
      `flowProviders/${entity.id}.json`,
    );
    const row: Record<string, unknown> = { ...rawRow };
    if (!ctx.includeSecrets) {
      const existing = getDb()
        .prepare(`SELECT * FROM flow_providers WHERE id = ?`)
        .get(...sqlParams(entity.id)) as Record<string, unknown> | undefined;
      for (const col of ["manifestJson", "artifactJson"]) {
        if (typeof row[col] !== "string") continue;
        const incoming = safeParse(row[col] as string);
        const live =
          existing && typeof existing[col] === "string"
            ? safeParse(existing[col] as string)
            : null;
        row[col] = JSON.stringify(restoreRedacted(incoming, live));
      }
    }
    // Always import in a non-running state pending operator re-approval.
    row.state = "draft";
    row.approvedAt = null;
    row.approvedBy = null;
    row.lastError = null;
    upsertRow("flow_providers", row);
    return true;
  },
};

export const projectsApplier: EntityApplier = {
  type: "projects",
  exists() {
    return true;
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip") return false;
    if (ctx.resolution === "clone") {
      throw new Error("projects clone resolution is not supported");
    }
    const incoming = readJsonFromStaging<ProjectsBackupState>(
      ctx.stagingDir,
      "projects/easy.db.json",
    );
    const previous = exportProjectsBackupState();
    // The orchestration import transaction cannot cover easy.db, so register a
    // compensating restore before applying. A later entity failure replays it.
    ctx.fsUndo?.push(() => restoreProjectsBackupState(previous));
    restoreProjectsBackupState(incoming);
    return true;
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const appliers: Record<EntityType, EntityApplier | null> = {
  agent: agentApplier,
  skill: skillApplier, // shared custom skills
  systemNote: systemNoteApplier,
  workspace: workspaceApplier,
  job: jobApplier,
  flow: flowApplier,
  flowProvider: flowProviderApplier,
  projects: projectsApplier,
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
