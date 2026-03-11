import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as nodePath from "path";
import { getDb } from "../db.js";
import {
  emitWorkspaceDeleted,
  emitWorkspaceFilesUpdated,
  emitWorkspaceUpdated,
} from "../events/publishers.js";
import type { SyncDirection, Workspace, WorkspaceMountPoint } from "../types.js";
import { resolveWorkspaceBase } from "../workspace.js";
import { workspaceSyncMount, workspaceSyncStatus } from "./workspace-sync.js";
import { foldDetach } from "./fold-manager.js";
import { isFoldConfigured } from "./fold-client.js";

/** Fire-and-forget: detach Fold from a workspace if it has a Fold project. */
function autoDetachFold(workspaceId: string, foldProjectId: string | undefined): void {
  if (!isFoldConfigured() || !foldProjectId) return;
  foldDetach(workspaceId).catch(() => {
    // Non-critical -- workspace deletion should not fail if Fold is down
  });
}

function toIsoNow(): string {
  return new Date().toISOString();
}

/**
 * Ensure the given jobs directory contains a .foldignore file so Fold
 * never indexes job data (JSON state files, run logs, etc.).
 */
async function ensureJobsFoldIgnore(jobsDir: string): Promise<void> {
  const ignorePath = nodePath.join(jobsDir, ".foldignore");
  try {
    await fs.writeFile(ignorePath, "*\n", { flag: "wx" });
  } catch {
    // Already exists -- fine
  }
}

function toSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "workspace";
}

function normaliseLocalPath(localPath: string): string {
  return nodePath.resolve(localPath).replace(/[\\/]+$/, "");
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
  const existing = db.prepare("SELECT * FROM workspaces WHERE isDefault = 1").get() as Record<string, unknown> | undefined;
  if (existing) return rowToWorkspace(existing);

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

  // Write .foldignore into the jobs directory so Fold never indexes job data
  await ensureJobsFoldIgnore(nodePath.join(localPath, "jobs"));

  return { id, slug, name: "Default", description: "Default workspace for all jobs", localPath, isDefault: true, isManual: false, isPinned: true, createdAt: now, updatedAt: now };
}

// ---------------------------------------------------------------------------
// Agent workspace registration
// ---------------------------------------------------------------------------

/**
 * Register agent workspaces as named workspaces in the DB.
 * Called at plugin startup after ensureCoreAgents().
 *
 * Each agent gets up to two named workspaces:
 *   - kind="agent"  → the agent's working directory (workspace)
 *   - kind="files"  → the agent's config directory (agentDir)
 *
 * Idempotent: skips entries that already exist for the given agentId + kind.
 */
export async function ensureAgentWorkspaces(
  agents: Array<{ id: string; name: string; workspace: string; agentDir?: string }>,
): Promise<{ registered: number; skipped: number }> {
  const db = getDb();
  let registered = 0;
  let skipped = 0;

  for (const agent of agents) {
    // --- Agent working directory (kind = "agent") ---
    const existingAgent = db.prepare(
      "SELECT id FROM workspaces WHERE agentId = ? AND kind = 'agent'",
    ).get(agent.id) as { id: string } | undefined;

    if (existingAgent) {
      skipped++;
    } else {
      // Check for a legacy row (agentId set but kind still "workspace") and upgrade it
      const legacy = db.prepare(
        "SELECT id FROM workspaces WHERE agentId = ? AND kind = 'workspace'",
      ).get(agent.id) as { id: string } | undefined;

      if (legacy) {
        const now = toIsoNow();
        db.prepare("UPDATE workspaces SET kind = 'agent', updatedAt = ? WHERE id = ?").run(now, legacy.id);
        registered++;
      } else {
        const ws = await ensureNamedWorkspaceForLocalPath({
          localPath: agent.workspace,
          name: agent.name,
          description: `Workspace for the ${agent.name} agent`,
        });
        // Don't stamp the default workspace with an agentId -- it would
        // override its protectedPaths (should be ["jobs"], not agent files).
        if (ws.isDefault) {
          skipped++;
        } else {
          const now = toIsoNow();
          db.prepare("UPDATE workspaces SET agentId = ?, kind = 'agent', updatedAt = ? WHERE id = ?").run(
            agent.id, now, ws.id,
          );
          registered++;
        }
      }
    }

    // --- Agent config directory (kind = "files") ---
    if (agent.agentDir) {
      const existingFiles = db.prepare(
        "SELECT id FROM workspaces WHERE agentId = ? AND kind = 'files'",
      ).get(agent.id) as { id: string } | undefined;

      if (existingFiles) {
        skipped++;
      } else {
        const ws = await ensureNamedWorkspaceForLocalPath({
          localPath: agent.agentDir,
          name: `${agent.name} (Files)`,
          description: `Config files for the ${agent.name} agent`,
        });
        const now = toIsoNow();
        db.prepare("UPDATE workspaces SET agentId = ?, kind = 'files', updatedAt = ? WHERE id = ?").run(
          agent.id, now, ws.id,
        );
        registered++;
      }
    }
  }

  return { registered, skipped };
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
  db.prepare("UPDATE workspaces SET isPinned = 1 WHERE agentId = ? AND kind = 'agent' AND isPinned = 0").run(mainAgentId);
}

