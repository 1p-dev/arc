import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import type { DomainEvent, DomainEventSink } from "../infra/domain-events/types.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import type { PluginLogger } from "../plugins/types.js";
import { redactGoogleWorkspaceDriveSecrets } from "../workspaces/google-workspace-drive.js";
import { workspaceSyncAll } from "../workspaces/manager.js";

type WorkspaceFileAction = "upload" | "mkdir" | "delete" | "rename" | "move";
type WorkspaceFileOrigin = "user" | "sync" | "system";

type WorkspaceSyncSchedulerConfig = {
  enabled: boolean;
  debounceMs: number;
  maxWaitMs: number;
  followupDebounceMs: number;
  pollIntervalMs: number;
};

type WorkspaceFileEventPayload = {
  action?: string;
  origin?: string;
  path?: string;
};

type WorkspaceSyncEntry = {
  workspaceId: string;
  timer?: ReturnType<typeof setTimeout>;
  pendingSince?: number;
  lastEventAt?: number;
  running: boolean;
  rerunRequested: boolean;
  lastPayloads: WorkspaceFileEventPayload[];
};

const DEFAULT_DEBOUNCE_MS = 5000;
const DEFAULT_MAX_WAIT_MS = 30000;
const DEFAULT_FOLLOWUP_DEBOUNCE_MS = 1000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const TRIGGER_ACTIONS = new Set<WorkspaceFileAction>(["upload", "mkdir", "delete", "rename", "move"]);
const IGNORED_ORIGINS = new Set<WorkspaceFileOrigin>(["sync", "system"]);

function readBooleanEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function readNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveConfig(): WorkspaceSyncSchedulerConfig {
  const debounceMs = readNumberEnv("WORKSPACE_SYNC_DEBOUNCE_MS", DEFAULT_DEBOUNCE_MS);
  return {
    enabled: readBooleanEnv("WORKSPACE_SYNC_EVENTS_ENABLED", false),
    debounceMs,
    maxWaitMs: Math.max(debounceMs, readNumberEnv("WORKSPACE_SYNC_MAX_WAIT_MS", DEFAULT_MAX_WAIT_MS)),
    followupDebounceMs: Math.min(
      debounceMs,
      readNumberEnv("WORKSPACE_SYNC_FOLLOWUP_DEBOUNCE_MS", DEFAULT_FOLLOWUP_DEBOUNCE_MS),
    ),
    pollIntervalMs: readNumberEnv("WORKSPACE_SYNC_POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS),
  };
}

function getMountCount(workspaceId: string): number {
  const db = getDb();
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM workspace_mount_points WHERE workspaceId = ?")
    .get(workspaceId) as Record<string, unknown> | undefined;
  return Number(row?.count ?? 0);
}

function getMountedWorkspaceIds(): string[] {
  const db = getDb();
  const rows = db.prepare("SELECT DISTINCT workspaceId FROM workspace_mount_points").all() as Array<
    Record<string, unknown>
  >;
  return rows.map((r) => r.workspaceId as string);
}

function summarizePayloads(payloads: WorkspaceFileEventPayload[]): string {
  const actions = payloads.map((payload) => payload.action?.trim()).filter((value): value is string => Boolean(value));
  if (actions.length === 0) {
    return "unknown";
  }
  const unique = Array.from(new Set(actions));
  return unique.join(",");
}

function normalizePayload(event: DomainEvent): WorkspaceFileEventPayload {
  const payload = event.payload ?? {};
  return {
    action: typeof payload.action === "string" ? payload.action : undefined,
    origin: typeof payload.origin === "string" ? payload.origin : undefined,
    path: typeof payload.path === "string" ? payload.path : undefined,
  };
}

function shouldTriggerSync(
  event: DomainEvent,
  payload: WorkspaceFileEventPayload,
): payload is WorkspaceFileEventPayload & {
  action: WorkspaceFileAction;
} {
  if (event.type !== "workspace.files.updated" || !event.workspaceId) {
    return false;
  }
  if (!payload.action || !TRIGGER_ACTIONS.has(payload.action as WorkspaceFileAction)) {
    return false;
  }
  if (payload.origin && IGNORED_ORIGINS.has(payload.origin as WorkspaceFileOrigin)) {
    return false;
  }
  return true;
}

export type WorkspaceSyncOutcome = {
  mountId: string;
  status: string;
  error?: string;
};

/**
 * One line per mount that did not sync, in the order the pass returned them.
 *
 * `failed=1` on its own is unactionable: mai carried a mount failing every
 * minute for the life of the process with nothing naming the mount or the
 * reason (2026-09-03). The summary keeps its counts; this is what says WHICH
 * mount and WHY.
 */
function describeUnhealthyMounts(results: readonly WorkspaceSyncOutcome[]): string {
  return results
    .filter((result) => result.status === "failed" || result.status === "skipped")
    .map((result) => {
      const reason = result.error?.trim();
      return `${result.mountId} ${result.status}: ${reason ? redactGoogleWorkspaceDriveSecrets(reason, []) : "no reason recorded"}`;
    })
    .join("; ");
}

/**
 * Report an unhealthy mount ONCE PER CHANGE OF STATE, not once per pass.
 *
 * The poll runs every minute for the life of the process, so a reason logged
 * every pass is a reason nobody reads. A verdict is announced when it differs
 * from the last one for that workspace, and recovery is announced too, so the
 * journal carries the beginning and the end of the trouble and nothing between.
 *
 * The state lives here rather than on the scheduler entry because the entry is
 * dropped the moment a pass goes idle (`cleanupEntryIfIdle`) and would forget
 * the previous verdict before the next poll.
 */
export function createMountHealthReporter(logger?: PluginLogger): {
  report: (workspaceId: string, results: readonly WorkspaceSyncOutcome[]) => void;
} {
  const lastUnhealthySummary = new Map<string, string>();
  return {
    report(workspaceId, results) {
      const summary = describeUnhealthyMounts(results);
      const previous = lastUnhealthySummary.get(workspaceId) ?? "";
      if (summary === previous) {
        return;
      }
      if (summary) {
        lastUnhealthySummary.set(workspaceId, summary);
        logger?.warn?.(`[workspace-sync] mount trouble workspace=${workspaceId} ${summary}`);
        return;
      }
      lastUnhealthySummary.delete(workspaceId);
      logger?.info?.(`[workspace-sync] every mount healthy again workspace=${workspaceId}`);
    },
  };
}

export function createWorkspaceSyncSink(logger?: PluginLogger): DomainEventSink {
  const config = resolveConfig();
  const entries = new Map<string, WorkspaceSyncEntry>();
  const mountHealth = createMountHealthReporter(logger);

  function getOrCreateEntry(workspaceId: string): WorkspaceSyncEntry {
    const existing = entries.get(workspaceId);
    if (existing) {
      return existing;
    }
    const created: WorkspaceSyncEntry = {
      workspaceId,
      running: false,
      rerunRequested: false,
      lastPayloads: [],
    };
    entries.set(workspaceId, created);
    return created;
  }

  function clearTimer(entry: WorkspaceSyncEntry): void {
    if (!entry.timer) {
      return;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  function cleanupEntryIfIdle(entry: WorkspaceSyncEntry): void {
    if (entry.running || entry.timer || entry.pendingSince !== undefined) {
      return;
    }
    if (entry.lastPayloads.length > 0 || entry.rerunRequested) {
      return;
    }
    entries.delete(entry.workspaceId);
  }

  function scheduleTimer(entry: WorkspaceSyncEntry, reason: "debounce" | "rerun"): void {
    const now = Date.now();
    if (entry.pendingSince === undefined) {
      entry.pendingSince = now;
    }
    const elapsed = now - entry.pendingSince;
    const delay =
      reason === "rerun"
        ? config.followupDebounceMs
        : elapsed >= config.maxWaitMs
          ? 0
          : Math.min(config.debounceMs, Math.max(0, config.maxWaitMs - elapsed));

    clearTimer(entry);
    entry.timer = setTimeout(() => {
      void runScheduledSync(entry.workspaceId);
    }, delay);

    logger?.info?.(
      `[workspace-sync] scheduled workspace=${entry.workspaceId} reason=${reason} delayMs=${delay} actions=${summarizePayloads(entry.lastPayloads)}`,
    );
  }

  async function runScheduledSync(workspaceId: string): Promise<void> {
    const entry = entries.get(workspaceId);
    if (!entry) {
      return;
    }
    if (entry.running) {
      entry.rerunRequested = true;
      logger?.info?.(`[workspace-sync] sync already running workspace=${workspaceId}; queued follow-up`);
      return;
    }

    clearTimer(entry);
    entry.running = true;
    entry.rerunRequested = false;
    const startedAt = Date.now();
    const payloadSnapshot = [...entry.lastPayloads];
    entry.lastPayloads = [];
    entry.pendingSince = undefined;

    try {
      logger?.info?.(
        `[workspace-sync] starting workspace=${workspaceId} actions=${summarizePayloads(payloadSnapshot)} count=${payloadSnapshot.length}`,
      );
      const results = await workspaceSyncAll({ workspaceId, jobId: workspaceId, scheduled: true });
      const failed = results.filter((result) => result.status === "failed").length;
      const skipped = results.filter((result) => result.status === "skipped").length;
      logger?.info?.(
        `[workspace-sync] completed workspace=${workspaceId} mounts=${results.length} failed=${failed} skipped=${skipped} durationMs=${Date.now() - startedAt}`,
      );
      mountHealth.report(workspaceId, results);
    } catch (error) {
      logger?.warn?.(
        `[workspace-sync] failed workspace=${workspaceId} durationMs=${Date.now() - startedAt} error=${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      entry.running = false;
      if (entry.rerunRequested || entry.lastPayloads.length > 0) {
        entry.rerunRequested = false;
        logger?.info?.(`[workspace-sync] scheduling follow-up workspace=${workspaceId}`);
        scheduleTimer(entry, "rerun");
      } else {
        cleanupEntryIfIdle(entry);
      }
    }
  }

  // Periodic poll: catches changes made on the remote side (e.g. files added
  // directly to Google Drive) that the local FS watcher can't see.
  if (config.enabled && config.pollIntervalMs > 0) {
    // Through the periodic seam. This poll was the standing hypothesis for the
    // 0.3.213 30s block and was disproved by its cadence alone -- it runs once a
    // minute at :40, eight seconds after the block -- so instrumenting it is how
    // that stays disproved on the next reading rather than being re-argued.
    startPeriodicTask({
      name: "workspace-sync-poll",
      intervalMs: config.pollIntervalMs,
      run: () => {
        const workspaceIds = getMountedWorkspaceIds();
        for (const workspaceId of workspaceIds) {
          const entry = getOrCreateEntry(workspaceId);
          if (entry.running) {
            continue;
          }
          logger?.info?.(`[workspace-sync] poll workspace=${workspaceId}`);
          void runScheduledSync(workspaceId);
        }
      },
    });
  }

  return {
    name: "workspace-sync",
    mode: "background",
    handle: async (event) => {
      if (!config.enabled) {
        return;
      }
      const payload = normalizePayload(event);
      if (!shouldTriggerSync(event, payload)) {
        return;
      }
      if (!event.workspaceId) {
        return;
      }

      const workspaceId = event.workspaceId;
      if (getMountCount(workspaceId) === 0) {
        logger?.info?.(`[workspace-sync] skipped workspace=${workspaceId} reason=no-mounts`);
        return;
      }

      const entry = getOrCreateEntry(workspaceId);
      entry.lastEventAt = Date.now();
      entry.lastPayloads.push(payload);
      if (entry.lastPayloads.length > 8) {
        entry.lastPayloads.shift();
      }

      if (entry.running) {
        entry.rerunRequested = true;
        logger?.info?.(`[workspace-sync] marked dirty during active sync workspace=${workspaceId}`);
        return;
      }

      scheduleTimer(entry, "debounce");
    },
  };
}
