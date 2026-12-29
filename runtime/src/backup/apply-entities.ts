// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// Jobs, Workspaces and agents: the appliers that write database rows and a
// file tree together.

import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { settleNewAgentRecord } from "../agents/agent-record/settle.js";
import { agentProfilePath, readAgentProfile } from "../agents/agent-registry.js";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { removeWorkspaceBootstrapFile } from "../agents/workspace-bootstrap-file.js";
import { isSamePath, playerOneWorkspaceStatePath } from "../canon/paths.js";
import { agentFilesMode, hasAgentDeletionTombstone, readAgentEntryFile } from "../config/agent-files.js";
import { SKIP_WRITE, mutateConfigFile } from "../config/mutate.js";
import { withoutRetiredAgentEntryKeys } from "../config/retired-memory-search-keys.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../routing/session-key.js";
import { applyAgentCardFromPack } from "./agent-card-pack.js";
import { captureAgentFiles } from "./agent-files-undo.js";
import { agentFolderHere, agentHereCheck, readPlayerOneConfig } from "./agent-here.js";
import {
  ensureEmptyDirWithUndo,
  mappedId,
  mergeDirWithUndo,
  outsideFolders,
  portableWorkspacePath,
  readJsonFromStaging,
  writeFileWithUndo,
} from "./apply-fs.js";
import type { ApplyContext, EntityApplier } from "./apply-types.js";
import { namesInFolder } from "./folder-here.js";
import {
  disableImportedJobForMerge,
  isOutsideArchiveOrigin,
  resolveImportedAutomationOrigin,
} from "./import-origin.js";
import { ownWorkspaceHere } from "./own-workspace.js";
import { isAgentDefinitionFile } from "./pack-entities.js";
import { restoreRedacted } from "./redact.js";
import { heldWorkspacePluginDir, holdWorkspacePlugins } from "./restore-hold.js";
import { assertNoSymlinkBelow, resolveRestoreRoots, resolveUnderRoot } from "./restore-roots.js";
import { quotedRowColumns, tableColumnNames } from "./row-columns.js";

// ---------------------------------------------------------------------------
// Job applier
// ---------------------------------------------------------------------------

export interface JobBundle {
  job: Record<string, unknown>;
  runs: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
  activities: Record<string, unknown>[];
  messages: Record<string, unknown>[];
}

/** Writes an archived row by its fields, each of which must be a column of the table. */
export function upsertRow(table: string, row: Record<string, unknown>, idColumn = "id"): void {
  const db = getDb();
  const keys = Object.keys(row);
  if (keys.length === 0) {
    return;
  }
  const quoted = quotedRowColumns(table, row, tableColumnNames(db, table));
  const placeholders = keys.map(() => "?").join(", ");
  const values = keys.map((k) => row[k]);
  db.prepare(
    `INSERT OR REPLACE INTO ${table} (${quoted.join(", ")})
     VALUES (${placeholders})`,
  ).run(...sqlParams(...values));
  // Reference idColumn so linters/callers know which column identifies the row.
  void idColumn;
}

/**
 * A job's `workspaces` column as the target holds it. Each `WorkspaceRef`
 * object (`orchestration/types.ts`) names its Workspace by the target's id. A
 * local ref's `uri` is a folder on the machine that wrote it, so it takes the
 * target Workspace's own folder, found by the mapped id or else by that
 * folder being a Workspace here; the job-relative `path` stays as it is. A
 * local ref the target has no Workspace for gets the empty `uri`, which means
 * the Project's default Workspace: a restore never points a job at a folder
 * an archive names. Bare ids from before named refs are mapped as
 * ids; a malformed value is kept for the owner's own validation.
 */
