// Per-entity-type importers. Each applier takes zip entries from a staged
// import directory and restores them. Collision resolution is per-entity:
//
//   - overwrite: replace existing rows/files
//   - skip: leave existing state untouched
//
// When the import runs with includeSecrets=false and the entity being
// overwritten contains secret fields, the existing secret values are
// preserved — the import never wipes live credentials.

import { composeAgentsIntoConfig, mutateConfigFile } from "../config/mutate.js";
import {
  readdirSync,
  readFileSync,
  lstatSync,
  statSync,
  chmodSync,
  mkdirSync,
  copyFileSync,
  existsSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  easyConfigHomePath,
  easyStatePath as statePath,
  resolveEasyConfigPath as getConfigPath,
  resolveEasyCustomSkillsDir,
} from "../canon/paths.js";
import {
  getOrchestrationDb as getDb,
  sqlParams,
} from "../easy-db/orchestration-store.js";
import type { FlowArtifactSpec } from "../flowdown/builds/artifact-spec.js";
import {
  assertFlowBuildArtifactIntegrity,
  flowBuildArtifactRoot,
  protectFlowBuildArtifactDirectory,
  removeFlowBuildArtifactDirectory,
} from "../flowdown/builds/artifacts.js";
import { getContactList } from "../flowdown/runtime/contacts.js";
import type { EntityType, ManifestEntity } from "./manifest.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { restoreRedacted } from "./redact.js";
import {
  splitFlowId,
  flowArchiveSegment,
  projectSkillArchiveBase,
  type PortableFlowTriggerState,
} from "./pack.js";
import { mergeNoteContents } from "../agents/skills/notes.js";
import { getFlowProvider } from "../flowdown/store/provider-registry.js";
import { listFlows } from "../flowdown/list.js";
import {
  flowTriggerRequiresStagedActivation,
  setFlowTriggerState,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "../flowdown/store/trigger-registry.js";
import { resolveWorkspaceBase } from "../workspaces/files.js";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import {
  applySettingsToRow,
  getMemorySystem,
  readSettings,
  registerMemorySystem,
} from "../knowledge/memory-systems.js";
import {
  getScheduledTaskAdapter,
  type PortableScheduledTask,
} from "./scheduled-task-adapter.js";
import {
  createProjectSkill,
  deleteProjectSkillPermanently,
  getProjectSkill,
  parseProjectSkillEntityId,
  projectSkillEntityId,
  resolveProjectSkillDirectory,
  setProjectSkillVisibility,
  updateProjectSkill,
  type ProjectSkillRef,
  type ProjectSkillVisibility,
} from "../projects/skills-store.js";

export type CollisionResolution = "overwrite" | "skip";

export interface ApplyContext {
  /** Directory containing the extracted zip contents (merged from all parts). */
  stagingDir: string;
  /** Resolution chosen by the user for this entity id. */
  resolution: CollisionResolution;
  /** Whether secret fields were included in the export. */
  includeSecrets: boolean;
  /** Immutable source-to-target identity map from the reviewed import plan. */
  entityIdMap?: Record<string, string>;
  /** Immutable source-to-target Project map from the reviewed import plan. */
  projectIdMap?: Record<string, string>;
  /** Target id for the entity currently being applied. */
  targetId?: string;
  /**
   * Filesystem undo closures, run in reverse by the import orchestrator if the
   * apply transaction fails. The SQLite transaction covers DB rows; these cover
   * file writes (which it can't). Optional: callers that don't need rollback
   * (e.g. unit tests) may omit it, and writes then happen without snapshots.
   */
  fsUndo?: Array<() => void | Promise<void>>;
  /** Cleanup closures, run after a successful commit (e.g. drop snapshots). */
  fsCleanup?: Array<() => void | Promise<void>>;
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

function parsePortableArtifactExecutableFiles(
  artifact: Record<string, unknown>,
): string[] | null {
  const version = artifact.integrityVersion;
  if (version == null) return null;
  if (version !== 2) {
    throw new Error(`unsupported Flowdown artifact integrity version: ${String(version)}`);
  }
  if (!Array.isArray(artifact.executableFiles) || artifact.executableFiles.length > 4_096) {
    throw new Error(
      "Flowdown v2 artifact executableFiles must be an array with at most 4096 entries",
    );
  }

  const seen = new Set<string>();
  const files: string[] = [];
  for (const value of artifact.executableFiles) {
    if (
      typeof value !== "string"
      || !value
      || value !== value.trim()
      || value.includes("\\")
      || value.includes("\0")
      || /^[a-z]:/iu.test(value)
    ) {
      throw new Error("Flowdown artifact executableFiles contains an invalid portable path");
    }
    const segments = value.split("/");
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error(`Flowdown artifact executable path is not canonical: ${value}`);
    }
    if (seen.has(value)) {
      throw new Error(`Flowdown artifact executable path is duplicated: ${value}`);
    }
    seen.add(value);
    files.push(value);
  }
  files.sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")));
  return files;
}

function validateImportedFlowArtifactSpec(
  artifact: Record<string, unknown>,
): string[] | null {
  if (typeof artifact.command !== "string" || !artifact.command.trim()) {
    throw new Error("imported Flowdown artifact.command is required");
  }
  if (
    artifact.args != null
    && (!Array.isArray(artifact.args) || artifact.args.some((arg) => typeof arg !== "string"))
  ) {
    throw new Error("imported Flowdown artifact.args must be an array of strings");
  }
  if (artifact.cwd != null && typeof artifact.cwd !== "string") {
    throw new Error("imported Flowdown artifact.cwd must be a string");
  }
  if (
    artifact.env != null
    && (
      typeof artifact.env !== "object"
      || Array.isArray(artifact.env)
      || Object.values(artifact.env).some((value) => typeof value !== "string")
    )
  ) {
    throw new Error("imported Flowdown artifact.env must be an object of string values");
  }
  if (
    artifact.acceptanceConfigPath != null
    && typeof artifact.acceptanceConfigPath !== "string"
  ) {
    throw new Error("imported Flowdown artifact.acceptanceConfigPath must be a string");
  }
  if (
    artifact.integrityHash != null
    && (typeof artifact.integrityHash !== "string"
      || !/^[a-f0-9]{64}$/u.test(artifact.integrityHash))
  ) {
    throw new Error("imported Flowdown artifact.integrityHash must be a SHA-256 digest");
  }
  if (artifact.integrityVersion != null && artifact.integrityVersion !== 2) {
    throw new Error("imported Flowdown artifact.integrityVersion must be 2");
  }
  if (artifact.integrityVersion == null && artifact.executableFiles != null) {
    throw new Error("imported Flowdown artifact.executableFiles requires integrityVersion 2");
  }
  return parsePortableArtifactExecutableFiles(artifact);
}

function restorePortableArtifactExecutableFiles(
  artifactDir: string,
  files: readonly string[],
): void {
  for (const relativePath of files) {
    const filePath = assertUnder(artifactDir, relativePath);
    const file = lstatSync(filePath);
    if (!file.isFile() || file.isSymbolicLink()) {
      throw new Error(
        `Flowdown artifact executable path is not a regular file: ${relativePath}`,
      );
    }
    if (process.platform !== "win32") {
      chmodSync(filePath, file.mode | 0o111);
    }
  }
}

function restoreLegacyArtifactCommandExecutable(
  artifactDir: string,
  artifact: Record<string, unknown>,
): void {
  if (process.platform === "win32" || typeof artifact.command !== "string") return;
  const command = artifact.command.trim();
  if (!command) return;
  const pathLike = command.startsWith(".") || command.includes("/") || command.includes("\\");
  if (!pathLike && !isAbsolute(command)) return;
  const commandPath = isAbsolute(command) ? resolve(command) : resolve(artifactDir, command);
  const relativeCommand = relative(resolve(artifactDir), commandPath);
  if (
    !relativeCommand
    || relativeCommand === ".."
    || relativeCommand.startsWith(`..${sep}`)
    || isAbsolute(relativeCommand)
  ) return;
  const file = lstatSync(commandPath);
  if (!file.isFile() || file.isSymbolicLink()) return;
  chmodSync(commandPath, file.mode | 0o111);
}

function mappedId(ctx: ApplyContext, type: EntityType, sourceId: unknown): string | null {
  if (typeof sourceId !== "string" || !sourceId) return null;
  return ctx.entityIdMap?.[`${type}:${sourceId}`] ?? sourceId;
}

function portableWorkspacePath(meta: Record<string, unknown>, targetId: string): string {
  const slug = String(meta.slug ?? meta.name ?? "workspace")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "workspace";
  const suffix = targetId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "imported";
  return assertUnder(resolveWorkspaceBase(), `${slug}-${suffix}`);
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
        removeFlowBuildArtifactDirectory(merged);
      } catch {
        // ignore
      }
    });
    ctx.fsCleanup?.push(() => {
      try {
        removeFlowBuildArtifactDirectory(backup);
      } catch {
        // ignore
      }
    });
    mkdirSync(destDir, { recursive: true });
    copyTreeInto(backup, destDir);
  } else {
    ctx.fsUndo.push(() => {
      try {
        removeFlowBuildArtifactDirectory(destDir);
      } catch {
        // ignore
      }
    });
    mkdirSync(destDir, { recursive: true });
  }
  copyTreeInto(srcDir, destDir);
}

