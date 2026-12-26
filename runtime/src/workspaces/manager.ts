import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as nodePath from "path";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { isSamePath, relativeWithin } from "../canon/paths.js";
import {
  emitWorkspaceDeleted,
  emitWorkspaceFilesUpdated,
  emitWorkspaceUpdated,
} from "../infra/domain-events/publishers.js";
import type { WorkspaceFoldProjectRemoval } from "../knowledge/fold-manager.js";
import { listMemorySystems, type MemorySystemRow } from "../knowledge/memory-systems.js";
import { SyncDirection, SyncOperationStatus, Workspace, WorkspaceMountPoint } from "../orchestration/types.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { ensureProjectEntityLinked } from "../projects/entity-links.js";
import { deleteLinksForEntity, listProjects, resolveProjectIdByIdOrName } from "../projects/store.js";
import { resolveWorkspaceBase } from "./files.js";
import { removeWorkspaceFoldProject, removeWorkspaceFoldProjectInTime } from "./fold-project-removal.js";
import {
  assessMountMirror,
  assessWorkspaceMountCapacity,
  classifySyncError,
  cleanMountPath,
  describeMountConflict,
  findMountOverlaps,
  isScheduledSyncCircuitOpen,
  shouldSkipScheduledSync,
  syncErrorNeedsResync,
  type MountPathInfo,
  type WorkspaceMountCapacityDecision,
} from "./mounts.js";
import { rcloneMemoryWait } from "./rclone-child.js";
import { forgetSyncStateForMount, forgetSyncStateForWorkspace } from "./sync-baselines.js";
import { enqueueSync } from "./sync-queue.js";
import {
  clearMountListingMark,
  isRcloneMemoryWaitError,
  pollOperationToCompletion,
  removeRcloneWorkdirFile,
  workspaceMountHasSuccessfulSync,
  workspaceRemoteGetForProject,
  workspaceRemoteMkdir,
  workspaceRemoteSize,
  workspaceSyncMount,
} from "./sync.js";

function assertMutableWorkspace(row: Record<string, unknown>): void {
  if (row.agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent: Engram's agent workspace is fixed");
  }
}

function toIsoNow(): string {
  return new Date().toISOString();
}

function toSlug(name: string): string {
  return (
    name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "workspace"
  );
}

function normaliseLocalPath(localPath: string): string {
  return nodePath.resolve(localPath).replace(/[\\/]+$/, "");
}

/**
 * Do two `workspaces.localPath` values name the same directory?
 *
 * Through the canon API, because one side is routinely a PERSISTED row and the
 * other a freshly DERIVED path, and the two can reach the same directory by
 * different routes (a symlink) -- compared raw, the lookup missed and the
 * caller minted a SECOND row for a workspace that already had one.
 */
function sameLocalPath(left: string, right: string): boolean {
  return isSamePath(left, right);
}

function rowToWorkspace(row: Record<string, unknown>): Workspace {
  return {
    id: row.id as string,
    slug: (row.slug as string) || "",
    name: row.name as string,
    description: (row.description as string) || undefined,
    localPath: (row.localPath as string) || "",
    isDefault: Boolean(row.isDefault),
    isManual: Boolean(row.isManual),
    agentId: (row.agentId as string) || undefined,
    kind: ((row.kind as string) || "workspace") as Workspace["kind"],
    foldProjectId: (row.foldProjectId as string) || undefined,
    foldSubdir: (row.foldSubdir as string) || undefined,
    isPinned: Boolean(row.isPinned),
    lastUsedAt: (row.lastUsedAt as string) || undefined,
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
  };
}

function rowToMountPoint(row: Record<string, unknown>): WorkspaceMountPoint {
  return {
    id: row.id as string,
    workspaceId: row.workspaceId as string,
    remoteId: row.remoteId as string,
    remotePath: row.remotePath as string,
    localSubPath: (row.localSubPath as string) || "",
    direction: (row.direction as SyncDirection) || "bisync",
    label: (row.label as string) || undefined,
    createdAt: row.createdAt as string,
    listing: (row.listing as string) || undefined,
  };
}

// ---------------------------------------------------------------------------
// Default workspace bootstrap
// ---------------------------------------------------------------------------

/**
 * Ensure the default workspace exists. Creates it if absent.
 * Called at plugin startup and before any job creation that needs a default.
 */