// ---------------------------------------------------------------------------
// One-time migration: move existing UUID-named job dirs into default/jobs/<slug>/
// ---------------------------------------------------------------------------

export async function migrateJobsToDefaultWorkspace(): Promise<{ migrated: number; skipped: number }> {
  const db = getDb();

  const done = db.prepare("SELECT value FROM meta WHERE key = 'workspace_migration_v1'").get() as { value: string } | undefined;
  if (done) return { migrated: 0, skipped: 0 };

  const defaultWs = await ensureDefaultWorkspace();
  const jobs = db.prepare("SELECT id, slug, workspaces FROM jobs").all() as Array<{ id: string; slug: string | null; workspaces: string }>;

  let migrated = 0;
  let skipped = 0;

  for (const job of jobs) {
    let wsArr: Array<{ provider: string; uri: string; mountPath?: string; label?: string }>;
    try {
      wsArr = JSON.parse(job.workspaces);
    } catch {
      skipped++;
      continue;
    }

    const primary = wsArr[0];
    if (!primary || primary.provider !== "local" || !primary.uri) {
      skipped++;
      continue;
    }

    const oldUri = primary.uri;
    const jobSlug = job.slug?.trim() || job.id;
    const newUri = nodePath.join(defaultWs.localPath, "jobs", jobSlug);

    if (oldUri === newUri) {
      skipped++;
      continue;
    }

    // Check if old dir exists; if not, just update the DB path
    let oldExists = false;
    try {
      await fs.stat(oldUri);
      oldExists = true;
    } catch {
      // old dir gone -- just repoint DB
    }

    await fs.mkdir(newUri, { recursive: true });

    if (oldExists) {
      try {
        // Move contents (rename fails across devices, so copy+remove)
        await moveDir(oldUri, newUri);
      } catch {
        skipped++;
        continue;
      }
    }

    // Update the workspaces JSON in the jobs table
    wsArr[0] = { ...primary, uri: newUri };
    db.prepare("UPDATE jobs SET workspaces = ?, updatedAt = ? WHERE id = ?").run(
      JSON.stringify(wsArr),
      toIsoNow(),
      job.id,
    );

    migrated++;
  }

  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    "workspace_migration_v1",
    toIsoNow(),
  );

  return { migrated, skipped };
}