// ---------------------------------------------------------------------------
// Skill applier
// ---------------------------------------------------------------------------

/**
 * The import-side skill roots come from the canon, and are ONE record per
 * process when a caller overrides them. Same change and same reasons as
 * `skillRootsState` in `pack.ts`: they used to be handed in by
 * `plugin/index.ts` as `os.homedir()` + a hard-coded `.openclaw` segment, and
 * the gateway already resolves that fact through the canon.
 *
 * An unconfigured apply root used to be a real state -- the applier threw
 * "skill apply root not configured" -- and it no longer is, because the canon
 * always answers. The throw stays for the override path.
 */
interface BackupApplyRoots {
  /** null = not overridden; the canon answers. */
  skillApplyRoot: string | null;
  systemNoteApplyRoots: string[] | null;
}

const APPLY_ROOTS_SLOT = Symbol.for("easy.backup.apply-roots");

function applyRootsState(): BackupApplyRoots {
  return resolveGlobalSingleton<BackupApplyRoots>(APPLY_ROOTS_SLOT, () => ({
    skillApplyRoot: null,
    systemNoteApplyRoots: null,
  }));
}

/** Where an imported shared skill is written: `<configHome>/custom-skills`. */
function effectiveSkillApplyRoot(): string {
  return applyRootsState().skillApplyRoot ?? resolveEasyCustomSkillsDir();
}

/** The bundled system-skill trees, used only to check a skill exists here. */
function effectiveSystemNoteApplyRoots(): string[] {
  return (
    applyRootsState().systemNoteApplyRoots ?? [
      easyConfigHomePath("skills"),
      easyConfigHomePath("skill-data"),
    ]
  );
}

/** Where an imported shared skill lands. The canon's answer unless overridden. */
export function backupSkillApplyRoot(): string {
  return effectiveSkillApplyRoot();
}

/** The bundled system-skill roots the systemNote applier gates on. */
export function backupSystemNoteApplyRoots(): string[] {
  return effectiveSystemNoteApplyRoots();
}

/** Override the directory imported skill folders are written to. Tests only. */
export function configureSkillApplyRoot(root: string): void {
  applyRootsState().skillApplyRoot = root;
}