export async function ensureDefaultWorkspace(): Promise<Workspace> {
  const db = getDb();
  const existing = db.prepare("SELECT * FROM workspaces WHERE isDefault = 1").get() as
    | Record<string, unknown>
    | undefined;
  if (existing) {
    const workspace = rowToWorkspace(existing);
    ensureProjectEntityLinked("workspace", workspace.id);
    return workspace;
  }

  const base = resolveWorkspaceBase();
  const slug = "default";
  const localPath = nodePath.join(base, slug);
  await fs.mkdir(nodePath.join(localPath, "jobs"), { recursive: true });

  const id = randomUUID();
  const now = toIsoNow();
  db.prepare(
    `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, isPinned, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 1, 0, 1, ?, ?)`,
  ).run(id, slug, "Default", "Default workspace for all jobs", localPath, now, now);
  ensureProjectEntityLinked("workspace", id);

  return {
    id,
    slug,
    name: "Default",
    description: "Default workspace for all jobs",
    localPath,
    isDefault: true,
    isManual: false,
    isPinned: true,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Ensure the shared "Memory systems" workspace exists and is pinned. New
 * operator-created memory systems live under its `memories/`, instead of being
 * scattered under whichever agent happened to create them. Pinned so it can't
 * be deleted out from under the systems it holds. Idempotent.
 */
export async function ensureMemorySystemsWorkspace(): Promise<Workspace> {
  const base = resolveWorkspaceBase();
  const localPath = nodePath.join(base, "memory-systems");
  await fs.mkdir(nodePath.join(localPath, "memories"), { recursive: true });
  const ws = await ensureNamedWorkspaceForLocalPath({
    localPath,
    name: "Memory systems",
    description: "Shared home for memory systems",
    isManual: true,
    projectLinkMode: "owner-managed",
  });
  return ws.isPinned ? ws : workspaceSetPinned(ws.id, true);
}

// ---------------------------------------------------------------------------
// Agent workspace registration
// ---------------------------------------------------------------------------

/**
 * Register agent workspaces as named workspaces in the DB.
 * Called at plugin startup after ensureCoreAgents().
 *
 * Each agent gets one named workspace:
 *   - kind="agent"  → the agent's working directory (workspace)
 *
 * Idempotent: skips entries that already exist for the given agentId + kind.
 */
export async function ensureAgentWorkspaces(
  agents: Array<{ id: string; name: string; workspace: string; agentDir?: string }>,
): Promise<{ registered: number; skipped: number; cleanedUp: number }> {
  const db = getDb();
  let registered = 0;
  let skipped = 0;
  let cleanedUp = 0;

  for (const agent of agents) {
    // --- Dedup pass first ------------------------------------------------
    // The plugin's register function can fire multiple times concurrently
    // at runtime startup, so several parallel invocations of this function
    // may race past the "does the row exist" check and each create a fresh
    // workspace row for the same agent. Collapse any duplicates upfront so
    // we always converge on one canonical row per agent, ordered by createdAt.
    const dupes = db
      .prepare("SELECT id FROM workspaces WHERE agentId = ? AND kind = 'agent' ORDER BY createdAt ASC")
      .all(agent.id) as Array<{ id: string }>;
    if (dupes.length > 1) {
      const keeper = dupes[0];
      const rest = dupes.slice(1).map((r) => r.id);
      const placeholders = rest.map(() => "?").join(",");
      for (const id of rest) {
        deleteLinksForEntity("workspace", id);
      }
      db.prepare(`DELETE FROM workspaces WHERE id IN (${placeholders})`).run(...rest);
      cleanedUp += rest.length;
      skipped++;
      deleteLinksForEntity("workspace", keeper.id);
      // Keeper already stamped with agentId + kind='agent'; nothing else to do.
      continue;
    }

    // --- Agent working directory (kind = "agent") ---
    const existingAgent = dupes[0];

    if (existingAgent) {
      deleteLinksForEntity("workspace", existingAgent.id);
      skipped++;
    } else {
      // Check for a legacy row (agentId set but kind still "workspace") and upgrade it
      const legacy = db.prepare("SELECT id FROM workspaces WHERE agentId = ? AND kind = 'workspace'").get(agent.id) as
        | { id: string }
        | undefined;

      if (legacy) {
        const now = toIsoNow();
        db.prepare("UPDATE workspaces SET kind = 'agent', updatedAt = ? WHERE id = ?").run(now, legacy.id);
        deleteLinksForEntity("workspace", legacy.id);
        registered++;
      } else {
        const ws = await ensureNamedWorkspaceForLocalPath({
          localPath: agent.workspace,
          name: agent.name,
          description: `Workspace for the ${agent.name} agent`,
          agentId: agent.id,
          projectLinkMode: "owner-managed",
        });
        // Don't stamp the default workspace with an agentId -- it would
        // override its protectedPaths (should be ["jobs"], not agent files).
        if (ws.isDefault) {
          skipped++;
        } else {
          // Between `ensureNamedWorkspaceForLocalPath` returning and this
          // stamping UPDATE, a concurrent caller may have already created
          // + stamped a row for the same agent. Re-check before stamping;
          // if someone else beat us to it, drop the row we just created so
          // we don't leave an orphan row with the same localPath but no
          // agentId mapping.
          const winnerNow = db
            .prepare("SELECT id FROM workspaces WHERE agentId = ? AND kind = 'agent'")
            .get(agent.id) as { id: string } | undefined;
          if (winnerNow && winnerNow.id !== ws.id) {
            deleteLinksForEntity("workspace", ws.id);
            db.prepare("DELETE FROM workspaces WHERE id = ?").run(ws.id);
            cleanedUp++;
            skipped++;
          } else {
            const now = toIsoNow();
            db.prepare("UPDATE workspaces SET agentId = ?, kind = 'agent', updatedAt = ? WHERE id = ?").run(
              agent.id,
              now,
              ws.id,
            );
            registered++;
          }
        }
      }
    }
  }

  return { registered, skipped, cleanedUp };
}

/**
 * Take a deleted agent's workspace rows out of the catalogue: the inverse of
 * `ensureAgentWorkspaces`.
 *
 * `agents.delete` pruned the agent and left its `kind='agent'` row for good,
 * whether or not it trashed the files, and nothing at boot removes a row whose
 * agent is gone (`ensureAgentWorkspaces` only adds and dedups). An agent
 * re-created under the same id with a different workspace then found the OLD
 * row and kept it, so `getAgentWorkspaceIdSync` and the path lookup answered
 * the old directory. The files are the caller's decision; the row names an
 * agent that no longer exists, so it goes either way.
 *
 * Each row goes the way `workspaceDelete` takes one: its Fold project removed
 * (in the background, a failure logged), its mount points, sync state and
 * project links with it, and the deletion published.
 * A project's default workspace is not protected here: the
 * agent is gone either way. The one removal for both deletes, `agents.delete`
 * and the forge's teardown (`agents/registry/delete.ts`, step 6). Answers the
 * ids removed.
 */
export function forgetAgentWorkspaces(agentId: string): string[] {
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error("protected_system_agent: Engram's agent workspace is fixed");
  }
  const db = getDb();
  const rows = db
    .prepare("SELECT id, foldProjectId, foldSubdir, localPath FROM workspaces WHERE agentId = ?")
    .all(agentId) as Array<{
    id: string;
    foldProjectId: string | null;
    foldSubdir: string | null;
    localPath: string;
  }>;
  for (const row of rows) {
    db.prepare("DELETE FROM workspace_mount_points WHERE workspaceId = ?").run(row.id);
    forgetSyncStateForWorkspace(row.id);
    db.prepare("DELETE FROM workspaces WHERE id = ?").run(row.id);
    deleteLinksForEntity("workspace", row.id);
    emitWorkspaceDeleted(row.id);
    if (row.foldProjectId) {
      void removeWorkspaceFoldProject({
        workspaceId: row.id,
        foldProjectId: row.foldProjectId,
        localPath: row.localPath,
        foldSubdir: row.foldSubdir,
      });
    }
  }
  return rows.map((row) => row.id);
}

// ---------------------------------------------------------------------------
// Auto-pin: ensure the default workspace and a specific agent workspace are pinned
// ---------------------------------------------------------------------------

/**
 * Idempotent: pin the main (default) agent's workspace if it isn't already.
 * Also ensures the default workspace is pinned (covers existing DBs that
 * were created before the isPinned column existed).
 */
export async function workspaceAutoPinMain(mainAgentId: string): Promise<void> {
  const db = getDb();
  // Pin the default workspace (covers pre-existing rows)
  db.prepare("UPDATE workspaces SET isPinned = 1 WHERE isDefault = 1 AND isPinned = 0").run();
  // Pin the main agent's workspace
  db.prepare("UPDATE workspaces SET isPinned = 1 WHERE agentId = ? AND kind = 'agent' AND isPinned = 0").run(
    mainAgentId,
  );
}

// ---------------------------------------------------------------------------
// Workspace CRUD
// ---------------------------------------------------------------------------

/** How many numbered folders a new workspace tries before giving up. */
const MAX_FRESH_FOLDER_ATTEMPTS = 1_000;

/**
 * A folder of its own for a new workspace: `<base>/<slug>`, or the first of
 * `<slug>-2`, `<slug>-3`, ... that nothing holds.
 *
 * Deleting a workspace keeps its files (`workspace_delete` says so, and the
 * project setup rollback relies on it), so the folder a deleted workspace used
 * stays on disk. A new workspace with the same name used to take
 * `<base>/<slug>` with `mkdir -p` and silently start out holding the old
 * workspace's files (v0.3.280 shakedown); two live workspaces with one name
 * shared one folder the same way, and so did a workspace named "Default" with
 * the default workspace. A folder that exists on disk, or that a registered
 * workspace names, is never taken. The `mkdir` is not recursive, so of two
 * creates racing for one name only one wins each folder.
 */
async function claimFreshWorkspaceFolder(base: string, slug: string): Promise<{ localPath: string; slug: string }> {
  await fs.mkdir(base, { recursive: true });
  const db = getDb();
  for (let attempt = 1; attempt <= MAX_FRESH_FOLDER_ATTEMPTS; attempt++) {
    const candidateSlug = attempt === 1 ? slug : `${slug}-${attempt}`;
    const candidate = nodePath.join(base, candidateSlug);
    if (db.prepare("SELECT 1 FROM workspaces WHERE localPath = ? LIMIT 1").get(candidate)) {
      continue;
    }
    try {
      await fs.mkdir(candidate);
      return { localPath: candidate, slug: candidateSlug };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`workspace_folder_unavailable: no free folder for "${slug}" under ${base}`);
}

export async function workspaceCreate(params: {
  name: string;
  description?: string;
  isDefault?: boolean;
  isManual?: boolean;
  localPath?: string;
  projectIds?: string[];
  /** Internal owner registration. Owner-managed Workspaces never get their own Project edge. */
  agentId?: string;
  projectLinkMode?: "standalone" | "owner-managed";
}): Promise<Workspace> {
  const name = params.name.trim();
  if (!name) {
    throw new Error("workspace_name_required");
  }
  const projectIds = params.projectIds?.map((projectId) => resolveProjectIdByIdOrName(projectId));

  const db = getDb();
  // An explicit path is a folder the caller chose to register, existing files
  // and all (`ensureNamedWorkspaceForLocalPath`). Without one, the workspace is
  // new and gets a folder nothing else holds.
  const { localPath, slug } = params.localPath?.trim()
    ? { localPath: nodePath.resolve(params.localPath), slug: toSlug(name) }
    : await claimFreshWorkspaceFolder(resolveWorkspaceBase(), toSlug(name));

  // Create the workspace root directory
  await fs.mkdir(localPath, { recursive: true });

  const id = randomUUID();
  const now = toIsoNow();
  const isDefault = params.isDefault ?? false;
  const isManual = params.isManual ?? false;
  const agentId = isDefault ? null : params.agentId?.trim() || null;
  const projectLinkMode = isDefault ? "standalone" : (params.projectLinkMode ?? "standalone");

  if (isDefault) {
    db.prepare("UPDATE workspaces SET isDefault = 0, updatedAt = ? WHERE isDefault = 1").run(now);
  }

  db.prepare(
    `INSERT INTO workspaces
       (id, slug, name, description, localPath, isDefault, isManual, agentId, kind, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    slug,
    name,
    params.description?.trim() || null,
    localPath,
    isDefault ? 1 : 0,
    isManual ? 1 : 0,
    agentId,
    agentId ? "agent" : "workspace",
    now,
    now,
  );
  if (projectLinkMode === "owner-managed") {
    deleteLinksForEntity("workspace", id);
  } else {
    ensureProjectEntityLinked("workspace", id, projectIds);
  }

  emitWorkspaceUpdated(id);
  emitWorkspaceFilesUpdated(id);

  return {
    id,
    slug,
    name,
    description: params.description?.trim() || undefined,
    localPath,
    isDefault,
    isManual,
    ...(agentId ? { agentId, kind: "agent" as const } : {}),
    isPinned: false,
    createdAt: now,
    updatedAt: now,
  };
}

export async function workspaceFindByLocalPath(localPath: string): Promise<Workspace | null> {
  const target = normaliseLocalPath(localPath);
  const workspaces = await workspaceList();
  for (const workspace of workspaces) {
    if (!workspace.localPath) {
      continue;
    }
    if (sameLocalPath(workspace.localPath, target)) {
      return workspace;
    }
  }
  return null;
}

export async function ensureNamedWorkspaceForLocalPath(params: {
  localPath: string;
  name: string;
  description?: string;
  isManual?: boolean;
  projectIds?: string[];
  agentId?: string;
  projectLinkMode?: "standalone" | "owner-managed";
}): Promise<Workspace> {
  const existing = await workspaceFindByLocalPath(params.localPath);
  if (existing) {
    const agentId = params.agentId?.trim();
    if (agentId && !existing.isDefault) {
      getDb()
        .prepare("UPDATE workspaces SET agentId = ?, kind = 'agent', updatedAt = ? WHERE id = ?")
        .run(agentId, toIsoNow(), existing.id);
    }
    if (existing.isDefault) {
      ensureProjectEntityLinked("workspace", existing.id, params.projectIds);
    } else if (params.projectLinkMode === "owner-managed") {
      deleteLinksForEntity("workspace", existing.id);
    } else {
      ensureProjectEntityLinked("workspace", existing.id, params.projectIds);
    }
    return (await workspaceGet(existing.id)) ?? existing;
  }
  return workspaceCreate({
    name: params.name,
    description: params.description,
    isManual: params.isManual,
    localPath: params.localPath,
    projectIds: params.projectIds,
    agentId: params.agentId,
    projectLinkMode: params.projectLinkMode,
  });
}

export async function workspaceList(): Promise<Workspace[]> {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM workspaces ORDER BY isPinned DESC, lastUsedAt DESC, updatedAt DESC, createdAt ASC")
    .all() as Record<string, unknown>[];
  return rows.map(rowToWorkspace);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Looks up a workspace by id, with slug and owning-agent fallbacks when the input
// is not a UUID. Agents and chat-rendered `workspace://...` links sometimes carry
// the workspace slug or, more often, the agent id (`workspace://main/...`, where
// the agent's workspace is actually named "Agency") instead of the UUID; resolving
// here keeps a slip from surfacing as a "Workspace X not found" page to the
// operator. The prompt-side contract still requires UUIDs -- this is a safety net,
// not the documented shape. Exact id wins, then slug, then the owning agent id, so
// a real workspace is never shadowed by an agent that happens to share its name.
export async function workspaceGet(idOrSlug: string): Promise<Workspace | null> {
  const db = getDb();
  if (UUID_RE.test(idOrSlug)) {
    const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(idOrSlug) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToWorkspace(row) : null;
  }
  const row = db
    .prepare(
      `SELECT * FROM workspaces
        WHERE id = ? OR slug = ? OR agentId = ?
        ORDER BY CASE WHEN id = ? THEN 0 WHEN slug = ? THEN 1 ELSE 2 END, createdAt ASC
        LIMIT 1`,
    )
    .get(...sqlParams(idOrSlug, idOrSlug, idOrSlug, idOrSlug, idOrSlug)) as Record<string, unknown> | undefined;
  return row ? rowToWorkspace(row) : null;
}

export async function workspaceGetDefault(): Promise<Workspace | null> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE isDefault = 1").get() as Record<string, unknown> | undefined;
  return row ? rowToWorkspace(row) : null;
}

/**
 * Synchronously look up the workspace id for an agent. Returns null if the
 * agent has no registered agent-workspace yet (e.g. during early bootstrap).
 * Sync because callers (tool factories) run outside an async context.
 */
export function getAgentWorkspaceIdSync(agentId: string): string | null {
  if (!agentId) {
    return null;
  }
  try {
    const db = getDb();
    const row = db.prepare("SELECT id FROM workspaces WHERE agentId = ? AND kind = 'agent' LIMIT 1").get(agentId) as
      | { id?: string }
      | undefined;
    return row?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolve an agent's **registered** workspace local path from the DB. This is
 * the reliable source — agents don't all live under `workspaces/<id>` (core
 * agents like `coordinator` sit at `agents/<id>/workspace`, some are custom
 * mounts), so never derive it from `workspaceDir(agentId)`. Returns null when
 * the agent has no registered workspace yet (early bootstrap / unknown agent).
 */
export function getAgentWorkspacePathSync(agentId: string): string | null {
  if (!agentId) {
    return null;
  }
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT localPath FROM workspaces WHERE agentId = ? AND kind = 'agent' LIMIT 1")
      .get(agentId) as { localPath?: string } | undefined;
    return row?.localPath ?? null;
  } catch {
    return null;
  }
}

export async function workspaceSetDefault(id: string): Promise<Workspace> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  assertMutableWorkspace(row);

  const now = toIsoNow();
  db.prepare("UPDATE workspaces SET isDefault = 0, updatedAt = ? WHERE isDefault = 1").run(now);
  db.prepare("UPDATE workspaces SET isDefault = 1, updatedAt = ? WHERE id = ?").run(now, id);

  emitWorkspaceUpdated(id, { isDefault: true });
  return rowToWorkspace({ ...row, isDefault: 1, updatedAt: now });
}

export async function workspaceUpdate(id: string, params: { name?: string; description?: string }): Promise<Workspace> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  assertMutableWorkspace(row);

  const now = toIsoNow();
  const updates: string[] = [];
  const values: unknown[] = [];

  if (params.name !== undefined) {
    updates.push("name = ?");
    values.push(params.name.trim());
  }
  if (params.description !== undefined) {
    updates.push("description = ?");
    values.push(params.description.trim() || null);
  }

  if (updates.length === 0) {
    return rowToWorkspace(row);
  }

  updates.push("updatedAt = ?");
  values.push(now);
  values.push(id);

  db.prepare(`UPDATE workspaces SET ${updates.join(", ")} WHERE id = ?`).run(...sqlParams(...values));

  emitWorkspaceUpdated(id);
  const updated = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown>;
  return rowToWorkspace(updated);
}

export async function workspaceSetPinned(id: string, pinned: boolean): Promise<Workspace> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  assertMutableWorkspace(row);

  const now = toIsoNow();
  db.prepare("UPDATE workspaces SET isPinned = ?, updatedAt = ? WHERE id = ?").run(pinned ? 1 : 0, now, id);

  emitWorkspaceUpdated(id);
  return rowToWorkspace({ ...row, isPinned: pinned ? 1 : 0, updatedAt: now });
}