async function moveDir(src: string, dest: string): Promise<void> {
  try {
    // Fast path: rename (works if same filesystem)
    await fs.rename(src, dest);
    return;
  } catch {
    // Fall back to copy + remove
  }
  await copyDir(src, dest);
  await fs.rm(src, { recursive: true, force: true });
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = nodePath.join(src, entry.name);
    const destPath = nodePath.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

// ---------------------------------------------------------------------------
// Workspace CRUD
// ---------------------------------------------------------------------------

export async function workspaceCreate(params: {
  name: string;
  description?: string;
  isDefault?: boolean;
  isManual?: boolean;
  localPath?: string;
}): Promise<Workspace> {
  const name = params.name.trim();
  if (!name) throw new Error("workspace_name_required");

  const db = getDb();
  const base = resolveWorkspaceBase();
  const slug = toSlug(name);
  const localPath = params.localPath?.trim()
    ? nodePath.resolve(params.localPath)
    : nodePath.join(base, slug);

  // Create the workspace root directory
  await fs.mkdir(localPath, { recursive: true });

  const id = randomUUID();
  const now = toIsoNow();
  const isDefault = params.isDefault ?? false;
  const isManual = params.isManual ?? false;

  if (isDefault) {
    db.prepare("UPDATE workspaces SET isDefault = 0, updatedAt = ? WHERE isDefault = 1").run(now);
  }

  db.prepare(
    `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, slug, name, params.description?.trim() || null, localPath, isDefault ? 1 : 0, isManual ? 1 : 0, now, now);

  emitWorkspaceUpdated(id);
  emitWorkspaceFilesUpdated(id);

  return { id, slug, name, description: params.description?.trim() || undefined, localPath, isDefault, isManual, isPinned: false, createdAt: now, updatedAt: now };
}

export async function workspaceFindByLocalPath(localPath: string): Promise<Workspace | null> {
  const target = normaliseLocalPath(localPath);
  const workspaces = await workspaceList();
  for (const workspace of workspaces) {
    if (!workspace.localPath) continue;
    if (normaliseLocalPath(workspace.localPath) === target) {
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
}): Promise<Workspace> {
  const existing = await workspaceFindByLocalPath(params.localPath);
  if (existing) return existing;
  return workspaceCreate({
    name: params.name,
    description: params.description,
    isManual: params.isManual,
    localPath: params.localPath,
  });
}

export async function workspaceList(): Promise<Workspace[]> {
  const db = getDb();
  const rows = db.prepare(
    "SELECT * FROM workspaces ORDER BY isPinned DESC, lastUsedAt DESC, updatedAt DESC, createdAt ASC",
  ).all() as Record<string, unknown>[];
  return rows.map(rowToWorkspace);
}

export async function workspaceGet(id: string): Promise<Workspace | null> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? rowToWorkspace(row) : null;
}

export async function workspaceGetDefault(): Promise<Workspace | null> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE isDefault = 1").get() as Record<string, unknown> | undefined;
  return row ? rowToWorkspace(row) : null;
}

export async function workspaceSetDefault(id: string): Promise<Workspace> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error("workspace_not_found");

  const now = toIsoNow();
  db.prepare("UPDATE workspaces SET isDefault = 0, updatedAt = ? WHERE isDefault = 1").run(now);
  db.prepare("UPDATE workspaces SET isDefault = 1, updatedAt = ? WHERE id = ?").run(now, id);

  emitWorkspaceUpdated(id, { isDefault: true });
  return rowToWorkspace({ ...row, isDefault: 1, updatedAt: now });
}

export async function workspaceUpdate(id: string, params: { name?: string; description?: string }): Promise<Workspace> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error("workspace_not_found");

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

  if (updates.length === 0) return rowToWorkspace(row);

  updates.push("updatedAt = ?");
  values.push(now);
  values.push(id);

  db.prepare(`UPDATE workspaces SET ${updates.join(", ")} WHERE id = ?`).run(...values);

  emitWorkspaceUpdated(id);
  const updated = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown>;
  return rowToWorkspace(updated);
}

export async function workspaceSetPinned(id: string, pinned: boolean): Promise<Workspace> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error("workspace_not_found");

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

export async function workspaceDelete(id: string): Promise<{ deleted: true; id: string }> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error("workspace_not_found");
  if (row.isDefault) throw new Error("cannot_delete_default_workspace");

  autoDetachFold(id, row.foldProjectId as string | undefined);

  db.prepare("DELETE FROM workspace_mount_points WHERE workspaceId = ?").run(id);
  db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);

  emitWorkspaceDeleted(id);
  return { deleted: true, id };
}

// ---------------------------------------------------------------------------
// Mount point management
// ---------------------------------------------------------------------------

export async function workspaceMountAdd(params: {
  workspaceId: string;
  remoteId: string;
  remotePath: string;
  localSubPath?: string;
  direction?: SyncDirection;
  label?: string;
}): Promise<WorkspaceMountPoint> {
  const db = getDb();

  const workspaceRow = db.prepare("SELECT id FROM workspaces WHERE id = ?").get(params.workspaceId);
  if (!workspaceRow) throw new Error("workspace_not_found");

  const remoteRow = db.prepare("SELECT id FROM workspace_remotes WHERE id = ?").get(params.remoteId);
  if (!remoteRow) throw new Error("remote_not_found");

  const remotePath = params.remotePath.trim();
  if (!remotePath) throw new Error("remote_path_required");

  const id = randomUUID();
  const now = toIsoNow();
  const direction = params.direction ?? "bisync";
  const localSubPath = params.localSubPath?.trim() || "";

  db.prepare(
    `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, params.workspaceId, params.remoteId, remotePath, localSubPath, direction, params.label?.trim() || null, now);

  db.prepare("UPDATE workspaces SET updatedAt = ? WHERE id = ?").run(now, params.workspaceId);

  emitWorkspaceUpdated(params.workspaceId, { mountId: id, action: "add" });
  return { id, workspaceId: params.workspaceId, remoteId: params.remoteId, remotePath, localSubPath, direction, label: params.label?.trim() || undefined, createdAt: now };
}

export async function workspaceMountRemove(params: {
  workspaceId: string;
  mountId: string;
}): Promise<{ removed: true; mountId: string }> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspace_mount_points WHERE id = ? AND workspaceId = ?").get(params.mountId, params.workspaceId) as Record<string, unknown> | undefined;
  if (!row) throw new Error("mount_point_not_found");

  db.prepare("DELETE FROM workspace_mount_points WHERE id = ?").run(params.mountId);
  db.prepare("UPDATE workspaces SET updatedAt = ? WHERE id = ?").run(toIsoNow(), params.workspaceId);

  emitWorkspaceUpdated(params.workspaceId, { mountId: params.mountId, action: "remove" });
  return { removed: true, mountId: params.mountId };
}

