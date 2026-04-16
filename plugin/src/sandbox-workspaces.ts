/**
 * Sandbox workspace sharing -- DB ops + mount reconciliation.
 *
 * A sandboxed agent can read files from one or more named workspaces owned
 * by main. Each "share" is a row in `sandbox_workspace_shares` plus a
 * read-only bind-mount of the workspace's localPath into the sandboxed
 * agent's uid home at `/home/<sandbox-user>/workspaces/<workspace-slug>`.
 *
 * The DB is the source of truth. On gateway startup we reconcile the
 * filesystem against the DB: create missing mounts, remove orphans.
 *
 * Actual mount operations are delegated to the sandbox-agent CLI (sudo'd
 * `mount --bind -o ro`), because the gateway user cannot mount directly.
 * This module is DB-only; call the CLI separately for mount/unmount.
 */
import { execFile as execFileCb } from "child_process";
import { promisify } from "util";
import { getDb, sqlParams } from "./db.js";
import { workspaceGet } from "./tools/workspace-manager.js";
import type { Workspace } from "./types.js";

const execFile = promisify(execFileCb);

const SANDBOX_AGENT_CLI = "/usr/local/bin/sandbox-agent";

export interface SandboxWorkspaceShare {
  agentId: string;
  workspaceId: string;
  sharedAt: string;
  sharedBy: string;
  mountPath: string;
}

// ── DB ops ───────────────────────────────────────────────────────────

export function listSharesForAgent(agentId: string): SandboxWorkspaceShare[] {
  const db = getDb();
  const rows = db.prepare(
    "SELECT agentId, workspaceId, sharedAt, sharedBy, mountPath FROM sandbox_workspace_shares WHERE agentId = ? ORDER BY sharedAt",
  ).all(...sqlParams(agentId)) as unknown as SandboxWorkspaceShare[];
  return rows;
}

export function listAgentsWithShareForWorkspace(workspaceId: string): string[] {
  const db = getDb();
  const rows = db.prepare(
    "SELECT agentId FROM sandbox_workspace_shares WHERE workspaceId = ?",
  ).all(...sqlParams(workspaceId)) as Array<{ agentId: string }>;
  return rows.map((r) => r.agentId);
}

export function getShare(agentId: string, workspaceId: string): SandboxWorkspaceShare | null {
  const db = getDb();
  const row = db.prepare(
    "SELECT agentId, workspaceId, sharedAt, sharedBy, mountPath FROM sandbox_workspace_shares WHERE agentId = ? AND workspaceId = ?",
  ).get(...sqlParams(agentId, workspaceId)) as unknown as SandboxWorkspaceShare | undefined;
  return row ?? null;
}

export function insertShare(params: {
  agentId: string;
  workspaceId: string;
  sharedBy: string;
  mountPath: string;
}): SandboxWorkspaceShare {
  const db = getDb();
  const sharedAt = new Date().toISOString();
  db.prepare(
    "INSERT OR REPLACE INTO sandbox_workspace_shares (agentId, workspaceId, sharedAt, sharedBy, mountPath) VALUES (?, ?, ?, ?, ?)",
  ).run(...sqlParams(params.agentId, params.workspaceId, sharedAt, params.sharedBy, params.mountPath));
  return {
    agentId: params.agentId,
    workspaceId: params.workspaceId,
    sharedAt,
    sharedBy: params.sharedBy,
    mountPath: params.mountPath,
  };
}

export function deleteShare(agentId: string, workspaceId: string): boolean {
  const db = getDb();
  const result = db.prepare(
    "DELETE FROM sandbox_workspace_shares WHERE agentId = ? AND workspaceId = ?",
  ).run(...sqlParams(agentId, workspaceId));
  return (result.changes ?? 0) > 0;
}

/** Return the resolved workspace for a share, or null if the workspace has been deleted. */
export async function resolveShareWorkspace(workspaceId: string): Promise<Workspace | null> {
  try {
    return await workspaceGet(workspaceId);
  } catch {
    return null;
  }
}