export function restoredJobWorkspaces(column: string, ctx: ApplyContext): string {
  let refs: unknown;
  try {
    refs = JSON.parse(column);
  } catch {
    return column;
  }
  if (!Array.isArray(refs)) {
    return column;
  }
  const db = getDb();
  const localPathOf = db.prepare(`SELECT localPath FROM workspaces WHERE id = ?`);
  let registered: Array<{ id: string; localPath: string }> | null = null;
  const workspaceAt = (uri: unknown): { id: string; localPath: string } | undefined => {
    if (typeof uri !== "string" || !uri) {
      return undefined;
    }
    registered ??= db.prepare(`SELECT id, localPath FROM workspaces`).all() as Array<{ id: string; localPath: string }>;
    return registered.find((workspace) => workspace.localPath && isSamePath(workspace.localPath, uri));
  };
  return JSON.stringify(
    (refs as unknown[]).map((ref) => {
      if (typeof ref === "string") {
        return mappedId(ctx, "workspace", ref) ?? ref;
      }
      if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
        return ref;
      }
      const restored = { ...(ref as Record<string, unknown>) };
      const targetId = mappedId(ctx, "workspace", restored.workspaceId);
      if (restored.provider !== "local") {
        if (targetId) {
          restored.workspaceId = targetId;
        }
        return restored;
      }
      const byId = targetId
        ? (localPathOf.get(...sqlParams(targetId)) as { localPath?: unknown } | undefined)
        : undefined;
      const target =
        targetId && typeof byId?.localPath === "string" && byId.localPath
          ? { id: targetId, localPath: byId.localPath }
          : workspaceAt(restored.uri);
      if (target) {
        restored.workspaceId = target.id;
        restored.uri = target.localPath;
      } else {
        delete restored.workspaceId;
        restored.uri = "";
      }
      return restored;
    }),
  );
}