export async function workspaceMountList(workspaceId: string): Promise<WorkspaceMountPoint[]> {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM workspace_mount_points WHERE workspaceId = ? ORDER BY createdAt ASC").all(workspaceId) as Record<string, unknown>[];
  return rows.map(rowToMountPoint);
}

// ---------------------------------------------------------------------------
// Sync all mount points for a workspace
// ---------------------------------------------------------------------------

export type WorkspaceSyncSummary = {
  mountId: string;
  operationId: string;
  status: "done" | "failed" | "running";
  error?: string;
  bytesTransferred?: number;
};

export async function workspaceSyncAll(params: {
  workspaceId: string;
  jobId: string;
  mountId?: string;
}): Promise<WorkspaceSyncSummary[]> {
  const db = getDb();

  const workspaceRow = db.prepare("SELECT id, localPath FROM workspaces WHERE id = ?").get(params.workspaceId) as Record<string, unknown> | undefined;
  if (!workspaceRow) throw new Error("workspace_not_found");
  const localBasePath = workspaceRow.localPath as string;

  const mountRows = params.mountId
    ? (db.prepare("SELECT * FROM workspace_mount_points WHERE id = ? AND workspaceId = ?").all(params.mountId, params.workspaceId) as Record<string, unknown>[])
    : (db.prepare("SELECT * FROM workspace_mount_points WHERE workspaceId = ? ORDER BY createdAt ASC").all(params.workspaceId) as Record<string, unknown>[]);

  if (mountRows.length === 0) return [];

  const results: WorkspaceSyncSummary[] = [];

  const needsResync = (errMsg?: string): boolean => {
    if (!errMsg) return false;
    return errMsg.includes("--resync") || errMsg.includes("bisync aborted") || errMsg.includes("cannot find prior");
  };

  const pollToCompletion = async (operationId: string) => {
    const deadline = Date.now() + 5 * 60 * 1000;
    let status = await workspaceSyncStatus({ operationId });
    while (status?.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      status = await workspaceSyncStatus({ operationId });
    }
    return status;
  };

  for (const mountRow of mountRows) {
    const mount = rowToMountPoint(mountRow);
    try {
      const syncParams = {
        workspaceId: params.workspaceId,
        localBasePath,
        remoteId: mount.remoteId,
        remotePath: mount.remotePath,
        localSubPath: mount.localSubPath,
        direction: mount.direction,
      };

      let { operationId } = await workspaceSyncMount(syncParams);
      let status = await pollToCompletion(operationId);

      // Bisync needs --resync on first run (no prior listing files). Retry once.
      if (status?.status === "failed" && needsResync(status.error)) {
        ({ operationId } = await workspaceSyncMount({ ...syncParams, resync: true }));
        status = await pollToCompletion(operationId);
      }

      results.push({ mountId: mount.id, operationId, status: status?.status ?? "failed", error: status?.error, bytesTransferred: status?.bytesTransferred });
    } catch (error) {
      results.push({ mountId: mount.id, operationId: "", status: "failed", error: error instanceof Error ? error.message : "sync_failed" });
    }
  }

  emitWorkspaceUpdated(params.workspaceId, { action: "sync_all", origin: "sync" });
  emitWorkspaceFilesUpdated(params.workspaceId, { action: "sync_all", origin: "sync" });
  return results;
}
