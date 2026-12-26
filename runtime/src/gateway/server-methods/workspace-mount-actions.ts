/**
 * The three mount-level runtime methods the workspaces UI drives:
 *
 *   workspace.mount.progress -- live transfer stats for a running sync
 *   workspace.mount.resync   -- an operator-requested full re-baseline
 *   workspace.mount.history  -- recent runs with client-facing status text
 *
 * Moved here from `plugin/src/rpc/workspace-mount-actions.ts` in chunk 08,
 * bodies VERBATIM, alongside the other workspace methods. None of the three
 * needed the plugin runtime, so the whole file crossed.
 *
 * They stayed out of the main workspace module in the plugin to keep two agents
 * off one file, and they stay in their own module here for the same reason: the
 * rclone stats shapes below are theirs alone.
 *
 * Pinned by platform-tests/unit/workspace-mount-progress.test.ts (progress) and
 * platform-tests/unit/workspace-mount-history-rpc.test.ts (history and resync, plus the
 * parameter guard all three share).
 */

import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import { workspaceSyncAll } from "../../workspaces/manager.js";
import { classifySyncError } from "../../workspaces/mounts.js";
import { rcloneChildProgress } from "../../workspaces/rclone-child.js";
import { rcloneRc, refreshSyncOperation } from "../../workspaces/sync.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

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

/**
 * Both ids are bound straight into the ownership lookup below, and
 * better-sqlite3 refuses to bind a missing one with `Provided value cannot be
 * bound to SQLite parameter 2.` -- a driver sentence that names an argument
 * position in a query the caller never saw. Each method's catch then returned
 * it as its own `*_failed` code, and once refusal sentences began reaching CLI
 * callers and plugin subagents that string is what an operator read
 * (verify-43).
 *
 * All three methods take the same pair and all three had the same gap, so the
 * check is theirs jointly. The values are validated and passed through
 * UNTRIMMED: a padded id is a caller's own string and must keep resolving to
 * the same row (or to the same "Cloud folder not found.") as before.
 */
function requireMountTarget(params: unknown, respond: RespondFn): { workspaceId: string; mountId: string } | null {
  const { workspaceId, mountId } = (params ?? {}) as {
    workspaceId?: unknown;
    mountId?: unknown;
  };
  for (const [name, value] of [
    ["workspaceId", workspaceId],
    ["mountId", mountId],
  ] as const) {
    if (typeof value !== "string" || value.trim().length === 0) {
      respond(false, {
        error: "missing_param",
        message: `${name} is required.`,
      });
      return null;
    }
  }
  return { workspaceId: workspaceId as string, mountId: mountId as string };
}

export const workspaceMountActionHandlers: GatewayRequestHandlers = {
  "workspace.mount.progress": async ({ params, respond }) => {
    const target = requireMountTarget(params, respond);
    if (!target) {
      return;
    }
    const { workspaceId, mountId } = target;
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
        .get(mountId) as
        | {
            id: string;
            rcloneJobId?: number;
            startedAt?: string;
            connectionRefId?: string | null;
          }
        | undefined;
      if (!op) {
        respond(true, { running: false });
        return;
      }
      const refreshed = await refreshSyncOperation({ operationId: op.id });
      if (refreshed?.status !== "running") {
        respond(true, { running: false });
        return;
      }
      // In child mode the gateway runs rclone itself and reads its JSON log, so
      // the counters are in this process -- including for the configless Drive
      // path, where the daemon could never see them.
      const child = rcloneChildProgress(op.id);
      if (child) {
        respond(true, {
          running: true,
          operationId: op.id,
          startedAt: op.startedAt,
          liveStatsAvailable: true,
          stats: child.stats
            ? {
                bytes: child.stats.bytes,
                totalBytes: child.stats.totalBytes,
                speed: child.stats.speed,
                eta: child.stats.eta ?? null,
                transfers: child.stats.transfers,
                totalTransfers: child.stats.totalTransfers,
                checks: child.stats.checks,
                totalChecks: child.stats.totalChecks,
                transferring: (child.stats.transferring ?? []).slice(0, 3).map((t) => ({
                  name: t.name,
                  size: t.size,
                  bytes: t.bytes,
                  percentage: t.percentage,
                  speed: t.speed,
                })),
              }
            : null,
        });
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
    } catch {
      // verify-43 removed the missing-id bind error from this catch; what is
      // left is a real fault, and better-sqlite3 and rclone both put paths and
      // driver text in `error.message`. The code carries the meaning.
      respond(false, { error: "mount_progress_failed", message: "Failed to read sync progress." });
    }
  },
  "workspace.mount.history": async ({ params, respond }) => {
    const target = requireMountTarget(params, respond);
    if (!target) {
      return;
    }
    const { workspaceId, mountId } = target;
    const { limit } = params as { limit?: number };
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
            Number.isFinite(startedMs) && Number.isFinite(completedMs)
              ? Math.max(0, completedMs - startedMs)
              : undefined,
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
    } catch {
      respond(false, { error: "mount_history_failed", message: "Failed to read sync history." });
    }
  },
  "workspace.mount.resync": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may resync workspace mounts." });
      return;
    }
    const target = requireMountTarget(params, respond);
    if (!target) {
      return;
    }
    const { workspaceId, mountId } = target;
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
    } catch {
      respond(false, { error: "mount_resync_failed", message: "Failed to start resync." });
    }
  },
};