export async function workspaceTouch(id: string): Promise<void> {
  const db = getDb();
  const now = toIsoNow();
  db.prepare("UPDATE workspaces SET lastUsedAt = ? WHERE id = ?").run(now, id);
}

/**
 * The registered Memory Spaces that deleting this workspace would strand: each
 * lies inside it, and no other registered workspace contains it. Sleep reaches
 * a Space only through a workspace that contains it, so a Space left outside
 * every workspace stops consolidating (old tracker #901). A Space that another
 * workspace also contains, such as a nested one, is not stranded.
 */
function memorySpacesStrandedByDeleting(id: string, localPath: string): MemorySystemRow[] {
  if (!localPath) {
    return [];
  }
  const others = (
    getDb().prepare("SELECT localPath FROM workspaces WHERE id <> ?").all(id) as Array<{ localPath: string | null }>
  )
    .map((row) => row.localPath ?? "")
    .filter(Boolean);
  return listMemorySystems().filter(
    (space) =>
      relativeWithin(localPath, space.system_root) !== null &&
      !others.some((other) => relativeWithin(other, space.system_root) !== null),
  );
}

function memorySpacesDeleteRefusal(workspaceName: string, spaces: readonly MemorySystemRow[]): string {
  const names = spaces.map((space) => (space.title ? `"${space.title}" (${space.slug})` : `"${space.slug}"`));
  const listed = names.length === 1 ? `Memory Space ${names[0]}` : `Memory Spaces ${names.join(", ")}`;
  const them = spaces.length === 1 ? "it" : "them";
  return (
    `cannot_delete_workspace_holding_memory_spaces: "${workspaceName}" holds ${listed}, ` +
    `which would stop consolidating without a workspace. On the Memories page, move ${them} to Trash or unregister ${them} first, ` +
    "then delete the workspace."
  );
}

