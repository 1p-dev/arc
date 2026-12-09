import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { deliverSystemSessionInput } from "../../agents/session-input/system-delivery.js";
import { readBrowserResourceDiagnosticsWithRuntime } from "../../browser/resource-diagnostics-runtime.js";
import { loadConfig } from "../../config/config.js";
import {
  clearCpuTestOverride,
  getCpuTestOverrideStatus,
  setCpuTestOverride,
} from "../../infra/resource-cpu-test-override.js";
import {
  DISK_TEST_OVERRIDE_MOUNT_PATH,
  clearDiskTestOverride,
  getDiskTestOverrideStatus,
  setDiskTestOverride,
} from "../../infra/resource-disk-test-override.js";
import { getExecMemoryReservationDiagnostics } from "../../infra/resource-exec-budget.js";
import { getResourceGovernorStatus } from "../../infra/resource-governor.js";
import {
  getDiskSafeguardStatus,
  getResourceMonitorSnapshot,
  isResourceSnapshotStale,
  requestResourceDiskRefresh,
} from "../../infra/resource-monitor.js";
import { clearSafeMode, getSafeModeStatus } from "../../infra/resource-safe-mode.js";
import {
  pressureStateForLevel,
  queryResourceEvents,
  queryResourceSamples,
  RESOLUTION_MINUTE,
  RESOLUTION_RAW,
  RESOLUTION_TEN_MINUTES,
} from "../../infra/resource-store.js";
import { buildAgentMainSessionKey } from "../../routing/session-key.js";
import { countActiveAgents } from "../active-session-runs.js";
import {
  isPlatformCallerClient,
  redactExecReservationsForPlatformCaller,
  redactResourceEventForPlatformCaller,
  redactResourceSnapshotForPlatformCaller,
} from "../platform-caller.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// system.resources.* (#138): cached status/history for the Manage -> System
// page plus explicit operator controls. Status/history/events are READ scoped;
// safe-mode and Development Testing mutations are ADMIN scoped.

const VALID_RESOLUTIONS = new Set([RESOLUTION_RAW, RESOLUTION_MINUTE, RESOLUTION_TEN_MINUTES]);

function formatGb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

function readTimeRange(params: Record<string, unknown>): { fromMs: number; toMs: number } | null {
  const fromMs = typeof params.fromMs === "number" && Number.isFinite(params.fromMs) ? params.fromMs : null;
  const toMs = typeof params.toMs === "number" && Number.isFinite(params.toMs) ? params.toMs : Date.now();
  if (fromMs === null || fromMs < 0 || toMs < fromMs) {
    return null;
  }
  return { fromMs, toMs };
}