export const skillApplier: EntityApplier = {
  type: "skill",
  exists(id) {
    const skillApplyRoot = effectiveSkillApplyRoot();
    try {
      return statSync(join(skillApplyRoot, id)).isDirectory();
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    const skillApplyRoot = effectiveSkillApplyRoot();
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    // entity.id comes from a (possibly hostile) manifest and is used as a path
    // segment — guard against traversal out of staging or the skills root.
    const srcDir = assertUnder(join(ctx.stagingDir, "skills"), entity.id);
    const destDir = assertUnder(skillApplyRoot, entity.id);
    mergeDirWithUndo(ctx, destDir, srcDir);
    return true;
  },
};

// ---------------------------------------------------------------------------
// Project-skill applier
// ---------------------------------------------------------------------------

function projectSkillFilesFromDirectory(directory: string): Array<{
  filePath: string;
  content: Buffer;
}> {
  return listFilesRel(directory).map((filePath) => ({
    filePath,
    content: readFileSync(join(directory, filePath)),
  }));
}

function validateProjectSkillManifestEntity(entity: ManifestEntity): ProjectSkillRef {
  const source = parseProjectSkillEntityId(entity.id);
  const metadata = entity.projectSkill;
  if (
    !metadata ||
    metadata.sourceProjectId !== source.projectId ||
    metadata.library !== source.library ||
    !["force", "hint", "search", "routed"].includes(metadata.visibility)
  ) {
    throw new Error(`invalid project skill manifest metadata: ${entity.id}`);
  }
  return source;
}

export const projectSkillApplier: EntityApplier = {
  type: "projectSkill",
  exists(id) {
    try {
      return existsSync(resolveProjectSkillDirectory(parseProjectSkillEntityId(id)));
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    const source = validateProjectSkillManifestEntity(entity);
    const target = parseProjectSkillEntityId(ctx.targetId ?? entity.id);
    const sourceDirectory = assertUnder(ctx.stagingDir, projectSkillArchiveBase(source));
    const incomingFiles = projectSkillFilesFromDirectory(sourceDirectory);
    if (!incomingFiles.some((file) => file.filePath === "SKILL.md")) {
      throw new Error(`project skill archive is missing SKILL.md: ${entity.id}`);
    }

    const existed = this.exists(projectSkillEntityId(target));
    if (ctx.resolution === "skip" && existed) return false;
    const targetDirectory = resolveProjectSkillDirectory(target);
    const priorFiles = existed ? projectSkillFilesFromDirectory(targetDirectory) : null;
    const priorMetadata = existed ? await getProjectSkill(target) : null;
    ctx.fsUndo?.push(async () => {
      if (priorFiles) {
        await updateProjectSkill({ ...target, files: priorFiles });
        if (priorMetadata) {
          await setProjectSkillVisibility({
            projectId: target.projectId,
            name: target.name,
            visibility: priorMetadata.visibility,
          });
        }
      } else {
        try {
          await deleteProjectSkillPermanently(target);
        } catch {
          // The forward write may have failed before creating the target.
        }
      }
    });

    if (existed) await updateProjectSkill({ ...target, files: incomingFiles });
    else await createProjectSkill({ ...target, files: incomingFiles });
    await setProjectSkillVisibility({
      projectId: target.projectId,
      name: target.name,
      visibility: entity.projectSkill!.visibility as ProjectSkillVisibility,
    });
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

/** Directories holding bundled system skills (the config home's `skills` and
 *  `skill-data`) — used only to check the skill exists here. */
export function clearBackupApplyRootOverridesForTests(): void {
  const state = applyRootsState();
  state.skillApplyRoot = null;
  state.systemNoteApplyRoots = null;
}

export function configureSystemNoteApplyRoots(roots: string[]): void {
  applyRootsState().systemNoteApplyRoots = roots.slice();
}

/** The system-skill dir for `id` across the apply roots, or null if absent. */
function findSystemSkillDirForApply(id: string): string | null {
  for (const root of effectiveSystemNoteApplyRoots()) {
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
    const skillApplyRoot = effectiveSkillApplyRoot();
    try {
      return statSync(join(assertUnder(skillApplyRoot, id), "NOTES.md")).isFile();
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    if (ctx.resolution === "skip" && this.exists(entity.id)) return false;
    // assertUnder validates the (untrusted) id can't escape the staging dir.
    const srcFile = join(
      assertUnder(join(ctx.stagingDir, "system-notes"), entity.id),
      "NOTES.md",
    );
    if (!existsSync(srcFile)) return false;
    // Only attach notes for a bundled system skill that exists on this instance.
    if (!findSystemSkillDirForApply(entity.id)) return false;
    const skillApplyRoot = effectiveSkillApplyRoot();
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
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) return false;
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
      .get(...sqlParams(targetId)) as Record<string, unknown> | undefined;
    const clean = (row: Record<string, unknown>, existing: Record<string, unknown> | null) =>
      ctx.includeSecrets
        ? row
        : (restoreRedacted(row, existing) as Record<string, unknown>);
    const job = clean({ ...bundle.job }, existingJob ?? null);
    job.id = targetId;
    if (typeof job.workspaces === "string") {
      try {
        job.workspaces = JSON.stringify(
          (JSON.parse(job.workspaces) as string[]).map((id) => mappedId(ctx, "workspace", id) ?? id),
        );
      } catch {
        // preserve malformed legacy value for owner validation
      }
    }
    job.createdByAgent = mappedId(ctx, "agent", job.createdByAgent);
    upsertRow("jobs", job);
    // Clear dependents then reinsert to match the exported state exactly.
    db.prepare(`DELETE FROM runs WHERE jobId = ?`).run(...sqlParams(targetId));
    db.prepare(`DELETE FROM tasks WHERE jobId = ?`).run(...sqlParams(targetId));
    db.prepare(`DELETE FROM activities WHERE jobId = ?`).run(...sqlParams(targetId));
    db.prepare(`DELETE FROM messages WHERE jobId = ?`).run(...sqlParams(targetId));
    for (const source of bundle.runs) upsertRow("runs", { ...clean(source, null), jobId: targetId });
    for (const source of bundle.tasks) {
      const task: Record<string, unknown> = { ...clean(source, null), jobId: targetId };
      task.assignedTo = mappedId(ctx, "agent", task.assignedTo);
      upsertRow("tasks", task);
    }
    for (const source of bundle.activities) {
      const activity: Record<string, unknown> = { ...clean(source, null), jobId: targetId };
      activity.agent = mappedId(ctx, "agent", activity.agent) ?? activity.agent;
      upsertRow("activities", activity);
    }
    for (const source of bundle.messages) {
      const message: Record<string, unknown> = { ...clean(source, null), jobId: targetId };
      message.fromAgentId = mappedId(ctx, "agent", message.fromAgentId) ?? message.fromAgentId;
      message.toAgentId = mappedId(ctx, "agent", message.toAgentId);
      upsertRow("messages", message);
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
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) return false;
    const incoming = readJsonFromStaging<Record<string, unknown>>(
      ctx.stagingDir,
      `workspaces/${entity.id}/metadata.json`,
    );
    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM workspaces WHERE id = ?`)
      .get(...sqlParams(targetId)) as Record<string, unknown> | undefined;
    const incomingAgentId = mappedId(ctx, "agent", incoming.agentId);
    if (existing?.agentId === ENGRAM_AGENT_ID || incomingAgentId === ENGRAM_AGENT_ID) {
      throw new Error("protected_system_agent: backup restore cannot overwrite Engram's agent workspace");
    }
    const meta = ctx.includeSecrets
      ? incoming
      : (restoreRedacted(incoming, existing ?? null) as Record<string, unknown>);
    meta.id = targetId;
    meta.agentId = incomingAgentId;
    meta.localPath = typeof existing?.localPath === "string" && existing.localPath
      ? existing.localPath
      : portableWorkspacePath(meta, targetId);
    meta.isDefault = existing?.isDefault ?? 0;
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
    const targetId = ctx.targetId ?? entity.id;
    if (targetId === ENGRAM_AGENT_ID) {
      throw new Error("protected_system_agent: backup restore cannot overwrite Engram");
    }
    if (ctx.resolution === "skip" && this.exists(targetId)) return false;

    const rawIncoming = readJsonFromStaging<OpenClawAgentEntry>(
      ctx.stagingDir,
      `agents/${entity.id}/config.json`,
    );
    const wsRowPath = join(ctx.stagingDir, "agents", entity.id, "workspace-row.json");
    const rawWsRow = existsSync(wsRowPath)
      ? JSON.parse(readFileSync(wsRowPath, "utf-8")) as Record<string, unknown>
      : null;
    const sourceWorkspaceId = typeof rawWsRow?.id === "string" ? rawWsRow.id : null;
    const targetWorkspaceId = sourceWorkspaceId
      ? mappedId(ctx, "workspace", sourceWorkspaceId) ?? sourceWorkspaceId
      : null;
    const existingTargetWorkspace = targetWorkspaceId
      ? getDb().prepare("SELECT * FROM workspaces WHERE id = ?")
          .get(...sqlParams(targetWorkspaceId)) as Record<string, unknown> | undefined
      : undefined;
    const portableAgentWorkspace = rawWsRow && targetWorkspaceId
      ? portableWorkspacePath(rawWsRow, targetWorkspaceId)
      : portableWorkspacePath({ slug: targetId, name: entity.name }, targetId);

    // 1. Upsert openclaw.json entry -- under the shared config lock with a
    //    fresh in-lock read and a runtime snapshot refresh (#139). The raw
    //    write this replaces was invisible to the running gateway, whose next
    //    own write mirror-upserted its STALE agents list back over the freshly
    //    restored agent (restore silently reverted until restart).
    let incoming: OpenClawAgentEntry = { ...rawIncoming, id: targetId };
    let previousEntry: OpenClawAgentEntry | null = null;
    let appliedEntry: OpenClawAgentEntry | null = null;
    const registerConfigUndo = () => {
      if (!ctx.fsUndo || !appliedEntry) return;
      const expectedApplied = structuredClone(appliedEntry);
      const restorePrevious = previousEntry ? structuredClone(previousEntry) : null;
      ctx.fsUndo.push(async () => {
        try {
          await mutateConfigFile(
            (fresh) => {
              if (!fresh.agents) fresh.agents = {};
              const agents = fresh.agents as Record<string, unknown>;
              if (!Array.isArray(agents.list)) agents.list = [];
              const list = agents.list as OpenClawAgentEntry[];
              const currentIdx = list.findIndex((agent) => agent.id === targetId);
              const current = currentIdx >= 0 ? list[currentIdx] : null;
              if (!isDeepStrictEqual(current, expectedApplied)) {
                throw new Error(
                  `agent '${targetId}' changed after backup apply; refusing to overwrite newer state`,
                );
              }
              if (restorePrevious) {
                list[currentIdx] = structuredClone(restorePrevious);
              } else {
                // Semantic absence is restored with a tombstone so a stale
                // roster cannot resurrect an id created only by this import.
                list.splice(currentIdx, 1);
              }
              return true;
            },
            {
              label: "backup-agent-rollback",
              ...(restorePrevious ? {} : { agentFileDeleteIds: [targetId] }),
            },
          );
        } catch (error: any) {
          // The rollback is already durable. A runtime-refresh failure is not
          // a failed compensation and must not invite the import to replay it.
          if (error?.persisted !== true) throw error;
        }
      });
    };

    try {
      await mutateConfigFile(
        (fresh) => {
          if (!fresh.agents) fresh.agents = {};
          const agents = fresh.agents as Record<string, unknown>;
          if (!Array.isArray(agents.list)) agents.list = [];
          const list = agents.list as OpenClawAgentEntry[];
          const existingIdx = list.findIndex((agent) => agent.id === targetId);
          previousEntry = existingIdx >= 0 ? structuredClone(list[existingIdx]) : null;

          // When the export carried no secrets, restore redacted fields from the
          // live entry (or drop them) so we never overwrite a live credential with
          // the sentinel and never persist the literal sentinel.
          incoming = ctx.includeSecrets
            ? { ...rawIncoming, id: targetId }
            : (restoreRedacted(
                { ...rawIncoming, id: targetId },
                existingIdx >= 0 ? list[existingIdx] : null,
              ) as OpenClawAgentEntry);
          const liveWorkspace =
            existingIdx >= 0 && typeof list[existingIdx]?.workspace === "string"
              ? (list[existingIdx].workspace as string)
              : null;
          incoming.workspace =
            typeof existingTargetWorkspace?.localPath === "string"
              ? existingTargetWorkspace.localPath
              : (liveWorkspace ?? portableAgentWorkspace);
          appliedEntry = structuredClone(incoming);

          if (existingIdx >= 0) {
            list[existingIdx] = incoming;
          } else {
            list.push(incoming);
          }
          return true;
        },
        { label: "backup-agent-apply", agentFileReviveIds: [targetId] },
      );
    } catch (error: any) {
      if (error?.persisted === true) registerConfigUndo();
      throw error;
    }
    registerConfigUndo();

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
    if (rawWsRow && targetWorkspaceId) {
      const db = getDb();
      const existingWs = db
        .prepare(`SELECT * FROM workspaces WHERE id = ?`)
        .get(...sqlParams(targetWorkspaceId)) as
        | Record<string, unknown>
        | undefined;
      const wsRow = ctx.includeSecrets
        ? rawWsRow
        : (restoreRedacted(rawWsRow, existingWs ?? null) as Record<string, unknown>);
      wsRow.id = targetWorkspaceId;
      wsRow.agentId = mappedId(ctx, "agent", wsRow.agentId);
      wsRow.localPath = incoming.workspace;
      wsRow.isDefault = existingWs?.isDefault ?? 0;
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

function parsePortableFlowTriggerStates(
  value: unknown,
): PortableFlowTriggerState[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) {
    throw new Error("flow trigger state payload must be an array");
  }
  const seenIndexes = new Set<number>();
  return value.map((raw, rowIndex) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`flow trigger state row ${rowIndex} is invalid`);
    }
    const row = raw as Record<string, unknown>;
    const subscriptionIndex = row.subscriptionIndex;
    const triggerType = row.triggerType;
    const state = row.state;
    const fireCount = row.fireCount;
    const lastFiredAt = row.lastFiredAt;
    const registeredAt = row.registeredAt;
    if (
      !Number.isSafeInteger(subscriptionIndex) ||
      (subscriptionIndex as number) < 0
    ) {
      throw new Error(
        `flow trigger state row ${rowIndex} has an invalid subscriptionIndex`,
      );
    }
    if (seenIndexes.has(subscriptionIndex as number)) {
      throw new Error(
        `flow trigger state row ${rowIndex} duplicates subscriptionIndex`,
      );
    }
    seenIndexes.add(subscriptionIndex as number);
    if (typeof triggerType !== "string" || !triggerType) {
      throw new Error(
        `flow trigger state row ${rowIndex} has an invalid triggerType`,
      );
    }
    if (!isFlowTriggerRuntimeState(state)) {
      throw new Error(
        `flow trigger state row ${rowIndex} has an invalid state`,
      );
    }
    if (!Number.isSafeInteger(fireCount) || (fireCount as number) < 0) {
      throw new Error(
        `flow trigger state row ${rowIndex} has an invalid fireCount`,
      );
    }
    if (
      lastFiredAt !== null &&
      (!Number.isSafeInteger(lastFiredAt) || (lastFiredAt as number) < 0)
    ) {
      throw new Error(
        `flow trigger state row ${rowIndex} has an invalid lastFiredAt`,
      );
    }
    if (!Number.isSafeInteger(registeredAt) || (registeredAt as number) < 0) {
      throw new Error(
        `flow trigger state row ${rowIndex} has an invalid registeredAt`,
      );
    }
    return {
      subscriptionIndex: subscriptionIndex as number,
      triggerType,
      state,
      fireCount: fireCount as number,
      lastFiredAt: lastFiredAt as number | null,
      registeredAt: registeredAt as number,
    };
  });
}

function isFlowTriggerRuntimeState(
  value: unknown,
): value is FlowTriggerRuntimeState {
  return (
    value === "active" ||
    value === "draft" ||
    value === "disabled" ||
    value === "unregistered"
  );
}

async function restoreFlowTriggerStates(params: {
  payload: unknown;
  workspaceId: string;
  flowName: string;
  flowPath: string;
}): Promise<void> {
  // The field is additive. Backups created before it existed keep their
  // previous behaviour and do not mutate live trigger-state rows.
  const rows = parsePortableFlowTriggerStates(params.payload);
  if (rows === null) return;

  const flow = (
    await listFlows({
      workspaceId: params.workspaceId,
      includeUnregisteredTriggers: true,
    })
  ).find(
    (candidate) =>
      candidate.name === params.flowName &&
      resolve(candidate.path) === resolve(params.flowPath),
  );
  if (!flow) {
    throw new Error(
      `restored flow trigger declarations not found: ${params.workspaceId}/${params.flowName}`,
    );
  }
  if (rows.length !== flow.triggers.length) {
    throw new Error(
      `flow trigger state payload must cover every restored declaration for ${params.flowName}`,
    );
  }

  const mapped: Array<{
    row: PortableFlowTriggerState;
    subscription: FlowTriggerSubscription;
  }> = rows.map((row) => {
    const subscription = flow.triggers[row.subscriptionIndex];
    if (!subscription || subscription.type !== row.triggerType) {
      throw new Error(
        `restored flow trigger ${row.subscriptionIndex} does not match ${params.flowName}`,
      );
    }
    return { row, subscription };
  });

  const db = getDb();
  db.prepare(
    `DELETE FROM flow_trigger_state WHERE workspaceId = ? AND flowName = ?`,
  ).run(...sqlParams(params.workspaceId, params.flowName));
  for (const { row, subscription } of mapped) {
    setFlowTriggerState({
      subscription: {
        ...subscription,
        fireCount: row.fireCount,
        lastFiredAt: row.lastFiredAt ?? undefined,
        registeredAt: row.registeredAt,
      },
      // Provider/account admission belongs to the target instance. A backup is
      // not activation evidence, so external ingress always restores disabled.
      state: row.state === "active" && flowTriggerRequiresStagedActivation(subscription)
        ? "disabled"
        : row.state,
    });
  }
}

export const flowApplier: EntityApplier = {
  type: "flow",
  exists(id) {
    const { workspaceId, flowName } = splitFlowId(id);
    return flowExistsLive(workspaceId, flowName);
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) return false;
    const { workspaceId, flowName } = splitFlowId(targetId);
    const seg = flowArchiveSegment(entity.id);
    const meta = readJsonFromStaging<{
      flowPathRel: string;
      flowDirRel: string;
      triggerStates?: unknown;
    }>(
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
    const newFlowPath = assertUnder(ws.localPath, meta.flowPathRel);
    const srcDir = join(ctx.stagingDir, "flows", seg, "source");
    mergeDirWithUndo(ctx, destFlowDir, srcDir);

    // Restore the build row, re-pathed from the old host's flow dir to this one.
    const buildPath = join(ctx.stagingDir, "flows", seg, "build.json");
    if (existsSync(buildPath)) {
      const build = JSON.parse(readFileSync(buildPath, "utf-8")) as Record<
        string,
        unknown
      >;
      if (typeof build.id !== "string" || !build.id.trim()) {
        throw new Error("imported Flowdown build id is missing");
      }
      const existingBuildOwner = getDb()
        .prepare(`SELECT workspaceId, flowName FROM flow_builds WHERE id = ?`)
        .get(...sqlParams(build.id)) as {
          workspaceId?: string;
          flowName?: string;
        } | undefined;
      if (
        existingBuildOwner
        && (
          existingBuildOwner.workspaceId !== workspaceId
          || existingBuildOwner.flowName !== flowName
        )
      ) {
        // Build ids are globally unique. Reusing a portable source id for a
        // remapped target would make INSERT OR REPLACE delete the first flow's
        // accepted build row.
        build.id = `flow_build_${randomUUID()}`;
      }
      build.workspaceId = workspaceId;
      build.flowName = flowName;
      const sourceExecutionProjectId = typeof build.executionProjectId === "string"
        ? build.executionProjectId.trim()
        : "";
      build.executionProjectId = sourceExecutionProjectId
        ? (ctx.projectIdMap?.[sourceExecutionProjectId] ?? null)
        : null;
      const toPosix = (p: string) => p.split("\\").join("/");
      const oldFlowPath = typeof build.flowPath === "string" ? build.flowPath : "";
      // Normalise to posix for the prefix match so a Windows<->Linux restore
      // still re-paths absolute artifact references (dirname() is platform-bound).
      const oldFlowDirPosix = oldFlowPath
        ? toPosix(oldFlowPath).split("/").slice(0, -1).join("/")
        : "";
      const destFlowDirPosix = toPosix(destFlowDir);
      const artifactArchiveDir = join(ctx.stagingDir, "flows", seg, "artifact");
      const expectedArtifactAvailable = build.artifactAvailable == null
        || Number(build.artifactAvailable) !== 0;
      let restoredArtifactDir: string | null = null;
      if (expectedArtifactAvailable && existsSync(artifactArchiveDir)) {
        restoredArtifactDir = join(
          flowBuildArtifactRoot(),
          `flow_build_import_${randomUUID()}`,
        );
        mergeDirWithUndo(ctx, restoredArtifactDir, artifactArchiveDir);
      } else if (expectedArtifactAvailable) {
        // Older/incomplete archives did not carry immutable build bytes. Keep
        // the source, but never claim that mutable files are an accepted build.
        build.artifactAvailable = 0;
        build.cleanedAt = new Date().toISOString();
      }
      build.flowPath = newFlowPath;
      if (typeof build.artifact !== "string") {
        if (restoredArtifactDir) removeFlowBuildArtifactDirectory(restoredArtifactDir);
        throw new Error("imported Flowdown build artifact metadata is missing");
      }

      let parsedArtifact: unknown;
      try {
        parsedArtifact = JSON.parse(build.artifact) as unknown;
      } catch (cause) {
        if (restoredArtifactDir) removeFlowBuildArtifactDirectory(restoredArtifactDir);
        throw new Error("imported Flowdown build artifact metadata is invalid JSON", { cause });
      }
      if (!parsedArtifact || typeof parsedArtifact !== "object" || Array.isArray(parsedArtifact)) {
        if (restoredArtifactDir) removeFlowBuildArtifactDirectory(restoredArtifactDir);
        throw new Error("imported Flowdown build artifact metadata must be an object");
      }
      const art = parsedArtifact as Record<string, unknown>;

      try {
        const executableFiles = validateImportedFlowArtifactSpec(art);
        const oldArtifactCwdPosix = typeof art.cwd === "string" ? toPosix(art.cwd) : "";
        const restoredArtifactDirPosix = restoredArtifactDir
          ? toPosix(restoredArtifactDir)
          : "";
        const rePath = (s: unknown): unknown => {
          if (typeof s !== "string") return s;
          const sp = toPosix(s);
          if (
            oldArtifactCwdPosix
            && restoredArtifactDirPosix
            && (sp === oldArtifactCwdPosix || sp.startsWith(`${oldArtifactCwdPosix}/`))
          ) {
            return restoredArtifactDirPosix + sp.slice(oldArtifactCwdPosix.length);
          }
          return oldFlowDirPosix
            && (sp === oldFlowDirPosix || sp.startsWith(`${oldFlowDirPosix}/`))
            ? destFlowDirPosix + sp.slice(oldFlowDirPosix.length)
            : s;
        };
        art.cwd = restoredArtifactDir ?? destFlowDir;
        if (typeof art.command === "string") art.command = rePath(art.command);
        if (Array.isArray(art.args)) art.args = art.args.map(rePath);
        if (typeof art.acceptanceConfigPath === "string") {
          art.acceptanceConfigPath = rePath(art.acceptanceConfigPath);
        }
        if (restoredArtifactDir) {
          if (typeof art.integrityHash !== "string" || !art.integrityHash.trim()) {
            // Archives made before immutable content seals cannot prove that
            // their executable bytes are the accepted bytes.
            removeFlowBuildArtifactDirectory(restoredArtifactDir);
            restoredArtifactDir = null;
            art.cwd = destFlowDir;
            build.artifactAvailable = 0;
            build.cleanedAt = new Date().toISOString();
          } else {
            if (executableFiles) {
              art.executableFiles = executableFiles;
              restorePortableArtifactExecutableFiles(restoredArtifactDir, executableFiles);
              protectFlowBuildArtifactDirectory(restoredArtifactDir, executableFiles);
            } else {
              restoreLegacyArtifactCommandExecutable(restoredArtifactDir, art);
              protectFlowBuildArtifactDirectory(restoredArtifactDir);
            }
            assertFlowBuildArtifactIntegrity(art as unknown as FlowArtifactSpec);
            build.artifactAvailable = 1;
            build.cleanedAt = null;
          }
        }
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
      } catch (cause) {
        if (restoredArtifactDir) removeFlowBuildArtifactDirectory(restoredArtifactDir);
        throw cause;
      }
      if (build.status === "built") {
        const row = getDb()
          .prepare(
            `SELECT MAX(acceptedRevision) AS revision
               FROM flow_builds
              WHERE workspaceId = ? AND flowName = ? AND status = 'built'`,
          )
          .get(...sqlParams(workspaceId, flowName)) as { revision?: number | null } | undefined;
        const previous = Number(row?.revision ?? 0);
        if (!Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) {
          throw new Error("Cannot allocate the imported flow build revision.");
        }
        // Revision is target-local authority. A portable source revision is
        // evidence only and must never decide which target build is current.
        build.acceptedRevision = previous + 1;
      }
      upsertRow("flow_builds", build);
    }
    await restoreFlowTriggerStates({
      payload: meta.triggerStates,
      workspaceId,
      flowName,
      flowPath: newFlowPath,
    });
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
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) return false;
    const rawRow = readJsonFromStaging<Record<string, unknown>>(
      ctx.stagingDir,
      `flowProviders/${entity.id}.json`,
    );
    const row: Record<string, unknown> = {
      ...rawRow,
      id: targetId,
      workspaceId: mappedId(ctx, "workspace", rawRow.workspaceId),
    };
    if (!ctx.includeSecrets) {
      const existing = getDb()
        .prepare(`SELECT * FROM flow_providers WHERE id = ?`)
        .get(...sqlParams(targetId)) as Record<string, unknown> | undefined;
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

// ---------------------------------------------------------------------------
// Memory Space applier
// ---------------------------------------------------------------------------

type MemorySystemBundle = {
  slug: string;
  workspaceId: string;
  rootRelativeToWorkspace: string;
  isLegacyEngram: boolean;
  /** Added in V5 so Global-link validation cannot mistake primary Memory for shared Memory. */
  spaceKind?: "agent" | "shared";
  ownerAgentId?: string | null;
  foldBinding?: { existed?: boolean; projectName?: string | null; disconnected?: true };
};

export const memorySystemApplier: EntityApplier = {
  type: "memorySystem",
  exists(id) {
    return getMemorySystem(id) !== null;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (targetId !== entity.id) {
      throw new Error(`renamed memory space restore is not supported: ${entity.id} -> ${targetId}`);
    }
    if (ctx.resolution === "skip" && this.exists(targetId)) return false;
    const segment = flowArchiveSegment(entity.id);
    const bundle = readJsonFromStaging<MemorySystemBundle>(
      ctx.stagingDir,
      `memorySystems/${segment}/metadata.json`,
    );
    if (bundle.slug !== entity.id) throw new Error(`memory space id mismatch: ${entity.id}`);
    const targetWorkspaceId = mappedId(ctx, "workspace", bundle.workspaceId) ?? bundle.workspaceId;
    const workspace = getDb().prepare("SELECT id, localPath FROM workspaces WHERE id = ?")
      .get(...sqlParams(targetWorkspaceId)) as { id: string; localPath: string } | undefined;
    if (!workspace) throw new Error(`memory space target workspace not found: ${targetWorkspaceId}`);
    const targetRoot = assertUnder(workspace.localPath, bundle.rootRelativeToWorkspace);
    if (targetRoot === resolve(workspace.localPath)) {
      throw new Error("memory space root cannot replace the workspace root");
    }
    const stagedFiles = join(ctx.stagingDir, "memorySystems", segment, "files");
    mergeDirWithUndo(ctx, targetRoot, stagedFiles);
    const settings = readSettings(targetRoot);
    if (
      bundle.spaceKind !== undefined &&
      (bundle.spaceKind !== settings.space_kind ||
        (bundle.ownerAgentId ?? null) !== settings.owner_agent_id)
    ) {
      throw new Error(`memory space identity mismatch: ${entity.id}`);
    }
    for (const relPath of ["access.json", "system/access.json"]) {
      const accessPath = assertUnder(targetRoot, relPath);
      if (!existsSync(accessPath)) continue;
      const access = JSON.parse(readFileSync(accessPath, "utf-8")) as Record<string, unknown>;
      if (Array.isArray(access.owners)) {
        access.owners = access.owners.map((id) => mappedId(ctx, "agent", id) ?? id);
      }
      if (access.agents && typeof access.agents === "object" && !Array.isArray(access.agents)) {
        access.agents = Object.fromEntries(Object.entries(access.agents as Record<string, unknown>)
          .map(([id, value]) => [id === "*" ? id : mappedId(ctx, "agent", id) ?? id, value]));
      }
      writeFileSync(accessPath, `${JSON.stringify(access, null, 2)}\n`, "utf-8");
    }
    registerMemorySystem({
      slug: bundle.slug,
      workspace_path: workspace.localPath,
      system_root: targetRoot,
      fold_project: null,
      fold_project_id: null,
      fold_endpoint_url: null,
      fold_token_var: null,
      is_legacy_engram: bundle.isLegacyEngram,
    });
    applySettingsToRow(bundle.slug);
    return true;
  },
};

// ---------------------------------------------------------------------------
// Contact-list applier
// ---------------------------------------------------------------------------

type ContactListBundle = {
  list: Record<string, unknown>;
  contacts: Record<string, unknown>[];
  channels: Record<string, unknown>[];
};

export const contactListApplier: EntityApplier = {
  type: "contactList",
  exists(id) {
    return getContactList(id) !== null;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (targetId !== entity.id) {
      throw new Error(`renamed contact-list restore is not supported: ${entity.id} -> ${targetId}`);
    }
    if (ctx.resolution === "skip" && this.exists(targetId)) return false;
    const bundle = readJsonFromStaging<ContactListBundle>(
      ctx.stagingDir,
      `contactLists/${flowArchiveSegment(entity.id)}/bundle.json`,
    );
    if (String(bundle.list.id ?? "") !== entity.id) {
      throw new Error(`contact list id mismatch: ${entity.id}`);
    }
    const db = getDb();
    const contactIdMap = new Map<string, string>();
    const channelIdMap = new Map<string, string>();
    const targetAccountByChannelId = new Map<string, unknown>();
    for (const contact of bundle.contacts) {
      const sourceId = String(contact.id ?? "");
      const existing = db.prepare("SELECT listId FROM contacts WHERE id = ?")
        .get(...sqlParams(sourceId)) as { listId: string } | undefined;
      contactIdMap.set(sourceId, existing && existing.listId !== targetId ? randomUUID() : sourceId);
    }
    for (const channel of bundle.channels) {
      const sourceId = String(channel.id ?? "");
      const existing = db.prepare("SELECT listId, account FROM contact_channels WHERE id = ?")
        .get(...sqlParams(sourceId)) as { listId: string; account?: unknown } | undefined;
      channelIdMap.set(sourceId, existing && existing.listId !== targetId ? randomUUID() : sourceId);
      if (existing?.listId === targetId) targetAccountByChannelId.set(sourceId, existing.account ?? null);
    }
    db.prepare("DELETE FROM contact_channels WHERE listId = ?").run(...sqlParams(targetId));
    db.prepare("DELETE FROM contacts WHERE listId = ?").run(...sqlParams(targetId));
    upsertRow("contact_lists", { ...bundle.list, id: targetId });
    for (const contact of bundle.contacts) {
      const sourceId = String(contact.id ?? "");
      upsertRow("contacts", {
        ...contact,
        id: contactIdMap.get(sourceId) ?? sourceId,
        listId: targetId,
      });
    }
    for (const channel of bundle.channels) {
      const sourceId = String(channel.id ?? "");
      const sourceContactId = String(channel.contactId ?? "");
      upsertRow("contact_channels", {
        ...channel,
        id: channelIdMap.get(sourceId) ?? sourceId,
        contactId: contactIdMap.get(sourceContactId) ?? sourceContactId,
        listId: targetId,
        account: targetAccountByChannelId.get(sourceId) ?? null,
        notifyVia: null,
      });
    }
    for (const channel of bundle.channels) {
      if (typeof channel.notifyVia === "string" && channel.notifyVia) {
        db.prepare("UPDATE contact_channels SET notifyVia = ? WHERE id = ?")
          .run(...sqlParams(
            channelIdMap.get(channel.notifyVia) ?? channel.notifyVia,
            channelIdMap.get(String(channel.id ?? "")) ?? channel.id,
          ));
      }
    }
    return true;
  },
};

type ScheduledTaskBundle = {
  job: PortableScheduledTask;
  requiresDeliveryReconnect: boolean;
};

export const scheduledTaskApplier: EntityApplier = {
  type: "scheduledTask",
  exists(id) {
    return getScheduledTaskAdapter().getJob(id) !== undefined;
  },
  async apply(entity, ctx) {
    const adapter = getScheduledTaskAdapter();
    const targetId = ctx.targetId ?? entity.id;
    const previous = adapter.getJob(targetId);
    if (ctx.resolution === "skip" && previous) return false;
    const bundle = readJsonFromStaging<ScheduledTaskBundle>(
      ctx.stagingDir,
      `scheduledTasks/${flowArchiveSegment(entity.id)}/task.json`,
    );
    if (bundle.job.id !== entity.id) throw new Error(`scheduled task id mismatch: ${entity.id}`);
    if (ctx.fsUndo) {
      const snapshot = previous ? structuredClone(previous) : null;
      ctx.fsUndo.push(async () => {
        if (snapshot) await adapter.restorePortable(snapshot, { overwrite: true });
        else await adapter.remove(targetId);
      });
    }
    const job = structuredClone(bundle.job);
    job.id = targetId;
    job.agentId = mappedId(ctx, "agent", job.agentId) ?? undefined;
    if (typeof job.sessionTarget === "string" && job.sessionTarget.startsWith("session:")) {
      const sourceSession = job.sessionTarget.slice("session:".length);
      job.sessionTarget = `session:${mappedId(ctx, "chat", sourceSession) ?? sourceSession}`;
    }
    await adapter.restorePortable(job, { overwrite: Boolean(previous) });
    return true;
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const appliers: Record<EntityType, EntityApplier | null> = {
  agent: agentApplier,
  skill: skillApplier, // shared custom skills
  projectSkill: projectSkillApplier,
  systemNote: systemNoteApplier,
  workspace: workspaceApplier,
  job: jobApplier,
  flow: flowApplier,
  flowProvider: flowProviderApplier,
  memorySystem: memorySystemApplier,
  scheduledTask: scheduledTaskApplier,
  contactList: contactListApplier,
  chat: null,
  projects: null,
};

export function getApplier(type: EntityType): EntityApplier {
  const applier = appliers[type];
  if (!applier) {
    throw new Error(`applier for entity type '${type}' is not yet implemented`);
  }
  return applier;
}

export function hasApplier(type: EntityType): boolean {
  return appliers[type] != null;
}