export type WorkspaceDeletion = {
  deleted: true;
  id: string;
  /** What became of its Fold project; absent when it had none. */
  foldProject?: WorkspaceFoldProjectRemoval;
};

export type WorkspaceDeleteOptions = {
  /**
   * Called after every delete refusal guard passes and before any row is
   * deleted, when the workspace is bound to a Fold project. May throw to
   * pause the delete (for example, to ask an agent for a one-time confirm).
   */
  beforeDeleteFoldIndex?: (target: { id: string; name: string; foldProjectId: string }) => void;
};

/** Delete a workspace and its Fold project. Its folder stays on disk. */
export async function workspaceDelete(id: string, options?: WorkspaceDeleteOptions): Promise<WorkspaceDeletion> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error("workspace_not_found");
  }
  assertMutableWorkspace(row);
  if (row.isDefault) {
    throw new Error("cannot_delete_default_workspace");
  }
  const projectDefaults = listProjects().filter((project) => project.defaultWorkspaceId === id);
  if (projectDefaults.length > 0) {
    throw new Error(
      `cannot_delete_project_default_workspace:${projectDefaults.map((project) => project.name).join(", ")}`,
    );
  }
  const stranded = memorySpacesStrandedByDeleting(id, typeof row.localPath === "string" ? row.localPath : "");
  if (stranded.length > 0) {
    throw new Error(memorySpacesDeleteRefusal(typeof row.name === "string" && row.name ? row.name : id, stranded));
  }

  const foldProjectId = typeof row.foldProjectId === "string" ? row.foldProjectId.trim() : "";
  if (foldProjectId && options?.beforeDeleteFoldIndex) {
    options.beforeDeleteFoldIndex({
      id,
      name: typeof row.name === "string" && row.name ? row.name : id,
      foldProjectId,
    });
  }

  db.prepare("DELETE FROM workspace_mount_points WHERE workspaceId = ?").run(id);
  forgetSyncStateForWorkspace(id);
  db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
  deleteLinksForEntity("workspace", id);
  try {
    const { forgetFlowVaultPrincipals } = await import("../vault/runtime.js");
    await forgetFlowVaultPrincipals({ workspaceId: id });
  } catch {
    // Vault principal cleanup is best-effort once the workspace row has been removed.
  }

  emitWorkspaceDeleted(id);

  if (!foldProjectId) {
    return { deleted: true, id };
  }
  return {
    deleted: true,
    id,
    foldProject: await removeWorkspaceFoldProjectInTime({
      workspaceId: id,
      foldProjectId,
      localPath: typeof row.localPath === "string" ? row.localPath : "",
      foldSubdir: typeof row.foldSubdir === "string" ? row.foldSubdir : null,
    }),
  };
}