// ── Mount ops (delegated to CLI) ─────────────────────────────────────

/**
 * Compute the mount path inside a sandbox agent's home for a given workspace.
 * Kept in one place so the CLI, DB, and UI agree on the location.
 */
export function mountPathForShare(sandboxUser: string, workspaceSlug: string): string {
  return `/home/${sandboxUser}/workspaces/${workspaceSlug}`;
}

export interface MountShareParams {
  sandboxUser: string;
  sourcePath: string;
  mountPath: string;
}

/** Ask the sandbox-agent CLI to create a read-only bind-mount for one share. */
export async function mountShare(params: MountShareParams): Promise<void> {
  await execFile("sudo", [
    "-n",
    SANDBOX_AGENT_CLI,
    "bind", "create",
    "--user", params.sandboxUser,
    "--source", params.sourcePath,
    "--mount", params.mountPath,
    "--read-only",
  ], { timeout: 30_000 });
}

/** Ask the CLI to tear down a bind-mount. Idempotent. */
export async function unmountShare(mountPath: string): Promise<void> {
  try {
    await execFile("sudo", [
      "-n",
      SANDBOX_AGENT_CLI,
      "bind", "remove",
      "--mount", mountPath,
    ], { timeout: 15_000 });
  } catch {
    // Best effort. Stale or already-unmounted entries are non-fatal.
  }
}

/**
 * Reconcile mounts against the DB. Called on gateway startup.
 * Current v1 behaviour: re-issue `share mount` for every row. The CLI is
 * idempotent (no-ops if already mounted). A later pass can also detect
 * stale mounts on disk and unmount them.
 */
export async function reconcileMountsOnStartup(
  logger: { info: (m: string) => void; warn: (m: string) => void },
): Promise<void> {
  const db = getDb();
  const rows = db.prepare(
    "SELECT agentId, workspaceId, mountPath FROM sandbox_workspace_shares",
  ).all() as Array<{ agentId: string; workspaceId: string; mountPath: string }>;

  if (rows.length === 0) return;

  // Group by agent so we only look up each agent's sandbox user once.
  const byAgent = new Map<string, Array<{ workspaceId: string; mountPath: string }>>();
  for (const row of rows) {
    if (!byAgent.has(row.agentId)) byAgent.set(row.agentId, []);
    byAgent.get(row.agentId)!.push({ workspaceId: row.workspaceId, mountPath: row.mountPath });
  }

  for (const [agentId, shares] of byAgent) {
    // We don't know the sandbox user here without reading openclaw.json;
    // the CLI `share mount` accepts a --mount path and bind-mounts to it.
    // The mount path already encodes the user, so we pass through.
    for (const share of shares) {
      const ws = await resolveShareWorkspace(share.workspaceId);
      if (!ws || !ws.localPath) {
        logger.warn(
          `sandbox-workspaces: skipping reconcile for agent=${agentId} workspace=${share.workspaceId} (workspace missing)`,
        );
        continue;
      }
      try {
        // Derive sandbox user from mount path: /home/<user>/workspaces/<slug>
        const match = /^\/home\/([^/]+)\/workspaces\//.exec(share.mountPath);
        const sandboxUser = match?.[1];
        if (!sandboxUser) {
          logger.warn(
            `sandbox-workspaces: invalid mountPath ${share.mountPath} for agent=${agentId}`,
          );
          continue;
        }
        await mountShare({
          sandboxUser,
          sourcePath: ws.localPath,
          mountPath: share.mountPath,
        });
      } catch (err) {
        logger.warn(
          `sandbox-workspaces: reconcile failed for agent=${agentId} workspace=${share.workspaceId}: ${String(err)}`,
        );
      }
    }
  }
  logger.info(`sandbox-workspaces: reconciled ${rows.length} share mount(s)`);
}