export const systemResourcesHandlers: GatewayRequestHandlers = {
  "system.resources.status": async ({ params, respond, context, client }) => {
    if (params.refresh === true) {
      await requestResourceDiskRefresh();
    }
    const rawSnapshot = getResourceMonitorSnapshot();
    const isSoftware = isPlatformCallerClient(client);
    const snapshot = isSoftware ? redactResourceSnapshotForPlatformCaller(rawSnapshot) : rawSnapshot;
    const browser = await readBrowserResourceDiagnosticsWithRuntime();
    const rawExecReservations = getExecMemoryReservationDiagnostics();
    const execReservations = isSoftware
      ? redactExecReservationsForPlatformCaller(rawExecReservations)
      : rawExecReservations;
    respond(
      true,
      {
        available: snapshot !== null,
        stale: isResourceSnapshotStale(snapshot),
        snapshot,
        browser: browser.payload,
        agentsRunning: countActiveAgents(context.chatAbortControllers),
        // Additive (#138 Phase 3): the load governor's posture for the UI
        // badge; older UIs ignore unknown fields.
        governor: getResourceGovernorStatus(),
        // Additive (#138 Phase 4): OOM-aware boot state.
        safeMode: getSafeModeStatus(),
        diskSafeguard: getDiskSafeguardStatus(),
        diskTestOverride: getDiskTestOverrideStatus(),
        // Operator-read diagnostic for protected exec admission. Reservation
        // records intentionally exclude command text, environment and credentials.
        execReservations,
      },
      undefined,
    );
  },
  /**
   * "Clean up storage" on the Resources page. The operator is asking their
   * agent to do the work, so this starts a turn rather than deleting anything
   * itself: the runtime never removes a user's files on a button press, and
   * the allowlist that decides what is reclaimable lives in the
   * `storage-cleanup` skill where the operator can read it.
   *
   * It lands as a typed system entry, not a synthesised user turn. A fake user
   * turn would be indistinguishable from something the operator typed, which
   * matters when the resulting turn deletes files.
   */
  "system.resources.cleanup.request": async ({ params, respond }) => {
    const cfg = loadConfig();
    const agentId =
      typeof params.agentId === "string" && params.agentId.trim() ? params.agentId.trim() : resolveDefaultAgentId(cfg);
    const sessionKey =
      typeof params.sessionKey === "string" && params.sessionKey.trim()
        ? params.sessionKey.trim()
        : buildAgentMainSessionKey({ agentId });
    // Refresh first: the operator is acting on what the page showed them, and
    // the breakdown is only re-measured every half hour when disks are healthy.
    await requestResourceDiskRefresh();
    const snapshot = getResourceMonitorSnapshot();
    const disk = snapshot?.disk;
    const mountLines = (disk?.mounts ?? [])
      .map((mount) => {
        const usedPct = Math.round(((mount.totalBytes - mount.freeBytes) / Math.max(1, mount.totalBytes)) * 100);
        return `${mount.label}: ${usedPct}% used, ${formatGb(mount.freeBytes)} free of ${formatGb(mount.totalBytes)}`;
      })
      .join("; ");
    const truncated = (disk?.attribution ?? []).filter((entry) => entry.truncated);
    const truncatedNote = truncated.length
      ? ` The storage scan could not finish ${truncated.map((entry) => entry.label).join(", ")}, so those are larger than the page shows and part of "System" belongs to them.`
      : "";
    const text = [
      "The operator pressed Clean up storage on the Resources page and is waiting in this chat.",
      mountLines ? `Disks: ${mountLines}.${truncatedNote}` : `Disk readings are unavailable.${truncatedNote}`,
      "Load the `storage-cleanup` skill and follow it exactly. Reclaim only what its allowlist names, check every path before removing it, and ask before anything else.",
    ].join("\n\n");
    // Second-resolution key: a double-press inside the same second is the
    // operator's impatience, not a second job. Pressing again a minute later
    // after a cleanup IS a new request, so the key must not be time-free.
    const bucket = Math.floor(Date.now() / 1000);
    const result = await deliverSystemSessionInput({
      sessionKey,
      idempotencyKey: `storage-cleanup:${sessionKey}:${bucket}`,
      input: {
        kind: "system",
        type: "storage-cleanup-requested",
        text,
        data: { source: "resources-page", agentId },
      },
    });
    respond(
      true,
      { delivered: true, agentId, sessionKey, deliveryId: result.deliveryId, status: result.status },
      undefined,
    );
  },
  // #138 Phase 4: operator release for a safe-mode hold or breaker lock.
  // ADMIN scope (listed explicitly in method-scopes.ts — unlisted methods
  // default to WRITE, a known trap).
  "system.resources.safeMode.clear": ({ params, respond }) => {
    const by = typeof params.by === "string" && params.by.trim() ? params.by.trim() : "operator";
    const result = clearSafeMode({ by });
    respond(true, { cleared: result.cleared, safeMode: getSafeModeStatus() }, undefined);
  },
  // Development Testing controls. These are ADMIN-scoped and remain hidden
  // unless the UI's existing Development mode is enabled. The injected mount
  // joins real statfs samples, so a healthy simulation cannot hide a genuinely
  // full real mount.
  "system.resources.diskTestOverride.set": async ({ params, respond }) => {
    const freePercent = params.freePercent;
    if (typeof freePercent !== "number" || !Number.isFinite(freePercent) || freePercent < 0 || freePercent > 100) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid freePercent: expected a finite number from 0 to 100"),
      );
      return;
    }
    await setDiskTestOverride(freePercent);
    await requestResourceDiskRefresh();
    respond(
      true,
      {
        diskTestOverride: getDiskTestOverrideStatus(),
        diskSafeguard: getDiskSafeguardStatus(),
        snapshot: getResourceMonitorSnapshot(),
      },
      undefined,
    );
  },
  // CPU throttling injection (#432). Same ADMIN scope and Development-mode
  // gating as the disk pair. The injected value joins the real reading with
  // max(), so a simulation cannot hide genuine throttling. Escalation is not
  // instant by design: the tracker needs its sustain window (45s of coverage,
  // 60s trailing mean) before the state moves, exactly as it would in a real
  // storm -- poll system.resources.status rather than expecting one response
  // to show the new posture.
  "system.resources.cpuTestOverride.set": async ({ params, respond }) => {
    const throttledPercent = params.throttledPercent;
    if (
      typeof throttledPercent !== "number" ||
      !Number.isFinite(throttledPercent) ||
      throttledPercent < 0 ||
      throttledPercent > 100
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid throttledPercent: expected a finite number from 0 to 100"),
      );
      return;
    }
    await setCpuTestOverride(throttledPercent);
    respond(
      true,
      {
        cpuTestOverride: getCpuTestOverrideStatus(),
        snapshot: getResourceMonitorSnapshot(),
      },
      undefined,
    );
  },
  "system.resources.cpuTestOverride.clear": async ({ respond }) => {
    await clearCpuTestOverride();
    respond(
      true,
      {
        cpuTestOverride: getCpuTestOverrideStatus(),
        snapshot: getResourceMonitorSnapshot(),
      },
      undefined,
    );
  },
  "system.resources.diskTestOverride.clear": async ({ respond }) => {
    const safeguard = getDiskSafeguardStatus();
    const holdForSafeguardRecovery = safeguard.triggerMounts.some(
      (mount) => mount.path === DISK_TEST_OVERRIDE_MOUNT_PATH,
    );
    await clearDiskTestOverride({ holdForSafeguardRecovery });
    // Consume the standard two-reading recovery rule immediately. A genuinely
    // low real mount remains in both samples and therefore keeps the latch on.
    await requestResourceDiskRefresh();
    await requestResourceDiskRefresh();
    respond(
      true,
      {
        diskTestOverride: getDiskTestOverrideStatus(),
        diskSafeguard: getDiskSafeguardStatus(),
        snapshot: getResourceMonitorSnapshot(),
      },
      undefined,
    );
  },
  "system.resources.history": ({ params, respond }) => {
    const range = readTimeRange(params);
    if (!range) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid system.resources.history params: fromMs (number) required, toMs >= fromMs",
        ),
      );
      return;
    }
    const resolution =
      typeof params.resolution === "number" && Number.isFinite(params.resolution)
        ? params.resolution
        : RESOLUTION_MINUTE;
    if (!VALID_RESOLUTIONS.has(resolution)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid resolution: use 0 (raw), 60 (minute) or 600 (ten minutes)"),
      );
      return;
    }
    const limit =
      typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.floor(params.limit) : undefined;
    const samples = queryResourceSamples({ ...range, resolution, limit }).map((row) => ({
      ...row,
      state: pressureStateForLevel(row.stateLevel),
    }));
    respond(true, { resolution, samples }, undefined);
  },
  "system.resources.events": ({ params, respond, client }) => {
    const range = readTimeRange(params);
    if (!range) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid system.resources.events params: fromMs (number) required, toMs >= fromMs",
        ),
      );
      return;
    }
    const limit =
      typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.floor(params.limit) : undefined;
    const rawEvents = queryResourceEvents({ ...range, limit });
    const events = isPlatformCallerClient(client)
      ? rawEvents.map((row) => redactResourceEventForPlatformCaller(row))
      : rawEvents;
    respond(true, { events }, undefined);
  },
};