// ---------------------------------------------------------------------------
// Mount point management
// ---------------------------------------------------------------------------

export type WorkspaceMountCapacityPreflight = {
  applies: boolean;
  decision: WorkspaceMountCapacityDecision;
  remoteBytes: number;
  files: number;
  sizelessFiles: number;
  availableBytes?: number;
  fractionOfAvailable?: number;
  message?: string;
};

export class WorkspaceMountCapacityError extends Error {
  readonly code: "workspace_mount_capacity_blocked" | "workspace_mount_capacity_confirmation_required";
  readonly capacity: WorkspaceMountCapacityPreflight;

  constructor(
    code: "workspace_mount_capacity_blocked" | "workspace_mount_capacity_confirmation_required",
    capacity: WorkspaceMountCapacityPreflight,
  ) {
    super(capacity.message ?? "Workspace storage capacity check failed.");
    this.name = "WorkspaceMountCapacityError";
    this.code = code;
    this.capacity = capacity;
  }
}

function formatCapacityBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export async function workspaceMountCapacityPreflight(params: {
  workspaceId: string;
  remoteId: string;
  remotePaths: string[];
  direction?: SyncDirection;
  projectId?: string;
}): Promise<WorkspaceMountCapacityPreflight> {
  const direction = params.direction ?? "bisync";
  if (direction === "push") {
    return {
      applies: false,
      decision: "ok",
      remoteBytes: 0,
      files: 0,
      sizelessFiles: 0,
    };
  }

  const db = getDb();
  const workspace = db.prepare("SELECT localPath FROM workspaces WHERE id = ?").get(params.workspaceId) as
    | { localPath?: string }
    | undefined;
  if (!workspace) {
    throw new Error("workspace_not_found");
  }
  if (!workspace.localPath) {
    throw new Error("Workspace storage could not be measured. No sync was started.");
  }
  workspaceRemoteGetForProject(params.remoteId, params.projectId);

  if (!Array.isArray(params.remotePaths)) {
    throw new Error("Choose at least one cloud folder to sync.");
  }
  const remotePaths = [...new Set(params.remotePaths.map((path) => cleanMountPath(path)))];
  if (remotePaths.length === 0) {
    throw new Error("Choose at least one cloud folder to sync.");
  }

  let remoteBytes = 0;
  let files = 0;
  let sizelessFiles = 0;
  for (const remotePath of remotePaths) {
    const size = await workspaceRemoteSize({
      remoteId: params.remoteId,
      path: remotePath,
      projectId: params.projectId,
    });
    remoteBytes += size.bytes;
    files += size.files;
    sizelessFiles += size.sizelessFiles;
  }

  let stats: Awaited<ReturnType<typeof fs.statfs>>;
  try {
    stats = await fs.statfs(workspace.localPath);
  } catch {
    throw new Error("Workspace storage could not be measured. No sync was started.");
  }
  const availableBytes = stats.bavail * stats.bsize;
  const assessment = assessWorkspaceMountCapacity(remoteBytes, availableBytes);
  const selection = remotePaths.length === 1 ? "This cloud folder" : "These cloud folders";
  const percentage = Number.isFinite(assessment.fractionOfAvailable)
    ? Math.ceil(assessment.fractionOfAvailable * 100)
    : 100;
  const message =
    assessment.decision === "block"
      ? `${selection} contains about ${formatCapacityBytes(remoteBytes)}, which would use ${percentage}% of the ${formatCapacityBytes(availableBytes)} currently available. Choose smaller folders or free some space before syncing.`
      : assessment.decision === "warn"
        ? `${selection} contains about ${formatCapacityBytes(remoteBytes)}, which may use ${percentage}% of the ${formatCapacityBytes(availableBytes)} currently available.`
        : undefined;

  return {
    applies: true,
    decision: assessment.decision,
    remoteBytes,
    files,
    sizelessFiles,
    availableBytes,
    fractionOfAvailable: assessment.fractionOfAvailable,
    ...(message ? { message } : {}),
  };
}

