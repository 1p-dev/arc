import { getDb } from "easy/plugin-sdk/easy-orchestration-db";
import { workspaceSyncAll } from "easy/plugin-sdk/easy-workspaces";
import { classifySyncError } from "easy/plugin-sdk/easy-workspaces";
import { refreshSyncOperation, rcloneRc } from "easy/plugin-sdk/easy-workspaces";

// Mount-level UI actions owned by the workspaces agent:
//   workspace.mount.progress -- live transfer stats for a mount's running sync
//   workspace.mount.resync   -- operator-requested full re-baseline (bisync --resync)
//   workspace.mount.history  -- recent sync runs with client-facing status text
// Kept out of rpc/workspace.ts to avoid churn on the providers agent's module.

type RcloneTransferring = {
  name?: string;
  size?: number;
  bytes?: number;
  percentage?: number;
  speed?: number;
};

type RcloneGroupStats = {
  bytes?: number;
  totalBytes?: number;
  speed?: number;
  eta?: number | null;
  transfers?: number;
  totalTransfers?: number;
  checks?: number;
  totalChecks?: number;
  transferring?: RcloneTransferring[];
};

export function registerWorkspaceMountActionRpcs(api: any): void {
  api.registerGatewayMethod("workspace.mount.progress", async ({ params, respond }: any) => {
    const { workspaceId, mountId } = params as { workspaceId: string; mountId: string };
    try {
      const db = getDb();
      // Scope to the caller's workspace -- sync_operations has no workspaceId
      // column, so without this check any client could read live progress
      // (including transferring file names) for another workspace's mount.
      const mount = db
        .prepare("SELECT id FROM workspace_mount_points WHERE id = ? AND workspaceId = ?")
        .get(mountId, workspaceId);
      if (!mount) {
        respond(false, { error: "mount_point_not_found", message: "Cloud folder not found." });
        return;
      }
      const op = db
        .prepare(
          `SELECT so.id, so.rcloneJobId, so.startedAt, wr.connectionRefId
           FROM sync_operations so
           LEFT JOIN workspace_remotes wr ON wr.id = so.remoteId
           WHERE so.mountId = ? AND so.status = 'running'
           ORDER BY so.startedAt DESC LIMIT 1`,
        )
        .get(mountId) as {
          id: string;
          rcloneJobId?: number;
          startedAt?: string;
          connectionRefId?: string | null;
        } | undefined;
      if (!op) {
        respond(true, { running: false });
        return;
      }
      const refreshed = await refreshSyncOperation({ operationId: op.id });
      if (refreshed?.status !== "running") {
        respond(true, { running: false });
        return;
      }
      // Workspace-backed Drive commands run in a configless child process.
      // The daemon owns the outer job but cannot see the child's counters, so
      // its group stats remain zero even while files are arriving.
      const liveStatsAvailable = !op.connectionRefId;
      let stats: RcloneGroupStats | null = null;
      if (liveStatsAvailable && (op.rcloneJobId || op.rcloneJobId === 0)) {
        try {
          const raw = await rcloneRc<RcloneGroupStats>("core/stats", { group: `job/${op.rcloneJobId}` });
          stats = {
            bytes: raw.bytes,
            totalBytes: raw.totalBytes,
            speed: raw.speed,
            eta: raw.eta ?? null,
            transfers: raw.transfers,
            totalTransfers: raw.totalTransfers,
            checks: raw.checks,
            totalChecks: raw.totalChecks,
            // The live "log": names of files currently on the wire (cap 3).
            transferring: (raw.transferring ?? []).slice(0, 3).map((t) => ({
              name: t.name,
              size: t.size,
              bytes: t.bytes,
              percentage: t.percentage,
              speed: t.speed,
            })),
          };
        } catch {
          // Stats group may not exist yet (job just submitted) or already
          // expired -- the operation row alone still means "running".
        }
      }
      respond(true, {
        running: true,
        operationId: op.id,
        startedAt: op.startedAt,
        liveStatsAvailable,
        stats,
      });
    } catch (error) {
      respond(false, { error: "mount_progress_failed", message: error instanceof Error ? error.message : "Failed to read sync progress." });
    }
  });

  api.registerGatewayMethod("workspace.mount.history", async ({ params, respond }: any) => {
    const { workspaceId, mountId, limit } = params as { workspaceId: string; mountId: string; limit?: number };
    try {
      const db = getDb();
      const mount = db
        .prepare("SELECT id FROM workspace_mount_points WHERE id = ? AND workspaceId = ?")
        .get(mountId, workspaceId);
      if (!mount) {
        respond(false, { error: "mount_point_not_found", message: "Cloud folder not found." });
        return;
      }
      const cappedLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
      const rows = db
        .prepare(
          "SELECT id, status, startedAt, completedAt, error, bytesTransferred, resync FROM sync_operations WHERE mountId = ? ORDER BY startedAt DESC LIMIT ?",
        )
        .all(mountId, cappedLimit) as Array<Record<string, unknown>>;
      const runs = rows.map((row) => {
        const classified = classifySyncError((row.error as string) || undefined);
        const startedMs = Date.parse(row.startedAt as string);
        const completedMs = row.completedAt ? Date.parse(row.completedAt as string) : NaN;
        return {
          id: row.id as string,
          status: row.status as string,
          startedAt: row.startedAt as string,
          completedAt: (row.completedAt as string) || undefined,
          durationMs:
            Number.isFinite(startedMs) && Number.isFinite(completedMs) ? Math.max(0, completedMs - startedMs) : undefined,
          bytesTransferred: typeof row.bytesTransferred === "number" ? row.bytesTransferred : undefined,
          friendlyError: classified?.message,
          errorKind: classified?.kind,
          detail: classified?.detail,
          // A re-baseline deletes nothing, so this pass propagated no deletion
          // however successful it looks (#492).
          resync: row.resync === 1 || row.resync === true,
        };
      });
      respond(true, { runs });
    } catch (error) {
      respond(false, { error: "mount_history_failed", message: error instanceof Error ? error.message : "Failed to read sync history." });
    }
  });

  api.registerGatewayMethod("workspace.mount.resync", async ({ params, respond }: any) => {
    const { workspaceId, mountId } = params as { workspaceId: string; mountId: string };
    try {
      const db = getDb();
      const mount = db
        .prepare("SELECT id FROM workspace_mount_points WHERE id = ? AND workspaceId = ?")
        .get(mountId, workspaceId);
      if (!mount) {
        respond(false, { error: "mount_point_not_found", message: "Cloud folder not found." });
        return;
      }
      // Fire-and-forget: a full re-baseline of a big drive runs for a long
      // time; progress is observable via workspace.mount.progress and the
      // mount's lastSync. The outcome lands in sync_operations either way.
      workspaceSyncAll({ workspaceId, jobId: workspaceId, mountId, forceResync: true }).catch(() => {});
      respond(true, { started: true, mountId });
    } catch (error) {
      respond(false, { error: "mount_resync_failed", message: error instanceof Error ? error.message : "Failed to start resync." });
    }
  });
}