export const jobApplier: EntityApplier = {
  type: "job",
  exists(id) {
    const db = getDb();
    const row = db.prepare(`SELECT id FROM jobs WHERE id = ?`).get(...sqlParams(id)) as { id: string } | undefined;
    return !!row;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) {
      return false;
    }
    const bundle = readJsonFromStaging<JobBundle>(ctx.stagingDir, `jobs/${entity.id}/bundle.json`);
    const db = getDb();
    // No inner transaction: applyImport wraps the whole import in a single
    // SQLite transaction and node:sqlite cannot nest BEGIN — an inner BEGIN
    // would throw "cannot start a transaction within a transaction".
    const existingJob = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(...sqlParams(targetId)) as
      | Record<string, unknown>
      | undefined;
    const clean = (row: Record<string, unknown>, existing: Record<string, unknown> | null) =>
      ctx.includeSecrets ? row : (restoreRedacted(row, existing) as Record<string, unknown>);
    const job = clean({ ...bundle.job }, existingJob ?? null);
    job.id = targetId;
    if (typeof job.workspaces === "string") {
      job.workspaces = restoredJobWorkspaces(job.workspaces, ctx);
    }
    job.createdByAgent = mappedId(ctx, "agent", job.createdByAgent);
    // Owner origin from the approving turn; never widen a recorded outside
    // origin or a legacy `operatorDeviceDenial` (`jobs/store/job-origin.ts`).
    const hasLegacyDenial = typeof job.operatorDeviceDenial === "string" && job.operatorDeviceDenial.trim().length > 0;
    if (hasLegacyDenial) {
      job.origin = isOutsideArchiveOrigin(job.origin) ? job.origin : null;
    } else {
      job.origin = resolveImportedAutomationOrigin(job.origin, ctx.approvingTurn) ?? null;
    }
    // On a merge, active jobs arrive cancelled (and notified) so the
    // orchestrator sweep does not auto-resume them; the operator can resume.
    // Full restore keeps job states as they were.
    if (!ctx.hold) {
      disableImportedJobForMerge(job, new Date().toISOString());
    }
    upsertRow("jobs", job);
    // Clear dependents then reinsert to match the exported state exactly.
    db.prepare(`DELETE FROM runs WHERE jobId = ?`).run(...sqlParams(targetId));
    db.prepare(`DELETE FROM tasks WHERE jobId = ?`).run(...sqlParams(targetId));
    db.prepare(`DELETE FROM activities WHERE jobId = ?`).run(...sqlParams(targetId));
    db.prepare(`DELETE FROM messages WHERE jobId = ?`).run(...sqlParams(targetId));
    for (const source of bundle.runs) {
      upsertRow("runs", { ...clean(source, null), jobId: targetId });
    }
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

/**
 * A workspace's Fold project belongs to the instance that made it, so an
 * import writes the binding this instance's row already has, or none: a new
 * workspace is indexed here when it is attached here. A full restore keeps the
 * archive's until its restart, where the reconcile reads which workspaces were
 * indexed, forgets the ids and attaches each again (`restore-reconcile.ts`).
 */
function keepTargetFoldBinding(
  ctx: ApplyContext,
  row: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
): void {
  if (ctx.hold) {
    return;
  }
  row.foldProjectId = existing?.foldProjectId ?? null;
  row.foldSubdir = existing?.foldSubdir ?? null;
}

/**
 * The real folder behind a planned one, which can be a link (a mounted volume).
 * A merge renames the folder aside, and renaming a link would leave the real
 * folder as it was. What is stored keeps the path as it is written.
 */
function folderBehindLinks(ctx: ApplyContext, folder: string): string {
  return ctx.folder ? resolvePathViaExistingAncestorSync(folder) : folder;
}

/**
 * Read-only check for whether a workspace's `.1p/workspace-state.json` records
 * completed first-run setup (`setupCompletedAt`, or legacy
 * `onboardingCompletedAt`). Never writes or follows symlinks; fails closed.
 */
function workspaceStateMarksSetupComplete(workspaceDir: string): boolean {
  const statePath = playerOneWorkspaceStatePath(workspaceDir);
  try {
    assertNoSymlinkBelow(workspaceDir, statePath);
    if (!lstatSync(statePath).isFile()) {
      return false;
    }
    const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as {
      setupCompletedAt?: unknown;
      onboardingCompletedAt?: unknown;
    };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const completedAt =
      typeof parsed.setupCompletedAt === "string"
        ? parsed.setupCompletedAt
        : typeof parsed.onboardingCompletedAt === "string"
          ? parsed.onboardingCompletedAt
          : "";
    return completedAt.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * On a full restore, a fresh target's `main` folder starts with a seeded
 * `BOOTSTRAP.md`. `mergeDirWithUndo` keeps target files the archive does not
 * contain, so `BOOTSTRAP.md` survives unless removed explicitly. Remove it
 * through the same helper `onboarding_complete` uses, only when the restored
 * state marks setup complete, and record its undo step on `ctx.fsUndo`.
 */
async function removeMainBootstrapIfRestoredSetupComplete(
  ctx: ApplyContext,
  workspaceDir: string,
  stagedFilesDir: string,
): Promise<void> {
  if (!ctx.hold) {
    return;
  }
  if (!workspaceStateMarksSetupComplete(stagedFilesDir) || !workspaceStateMarksSetupComplete(workspaceDir)) {
    return;
  }
  const removed = await removeWorkspaceBootstrapFile(workspaceDir);
  if (removed.undo) {
    ctx.fsUndo?.push(removed.undo);
  }
}

export const workspaceApplier: EntityApplier = {
  type: "workspace",
  exists(id) {
    const db = getDb();
    const row = db.prepare(`SELECT id FROM workspaces WHERE id = ?`).get(...sqlParams(id)) as
      | { id: string }
      | undefined;
    return !!row;
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    if (ctx.resolution === "skip" && this.exists(targetId)) {
      return false;
    }
    const incoming = readJsonFromStaging<Record<string, unknown>>(
      ctx.stagingDir,
      `workspaces/${entity.id}/metadata.json`,
    );
    const db = getDb();
    const existing = db.prepare(`SELECT * FROM workspaces WHERE id = ?`).get(...sqlParams(targetId)) as
      | Record<string, unknown>
      | undefined;
    const incomingAgentId = mappedId(ctx, "agent", incoming.agentId);
    if (existing?.agentId === ENGRAM_AGENT_ID || incomingAgentId === ENGRAM_AGENT_ID) {
      throw new Error("protected_system_agent: backup restore cannot overwrite Engram's agent workspace");
    }
    const meta = ctx.includeSecrets
      ? incoming
      : (restoreRedacted(incoming, existing ?? null) as Record<string, unknown>);
    meta.id = targetId;
    // A Workspace that is here keeps its owner: given to an agent that has one,
    // it would take that one's place at the next start (`ensureAgentWorkspaces`).
    if (existing || ctx.ownerless) {
      meta.agentId = existing?.agentId ?? null;
      meta.kind = existing?.kind ?? "workspace";
    } else {
      meta.agentId = incomingAgentId;
    }
    meta.localPath =
      typeof existing?.localPath === "string" && existing.localPath
        ? existing.localPath
        : (ctx.folder ?? portableWorkspacePath(meta, targetId));
    meta.isDefault = existing?.isDefault ?? 0;
    keepTargetFoldBinding(ctx, meta, existing);
    upsertRow("workspaces", meta);

    // Restore file tree if it was included in the export.
    const filesDir = join(ctx.stagingDir, "workspaces", entity.id, "files");
    const localPath = ctx.folder ?? (meta.localPath as string | undefined);
    if (localPath && existsSync(filesDir)) {
      if (ctx.hold) {
        // A full restore: the Workspace's own plugins run code at boot, so
        // they wait for Go live like installed ones (restore-hold.ts).
        holdRestoredWorkspacePlugins(ctx, targetId, filesDir);
      }
      const agentStays = (ctx.agentsStay?.length ?? 0) > 0;
      const outside = outsideFolders([...(ctx.leaves ?? []), ...(agentStays ? ["skills"] : [])]);
      const takesFile = (relPath: string) =>
        !(agentStays && isAgentDefinitionFile(relPath)) && (outside?.(relPath) ?? true);
      const targetDir = folderBehindLinks(ctx, localPath);
      mergeDirWithUndo(ctx, targetDir, filesDir, takesFile);
      if (meta.agentId === DEFAULT_AGENT_ID && !agentStays && !ctx.ownerless) {
        await removeMainBootstrapIfRestoredSetupComplete(ctx, targetDir, filesDir);
      }
    } else if (localPath) {
      ensureEmptyDirWithUndo(ctx, localPath);
    }
    return true;
  },
};

/** Keeps a restored Workspace's own plugins aside until Go live, and undoes that with the rest of a failed apply. */
function holdRestoredWorkspacePlugins(ctx: ApplyContext, workspaceId: string, filesDir: string): void {
  if (!ctx.importId || !ctx.hold) {
    throw new Error("a full restore's Workspace needs its import to keep its plugins aside");
  }
  const { home } = resolveRestoreRoots();
  const importId = ctx.importId;
  const heldDir = resolveUnderRoot(home, heldWorkspacePluginDir(importId, workspaceId));
  ctx.fsUndo?.push(() => {
    rmSync(heldDir, { recursive: true, force: true });
  });
  ctx.hold.addAll(holdWorkspacePlugins({ importId, workspaceId, filesDir, home }));
}

// ---------------------------------------------------------------------------
// Agent applier
// ---------------------------------------------------------------------------

export interface PlayerOneAgentEntry {
  id: string;
  [k: string]: unknown;
}

export function findAgentIndex(
  config: Record<string, unknown>,
  id: string,
): { list: PlayerOneAgentEntry[]; index: number } {
  const agents = (config.agents as Record<string, unknown> | undefined) ?? {};
  const list = (agents.list as PlayerOneAgentEntry[] | undefined) ?? [];
  const index = Array.isArray(list) ? list.findIndex((a) => a.id === id) : -1;
  return { list: Array.isArray(list) ? list : [], index };
}

type WorkspaceRowHere = Record<string, unknown> & { agentId: string | null; localPath: string };

function workspaceRowHere(id: string): WorkspaceRowHere | undefined {
  return getDb()
    .prepare("SELECT * FROM workspaces WHERE id = ?")
    .get(...sqlParams(id)) as WorkspaceRowHere | undefined;
}

/**
 * The Workspace row an agent's pack is written to. An agent that is here has
 * its own, and a second one would take its place at the next start. Otherwise
 * it is where the plan put the backup's Workspace.
 */
function agentWorkspaceTarget(ctx: ApplyContext, sourceId: string, agentId: string, isHere: boolean): string {
  if (ctx.unplanned || !ctx.entityIdMap) {
    // The oldest format has no plan: its Workspace item follows under this same id.
    return sourceId;
  }
  const own = ownWorkspaceHere(agentId);
  if (isHere && own) {
    return own;
  }
  return ctx.entityIdMap[`workspace:${sourceId}`] ?? (workspaceRowHere(sourceId) ? sourceId : (own ?? sourceId));
}

/**
 * Whether the pack writes the row: never one the import keeps, nor one that is
 * not the agent's, nor one for a Workspace that comes in without the agent.
 */
function packWritesRow(ctx: ApplyContext, id: string, agentId: string, isHere: boolean): boolean {
  const row = workspaceRowHere(id);
  if (!row) {
    return !ctx.workspaceFiles;
  }
  // With a plan, a Workspace nobody owns is not made the agent's by the way.
  return !ctx.workspaceFiles && (row.agentId === agentId || (!row.agentId && !isHere && !ctx.folder));
}

/** What an agent's pack writes into its folder and into its skills folder, by the plan's rule; undefined takes everything. */
function packedFilesTaken(
  rule: ApplyContext["workspaceFiles"],
  folder: string,
): { files?: (relPath: string) => boolean; skills?: (relPath: string) => boolean } {
  if (!rule) {
    return {};
  }
  if (rule === "definition") {
    return { files: isAgentDefinitionFile };
  }
  const skillsHere = new Set(namesInFolder(join(folder, "skills")) ?? []);
  return {
    files: (relPath) => isAgentDefinitionFile(relPath) && !existsSync(join(folder, relPath)),
    skills: (relPath) => !skillsHere.has(relPath.split("/")[0]),
  };
}

export const agentApplier: EntityApplier = {
  type: "agent",
  exists(id) {
    try {
      const config = readPlayerOneConfig();
      const { index } = findAgentIndex(config, id);
      return index >= 0;
    } catch {
      return false;
    }
  },
  async apply(entity, ctx) {
    const targetId = ctx.targetId ?? entity.id;
    // An id only in canonical form (lowercase, no stray characters): the card
    // writers normalise ids, so `Engram` would otherwise pass the guard below
    // and land on Engram's card (review, 2026-10-27).
    if (targetId !== normalizeAgentId(targetId)) {
      throw new Error(`invalid_agent_id: '${targetId}' is not an agent id this instance writes`);
    }
    if (targetId === ENGRAM_AGENT_ID) {
      throw new Error("protected_system_agent: backup restore cannot overwrite Engram");
    }
    if (ctx.resolution === "skip" && this.exists(targetId)) {
      return false;
    }

    // An archive an older build wrote may carry memory search's retired key
    // settings, which the strict schema now refuses: they are dropped, not applied.
    const rawIncoming = withoutRetiredAgentEntryKeys(
      readJsonFromStaging<PlayerOneAgentEntry>(ctx.stagingDir, `agents/${entity.id}/config.json`),
    );
    const wsRowPath = join(ctx.stagingDir, "agents", entity.id, "workspace-row.json");
    const rawWsRow = existsSync(wsRowPath)
      ? (JSON.parse(readFileSync(wsRowPath, "utf-8")) as Record<string, unknown>)
      : null;
    const sourceWorkspaceId = typeof rawWsRow?.id === "string" ? rawWsRow.id : null;
    // In a merge, an agent the roster does not hold can still be here: damaged,
    // or main while none is registered. It is replaced, never registered as new.
    const isHere = ctx.folder ? ctx.agentHere === true : !ctx.hold && agentHereCheck()(targetId);
    const targetWorkspaceId = sourceWorkspaceId ? agentWorkspaceTarget(ctx, sourceWorkspaceId, targetId, isHere) : null;
    const existingTargetWorkspace = targetWorkspaceId ? workspaceRowHere(targetWorkspaceId) : undefined;
    const putBackAgentFiles = isHere ? captureAgentFiles(targetId) : null;
    const portableAgentWorkspace =
      rawWsRow && targetWorkspaceId
        ? portableWorkspacePath(rawWsRow, targetWorkspaceId)
        : portableWorkspacePath({ slug: targetId, name: entity.name }, targetId);

    // 1. Upsert 1p.json entry -- under the shared config lock with a
    //    fresh in-lock read and a runtime snapshot refresh (#139). The raw
    //    write this replaces was invisible to the running runtime, whose next
    //    own write mirror-upserted its STALE agents list back over the freshly
    //    restored agent (restore silently reverted until restart).
    let incoming: PlayerOneAgentEntry = { ...rawIncoming, id: targetId };
    let previousEntry: PlayerOneAgentEntry | null = null;
    let appliedEntry: PlayerOneAgentEntry | null = null;
    // The target id, when this apply registers it rather than replacing it.
    const newlyRegistered: string[] = [];
    const registerConfigUndo = () => {
      if (!ctx.fsUndo || !appliedEntry) {
        return;
      }
      const expectedApplied = structuredClone(appliedEntry);
      const restorePrevious = previousEntry ? structuredClone(previousEntry) : null;
      ctx.fsUndo.push(async () => {
        try {
          await mutateConfigFile(
            (fresh) => {
              if (!fresh.agents) {
                fresh.agents = {};
              }
              const agents = fresh.agents as Record<string, unknown>;
              if (!Array.isArray(agents.list)) {
                agents.list = [];
              }
              const list = agents.list as PlayerOneAgentEntry[];
              const currentIdx = list.findIndex((agent) => agent.id === targetId);
              const current = currentIdx >= 0 ? list[currentIdx] : null;
              if (!isDeepStrictEqual(current, expectedApplied)) {
                throw new Error(`agent '${targetId}' changed after backup apply; refusing to overwrite newer state`);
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
          if (error?.persisted !== true) {
            throw error;
          }
        }
        if (!restorePrevious) {
          putBackAgentFiles?.();
        }
      });
    };

    let configWriteOutcome: true | typeof SKIP_WRITE = SKIP_WRITE;
    try {
      configWriteOutcome = await mutateConfigFile(
        (fresh) => {
          if (!fresh.agents) {
            fresh.agents = {};
          }
          const agents = fresh.agents as Record<string, unknown>;
          if (!Array.isArray(agents.list)) {
            agents.list = [];
          }
          const list = agents.list as PlayerOneAgentEntry[];
          const existingIdx = list.findIndex((agent) => agent.id === targetId);
          previousEntry = existingIdx >= 0 ? structuredClone(list[existingIdx]) : null;
          appliedEntry = null;

          // When the export carried no secrets, restore redacted fields from the
          // live entry (or drop them) so we never overwrite a live credential with
          // the sentinel and never persist the literal sentinel.
          incoming = ctx.includeSecrets
            ? { ...rawIncoming, id: targetId }
            : (restoreRedacted(
                { ...rawIncoming, id: targetId },
                existingIdx >= 0 ? list[existingIdx] : null,
              ) as PlayerOneAgentEntry);
          const liveWorkspace =
            existingIdx >= 0 && typeof list[existingIdx]?.workspace === "string" ? list[existingIdx].workspace : null;
          incoming.workspace =
            ctx.folder ??
            (existingIdx >= 0 || isHere
              ? agentFolderHere(fresh, targetId, liveWorkspace)
              : (existingTargetWorkspace?.localPath ?? portableAgentWorkspace));

          newlyRegistered.length = 0;
          if (
            existingIdx >= 0 &&
            isDeepStrictEqual(list[existingIdx], incoming) &&
            agentFilesMode() === "only" &&
            !hasAgentDeletionTombstone(targetId) &&
            isDeepStrictEqual(readAgentEntryFile(targetId), incoming)
          ) {
            // Files-only mode: the live roster and a sound, un-tombstoned
            // agent.json already hold this exact entry. Skip the no-op write
            // (whose empty merge patch against a stripped 1p.json drops
            // agents.list and trips agentFileReviveIds) and its undo.
            return SKIP_WRITE;
          }

          appliedEntry = structuredClone(incoming);
          if (existingIdx >= 0) {
            list[existingIdx] = incoming;
          } else {
            list.push(incoming);
            if (!isHere) {
              newlyRegistered.push(targetId);
            }
          }
          return true;
        },
        { label: "backup-agent-apply", agentFileReviveIds: [targetId] },
      );
    } catch (error: any) {
      if (error?.persisted === true) {
        registerConfigUndo();
      }
      throw error;
    }
    if (configWriteOutcome !== SKIP_WRITE) {
      registerConfigUndo();
    }
    // 2. The workspace folder. The archive holds the agent's definition and,
    //    when they were ticked, its working files (the skills/ subdir was
    //    excluded on pack and is restored separately below). An older archive
    //    that carried neither still gets its folder, empty: the entry must
    //    never name a folder that is not there.
    const workspaceSrc = join(ctx.stagingDir, "agents", entity.id, "workspace");
    const workspacePath = incoming.workspace as string | undefined;
    const taken = workspacePath ? packedFilesTaken(ctx.workspaceFiles, workspacePath) : {};
    const outside = outsideFolders(ctx.leaves);
    const takesFile = (relPath: string) => (taken.files?.(relPath) ?? true) && (outside?.(relPath) ?? true);
    const takesSkill = (relPath: string) =>
      (taken.skills?.(relPath) ?? true) && (outside?.(`skills/${relPath}`) ?? true);
    if (workspacePath) {
      if (existsSync(workspaceSrc)) {
        const targetDir = folderBehindLinks(ctx, workspacePath);
        mergeDirWithUndo(ctx, targetDir, workspaceSrc, taken.files || outside ? takesFile : undefined);
        if (targetId === DEFAULT_AGENT_ID) {
          await removeMainBootstrapIfRestoredSetupComplete(ctx, targetDir, workspaceSrc);
        }
      } else {
        ensureEmptyDirWithUndo(ctx, workspacePath);
      }
    }

    // 2b. Restore per-agent skills into <workspace>/skills/.
    const skillsSrc = join(ctx.stagingDir, "agents", entity.id, "skills");
    if (workspacePath && existsSync(skillsSrc)) {
      mergeDirWithUndo(ctx, join(folderBehindLinks(ctx, workspacePath), "skills"), skillsSrc, takesSkill);
    }

    // 2c. The capability profile, beside the registration under this
    //     instance's own agents dir, naming the agent by its target id.
    const profileSrc = join(ctx.stagingDir, "agents", entity.id, "profile.json");
    if (existsSync(profileSrc)) {
      const rawProfile = JSON.parse(readFileSync(profileSrc, "utf-8")) as Record<string, unknown>;
      const profile = (
        ctx.includeSecrets ? rawProfile : restoreRedacted(rawProfile, readAgentProfile(targetId))
      ) as Record<string, unknown>;
      profile.agentId = targetId;
      writeFileWithUndo(ctx, agentProfilePath(targetId), `${JSON.stringify(profile, null, 2)}\n`);
    }

    // 2d. The contact card: the agent's name, emoji and picture, through the
    //     card's own writers (agent-card-pack.ts).
    // The registration as written (redacted values restored from the live
    // one), so a pack cannot hide an imported agent's runtime behind a
    // redaction marker and have its picture filed as the operator's (review,
    // 2026-10-27).
    await applyAgentCardFromPack(ctx, { sourceId: entity.id, targetId, registration: incoming });

    // 3. Upsert workspaces table row.
    if (rawWsRow && targetWorkspaceId && packWritesRow(ctx, targetWorkspaceId, targetId, isHere)) {
      const db = getDb();
      const existingWs = db.prepare(`SELECT * FROM workspaces WHERE id = ?`).get(...sqlParams(targetWorkspaceId)) as
        | Record<string, unknown>
        | undefined;
      const wsRow = ctx.includeSecrets
        ? rawWsRow
        : (restoreRedacted(rawWsRow, existingWs ?? null) as Record<string, unknown>);
      wsRow.id = targetWorkspaceId;
      wsRow.agentId = mappedId(ctx, "agent", wsRow.agentId);
      // A Workspace that is here stays in its folder, also when the agent was
      // moved since: what it holds, such as its flows, is found by this path.
      wsRow.localPath = (ctx.folder && existingWs?.localPath) || incoming.workspace;
      wsRow.isDefault = existingWs?.isDefault ?? 0;
      keepTargetFoldBinding(ctx, wsRow, existingWs);
      upsertRow("workspaces", wsRow);
    }

    // 4. An agent this apply registered, where none of its id was, is settled
    //    as any newly registered agent is (agents/agent-record/settle.ts): a
    //    pack carries no profile row and no tool override, and what an earlier
    //    agent of the id left was that agent's. Last, so its worker kind is
    //    read from the card just restored and the prompt-config.json checked
    //    is the archive's. A full restore's own rows and plugin state arrive
    //    afterwards, with the instance part. The contact card is the one step
    //    2d wrote, so it stays; a card an earlier agent of the id left was
    //    renamed there, and keeps its emoji and picture when the archive
    //    carries none.
    for (const agentId of newlyRegistered) {
      await settleNewAgentRecord(agentId, { contactCardWrittenAtCreation: true });
    }

    return true;
  },
};