export async function workspaceMountAdd(params: {
  workspaceId: string;
  remoteId: string;
  remotePath: string;
  localSubPath?: string;
  direction?: SyncDirection;
  label?: string;
  projectId?: string;
  capacityConfirmed?: boolean;
}): Promise<WorkspaceMountPoint & { warnings?: string[] }> {
  const db = getDb();

  const workspaceRow = db.prepare("SELECT id, agentId FROM workspaces WHERE id = ?").get(params.workspaceId) as
    | Record<string, unknown>
    | undefined;
  if (!workspaceRow) {
    throw new Error("workspace_not_found");
  }
  assertMutableWorkspace(workspaceRow);

  workspaceRemoteGetForProject(params.remoteId, params.projectId);

  // Remote path "" is valid and means the drive root. The local side must be a
  // sub-folder: bisync propagates deletions, so pairing the workspace root
  // itself with a cloud folder is a data-loss foot-gun (and the degenerate case
  // of the nested-share ban below).
  const remotePath = cleanMountPath(params.remotePath);
  const localSubPath = cleanMountPath(params.localSubPath);
  if (!localSubPath) {
    throw new Error("Pick a workspace sub-folder for this share — cloud folders cannot sync onto the workspace root.");
  }

  const existingMounts = db
    .prepare(
      "SELECT id, workspaceId, remoteId, remotePath, localSubPath, label FROM workspace_mount_points WHERE workspaceId = ? OR remoteId = ?",
    )
    .all(params.workspaceId, params.remoteId) as MountPathInfo[];
  const overlaps = findMountOverlaps(
    { workspaceId: params.workspaceId, remoteId: params.remoteId, remotePath, localSubPath },
    existingMounts,
  );
  if (overlaps.conflicts.length > 0) {
    throw new Error(describeMountConflict(overlaps.conflicts[0]));
  }
  const warnings = overlaps.crossWorkspaceOverlaps.map((overlap) => {
    const wsRow = db.prepare("SELECT name FROM workspaces WHERE id = ?").get(overlap.mount.workspaceId) as
      | { name?: string }
      | undefined;
    const wsName = wsRow?.name ? `"${wsRow.name}"` : "another workspace";
    return `This cloud folder overlaps one already synced into ${wsName} — changes will propagate between both workspaces.`;
  });

  const direction = params.direction ?? "bisync";
  const capacity = await workspaceMountCapacityPreflight({
    workspaceId: params.workspaceId,
    remoteId: params.remoteId,
    remotePaths: [remotePath],
    direction,
    projectId: params.projectId,
  });
  if (capacity.decision === "block") {
    throw new WorkspaceMountCapacityError("workspace_mount_capacity_blocked", capacity);
  }
  if (capacity.decision === "warn" && params.capacityConfirmed !== true) {
    throw new WorkspaceMountCapacityError("workspace_mount_capacity_confirmation_required", capacity);
  }

  const id = randomUUID();
  const now = toIsoNow();

  db.prepare(
    `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    params.workspaceId,
    params.remoteId,
    remotePath,
    localSubPath,
    direction,
    params.label?.trim() || null,
    now,
  );

  db.prepare("UPDATE workspaces SET updatedAt = ? WHERE id = ?").run(now, params.workspaceId);

  emitWorkspaceUpdated(params.workspaceId, { mountId: id, action: "add" });

  // Pre-create both ends of the mount so the first bisync has somewhere to
  // list. Without this, rclone aborts with `directory not found` and the
  // mount sits in failed state until the operator manually creates the
  // missing folder.
  const wsRow = db.prepare("SELECT localPath FROM workspaces WHERE id = ?").get(params.workspaceId) as
    | { localPath?: string }
    | undefined;
  const localBasePath = wsRow?.localPath || "";
  if (localBasePath) {
    const localFull = nodePath.join(localBasePath, localSubPath);
    await fs.mkdir(localFull, { recursive: true }).catch(() => {
      // mkdir is best-effort; if it fails the sync layer will surface a real error
    });
  }
  const remoteRowFull = db.prepare("SELECT remoteName FROM workspace_remotes WHERE id = ?").get(params.remoteId) as
    | { remoteName?: string }
    | undefined;
  if (remoteRowFull?.remoteName && remotePath) {
    await workspaceRemoteMkdir({ remoteId: params.remoteId, path: remotePath, projectId: params.projectId }).catch(
      () => {
        // Mkdir on the remote side is best-effort -- some providers auto-create
        // on first write. A real auth/scope failure will resurface in the sync.
      },
    );
  }

  // Fire-and-forget initial sync so the user doesn't have to trigger it
  // manually. Its outcome lands in sync_operations and is surfaced through the
  // mount list's lastSync, so a failure here is visible, not swallowed.
  workspaceSyncAll({ workspaceId: params.workspaceId, jobId: params.workspaceId, mountId: id }).catch(() => {});

  return {
    id,
    workspaceId: params.workspaceId,
    remoteId: params.remoteId,
    remotePath,
    localSubPath,
    direction,
    label: params.label?.trim() || undefined,
    createdAt: now,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function workspaceMountRemove(params: {
  workspaceId: string;
  mountId: string;
}): Promise<{ removed: true; mountId: string }> {
  const db = getDb();
  const workspaceRow = db.prepare("SELECT id, agentId FROM workspaces WHERE id = ?").get(params.workspaceId) as
    | Record<string, unknown>
    | undefined;
  if (!workspaceRow) {
    throw new Error("workspace_not_found");
  }
  assertMutableWorkspace(workspaceRow);
  const row = db
    .prepare("SELECT * FROM workspace_mount_points WHERE id = ? AND workspaceId = ?")
    .get(params.mountId, params.workspaceId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error("mount_point_not_found");
  }

  db.prepare("DELETE FROM workspace_mount_points WHERE id = ?").run(params.mountId);
  // #467: forget this mount's baseline and sync history together. Leaving
  // either behind orphans rows nothing can ever read again, and clearing only
  // one of them reads as a false "would-force-resync" in the shadow log.
  forgetSyncStateForMount(params.mountId);
  db.prepare("UPDATE workspaces SET updatedAt = ? WHERE id = ?").run(toIsoNow(), params.workspaceId);

  emitWorkspaceUpdated(params.workspaceId, { mountId: params.mountId, action: "remove" });
  return { removed: true, mountId: params.mountId };
}

export async function workspaceMountList(workspaceId: string): Promise<WorkspaceMountPoint[]> {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM workspace_mount_points WHERE workspaceId = ? ORDER BY createdAt ASC")
    .all(workspaceId) as Record<string, unknown>[];
  const lastSyncStmt = db.prepare(
    "SELECT status, startedAt, completedAt, error, bytesTransferred, resync FROM sync_operations WHERE mountId = ? ORDER BY startedAt DESC LIMIT 1",
  );
  // Enough settled passes to tell "never baselined" from "first pass of a new
  // pair", which is what assessMountMirror decides (#492).
  const recentPassesStmt = db.prepare(
    "SELECT status, resync FROM sync_operations WHERE mountId = ? ORDER BY startedAt DESC LIMIT 6",
  );
  return rows.map((row) => {
    const mount = rowToMountPoint(row);
    const op = lastSyncStmt.get(mount.id) as Record<string, unknown> | undefined;
    if (op) {
      const classified = classifySyncError((op.error as string) || undefined);
      mount.lastSync = {
        status: op.status as NonNullable<WorkspaceMountPoint["lastSync"]>["status"],
        startedAt: op.startedAt as string,
        completedAt: (op.completedAt as string) || undefined,
        error: classified?.detail,
        friendlyError: classified?.message,
        errorKind: classified?.kind,
        bytesTransferred: typeof op.bytesTransferred === "number" ? op.bytesTransferred : undefined,
        resync: op.resync === 1 || op.resync === true,
      };
    }
    // A postponed pass writes no operation row, so the wait has to be reported
    // from the queue's own note or it would look like an idle mount.
    const waiting = rcloneMemoryWait(mount.id);
    if (waiting) {
      mount.waitingForMemory = {
        at: waiting.at,
        requiredBytes: waiting.requiredBytes,
        availableBytes: waiting.availableBytes,
        message: waiting.message,
      };
    }
    const recentPasses = (recentPassesStmt.all(mount.id) as Record<string, unknown>[]).map((pass) => ({
      status: pass.status as SyncOperationStatus,
      resync: pass.resync === 1 || pass.resync === true,
    }));
    const mirrorWarning = assessMountMirror({ direction: mount.direction, recentPasses });
    if (mirrorWarning) {
      mount.mirrorWarning = mirrorWarning;
    }
    return mount;
  });
}

// ---------------------------------------------------------------------------
// Sync all mount points for a workspace
// ---------------------------------------------------------------------------

export type WorkspaceSyncSummary = {
  mountId: string;
  operationId: string;
  status: "done" | "failed" | "running" | "skipped" | "unknown";
  error?: string;
  bytesTransferred?: number;
};

/**
 * Did a sync pass actually run a mount? A pass in which every mount was skipped
 * -- paced, backing off, or circuit open -- moved nothing, so announcing a
 * change afterwards is simply false. It is also not free: the search-indexer
 * answers `workspace.files.updated` with a full workspace crawl and scope
 * replace, which on an idle tenant whose only mount is paced on every pass was
 * 1,513 documents rebuilt and shipped for zero upserts, once a minute.
 *
 * A pass that genuinely ran a mount still announces, a failed one included: a
 * failure can land after part of the transfer already happened. Gating on
 * `bytesTransferred > 0` instead would be wrong for the same reason in
 * reverse -- a remote deletion syncs with zero bytes transferred and must
 * still reach the index.
 */
export function syncPassRanAnyMount(results: readonly WorkspaceSyncSummary[]): boolean {
  return results.some((result) => result.status !== "skipped");
}

/**
 * True for a row whose rclone job was reaped before its outcome was read --
 * the transfer finished but nobody knows how it went. Current rows are
 * status "unknown"; rows written before the fix carry status "failed" with
 * the old error string, and both must stay invisible to failure streaks and
 * duration pacing.
 */
function isLostOutcomeRow(row: { status: string; error: string | null }): boolean {
  return row.status === "unknown" || row.error === "rclone_job_evicted_before_completion";
}

/**
 * Scheduling signals for a mount: consecutive trailing failures (a success or
 * empty history resets to 0; a lost-outcome row is skipped entirely), the
 * start of the most recent attempt, and the completion time + duration of the
 * most recent FINISHED pass (any status) -- the latter two drive
 * duration-aware pacing (see scheduledSyncPacingMs).
 */
function mountRecentSyncSignals(
  db: ReturnType<typeof getDb>,
  mountId: string,
): {
  failures: number;
  lastAttemptAtMs: number | null;
  lastCompletedAtMs: number | null;
  lastDurationMs: number | null;
} {
  const rows = db
    .prepare(
      "SELECT status, startedAt, completedAt, error FROM sync_operations WHERE mountId = ? AND status != 'running' ORDER BY startedAt DESC LIMIT 12",
    )
    .all(mountId) as Array<{ status: string; startedAt: string; completedAt: string | null; error: string | null }>;
  let failures = 0;
  for (const row of rows) {
    // A lost outcome is transparent to the streak: it neither counts as a
    // failure (rclone only reaps FINISHED jobs, so the transfer very likely
    // succeeded and we just asked too late) nor breaks one (we cannot claim
    // success either). Legacy rows recorded the same event as a "failed" row
    // with the old error string, and on upgraded tenants six of those were
    // enough to pause a perfectly healthy mount (#417).
    if (isLostOutcomeRow(row)) {
      continue;
    }
    if (row.status !== "failed") {
      break;
    }
    failures += 1;
  }
  const lastAttemptAt = rows[0]?.startedAt ? Date.parse(rows[0].startedAt) : NaN;
  // A reaped rclone job is closed when reconciliation notices it, not when
  // the transfer actually ended. Treating that artificial interval as the
  // pass duration can delay the recovery sync for up to an hour.
  const lastFinished = rows.find((row) => row.completedAt && !isLostOutcomeRow(row));
  const completedMs = lastFinished?.completedAt ? Date.parse(lastFinished.completedAt) : NaN;
  const startedMs = lastFinished?.startedAt ? Date.parse(lastFinished.startedAt) : NaN;
  const durationMs =
    Number.isFinite(completedMs) && Number.isFinite(startedMs) ? Math.max(0, completedMs - startedMs) : NaN;
  return {
    failures,
    lastAttemptAtMs: Number.isFinite(lastAttemptAt) ? lastAttemptAt : null,
    lastCompletedAtMs: Number.isFinite(completedMs) ? completedMs : null,
    lastDurationMs: Number.isFinite(durationMs) ? durationMs : null,
  };
}

export async function workspaceSyncAll(params: {
  workspaceId: string;
  jobId: string;
  mountId?: string;
  /**
   * True when invoked by the periodic scheduler. A mount that keeps failing is
   * then backed off (see scheduledSyncBackoffMs) instead of re-running a full
   * bisync --resync every poll. Manual syncs always run.
   */
  scheduled?: boolean;
  /**
   * Operator-requested full re-baseline: force bisync --resync even when the
   * mount has synced successfully before. No-op for push/pull directions.
   */
  forceResync?: boolean;
}): Promise<WorkspaceSyncSummary[]> {
  const db = getDb();

  const workspaceRow = db
    .prepare("SELECT id, localPath, agentId FROM workspaces WHERE id = ?")
    .get(params.workspaceId) as Record<string, unknown> | undefined;
  if (!workspaceRow) {
    throw new Error("workspace_not_found");
  }
  assertMutableWorkspace(workspaceRow);
  const localBasePath = workspaceRow.localPath as string;

  const mountRows = params.mountId
    ? (db
        .prepare("SELECT * FROM workspace_mount_points WHERE id = ? AND workspaceId = ?")
        .all(params.mountId, params.workspaceId) as Record<string, unknown>[])
    : (db
        .prepare("SELECT * FROM workspace_mount_points WHERE workspaceId = ? ORDER BY createdAt ASC")
        .all(params.workspaceId) as Record<string, unknown>[]);

  if (mountRows.length === 0) {
    return [];
  }

  const runMount = async (mount: WorkspaceMountPoint): Promise<WorkspaceSyncSummary> => {
    try {
      // A long bisync outlives the 5-minute completion poll below, so its
      // queue slot frees while rclone is still transferring. Submitting a
      // second bisync of the same pair then dies on bisync's lock file
      // ("prior lock file found") -- seen live on mai during a whole-drive
      // initial sync. If this mount already has a live operation, report it
      // instead of fighting the lock. The orchestrator's op-poller keeps
      // 'running' rows honest (evicted/finished jobs get closed out).
      const liveOp = db
        .prepare("SELECT id FROM sync_operations WHERE mountId = ? AND status = 'running' LIMIT 1")
        .get(mount.id) as { id?: string } | undefined;
      if (liveOp?.id) {
        return { mountId: mount.id, operationId: liveOp.id, status: "running" };
      }

      // An operator asking for a full re-baseline is also asking for a fresh
      // start on the listing: clear the walk mark and let the next pass try the
      // fast listing again. If it still does not fit, the mark comes straight
      // back and costs one pass.
      if (params.forceResync === true && mount.listing) {
        clearMountListingMark(mount.id);
        mount.listing = undefined;
      }

      const syncParams = {
        workspaceId: params.workspaceId,
        localBasePath,
        remoteId: mount.remoteId,
        mountId: mount.id,
        remotePath: mount.remotePath,
        localSubPath: mount.localSubPath,
        direction: mount.direction,
        listing: mount.listing ?? null,
      };

      // Bisync's first run always needs --resync to seed the prior-listing
      // files in rclone's cache. Detect "no successful sync ever" for this
      // mount and force resync up front -- relying on the post-failure
      // `needsResync` retry was fragile because the rclone job often gets
      // evicted before the bisync error text lands in `sync_operations.error`.
      // Evaluated inside the queued task so an earlier queued pass counts.
      const initialResync =
        mount.direction === "bisync" && (params.forceResync === true || !workspaceMountHasSuccessfulSync(mount.id));

      let { operationId } = await workspaceSyncMount({
        ...syncParams,
        resync: initialResync,
        // Inferred from our own records, so let rclone overrule it if the pair
        // is in fact baselined (#556). An operator's Full resync sets
        // forceResync and is never second-guessed.
        probeExistingBaseline: initialResync && params.forceResync !== true,
      });
      let status = await pollOperationToCompletion(operationId);

      // Belt-and-braces: a steady-state bisync can still demand --resync after
      // a desync. If we didn't force it the first time and the failure looks
      // like a resync request, retry once.
      if (!initialResync && status?.status === "failed" && syncErrorNeedsResync(status.error)) {
        ({ operationId } = await workspaceSyncMount({ ...syncParams, resync: true }));
        status = await pollOperationToCompletion(operationId);
      }

      // Stale bisync lock: a container/daemon killed mid-bisync leaves the
      // .lck behind (it lives in the persistent cache volume) and every later
      // run refuses. Only recover when NO operation for this mount is live --
      // a live lock (see guard above) must never be deleted.
      if (status?.status === "failed" && /prior lock file found/i.test(status.error ?? "")) {
        const lockPath = (status.error ?? "").match(/(\/[^\s"']+\.lck)/)?.[1];
        const otherLive = db
          .prepare("SELECT 1 AS hit FROM sync_operations WHERE mountId = ? AND status = 'running' AND id != ? LIMIT 1")
          .get(mount.id, operationId) as { hit?: number } | undefined;
        if (lockPath && !otherLive?.hit) {
          try {
            await removeRcloneWorkdirFile(lockPath);
            ({ operationId } = await workspaceSyncMount({ ...syncParams, resync: initialResync }));
            status = await pollOperationToCompletion(operationId);
          } catch {
            // Recovery is best-effort; the original failure stands.
          }
        }
      }

      return {
        mountId: mount.id,
        operationId,
        status: status?.status ?? "failed",
        error: status?.error,
        bytesTransferred: status?.bytesTransferred,
      };
    } catch (error) {
      // Postponed for memory: nothing ran, so this is a skip. Counting it as a
      // failure would walk the mount into the failure circuit for a condition
      // that clears itself (six of these used to be enough to pause a healthy
      // mount -- #417).
      if (isRcloneMemoryWaitError(error)) {
        return { mountId: mount.id, operationId: "", status: "skipped", error: error.message };
      }
      return {
        mountId: mount.id,
        operationId: "",
        status: "failed",
        error: error instanceof Error ? error.message : "sync_failed",
      };
    }
  };

  // Enqueue every mount up front (skips resolve immediately), then await. The
  // global sync queue — not this loop — decides how many transfers run at
  // once, coalesces duplicate requests per mount, and lets manual syncs jump
  // ahead of scheduled ones.
  const tasks: Array<Promise<WorkspaceSyncSummary>> = [];
  for (const mountRow of mountRows) {
    const mount = rowToMountPoint(mountRow);
    if (params.scheduled) {
      const { failures, lastAttemptAtMs, lastCompletedAtMs, lastDurationMs } = mountRecentSyncSignals(db, mount.id);
      if (
        shouldSkipScheduledSync({
          consecutiveFailures: failures,
          lastAttemptAtMs,
          nowMs: Date.now(),
          lastCompletedAtMs,
          lastDurationMs,
        })
      ) {
        const reason = isScheduledSyncCircuitOpen(failures)
          ? `automatic sync paused after ${failures} consecutive failures; use Sync now to retry`
          : failures >= 3
            ? `backing off after ${failures} consecutive failures`
            : `paced — the previous sync pass took ${Math.round((lastDurationMs ?? 0) / 1000)}s; waiting before the next scheduled pass`;
        tasks.push(Promise.resolve({ mountId: mount.id, operationId: "", status: "skipped" as const, error: reason }));
        continue;
      }
    }
    tasks.push(enqueueSync(`mount:${mount.id}`, params.scheduled ? "scheduled" : "manual", () => runMount(mount)));
  }
  const results = await Promise.all(tasks);

  if (syncPassRanAnyMount(results)) {
    emitWorkspaceUpdated(params.workspaceId, { action: "sync_all", origin: "sync" });
    emitWorkspaceFilesUpdated(params.workspaceId, { action: "sync_all", origin: "sync" });
  }
  return results;
}
