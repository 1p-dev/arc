/**
 * Sandbox workspace sharing -- pure ACCESS GRANTS (DB rows), no mounts.
 *
 * A "share" is one row in `sandbox_workspace_shares`: it grants a sandboxed
 * agent read access to a named workspace, served entirely HOST-SIDE by the
 * sandbox KB proxy tools (`sandbox_search_get_file` lists/reads granted
 * files; see ../knowledge/sandbox-memory-search.ts). Nothing is materialised on
 * disk: no bind mounts, no symlinks, no ACL copies. Revocation is dropping
 * the row.
 *
 * HISTORY (2026-07-03): shares used to also bind-mount the workspace into
 * the agent's uid home (`mount --bind -o ro` via the sandbox-agent CLI).
 * That transport was retired: bind mounts need CAP_SYS_ADMIN, which k8s
 * tenant pods don't have -- the mount failed on EVERY tenant, forever, and
 * boot reconcile re-failed it invisibly each roll. Even where it worked
 * (bare-metal), the jail's fs-bridge never whitelisted the mount path, so
 * `read`/`sandbox_search` couldn't see it anyway. Rows written by old builds
 * simply START WORKING as grants under the proxy tools -- no migration; the
 * legacy `mountPath` column is ignored (kept in the schema so old rows load).
 */
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { Workspace } from "../orchestration/types.js";
import { workspaceGet } from "./manager.js";

export interface SandboxWorkspaceShare {
  agentId: string;
  workspaceId: string;
  sharedAt: string;
  sharedBy: string;
}

// ── DB ops ───────────────────────────────────────────────────────────

export function listSharesForAgent(agentId: string): SandboxWorkspaceShare[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT agentId, workspaceId, sharedAt, sharedBy FROM sandbox_workspace_shares WHERE agentId = ? ORDER BY sharedAt",
    )
    .all(...sqlParams(agentId)) as unknown as SandboxWorkspaceShare[];
  return rows;
}

export function listAgentsWithShareForWorkspace(workspaceId: string): string[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT agentId FROM sandbox_workspace_shares WHERE workspaceId = ?")
    .all(...sqlParams(workspaceId)) as Array<{ agentId: string }>;
  return rows.map((r) => r.agentId);
}

export function getShare(agentId: string, workspaceId: string): SandboxWorkspaceShare | null {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT agentId, workspaceId, sharedAt, sharedBy FROM sandbox_workspace_shares WHERE agentId = ? AND workspaceId = ?",
    )
    .get(...sqlParams(agentId, workspaceId)) as unknown as SandboxWorkspaceShare | undefined;
  return row ?? null;
}

export function insertShare(params: { agentId: string; workspaceId: string; sharedBy: string }): SandboxWorkspaceShare {
  const db = getDb();
  const sharedAt = new Date().toISOString();
  // mountPath is a legacy column (NOT NULL DEFAULT ''); new grants leave it
  // empty -- nothing reads it any more.
  db.prepare(
    "INSERT OR REPLACE INTO sandbox_workspace_shares (agentId, workspaceId, sharedAt, sharedBy, mountPath) VALUES (?, ?, ?, ?, '')",
  ).run(...sqlParams(params.agentId, params.workspaceId, sharedAt, params.sharedBy));
  return {
    agentId: params.agentId,
    workspaceId: params.workspaceId,
    sharedAt,
    sharedBy: params.sharedBy,
  };
}

export function deleteShare(agentId: string, workspaceId: string): boolean {
  const db = getDb();
  const result = db
    .prepare("DELETE FROM sandbox_workspace_shares WHERE agentId = ? AND workspaceId = ?")
    .run(...sqlParams(agentId, workspaceId));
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
