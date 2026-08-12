import { readBrowserResourceDiagnosticsWithRuntime } from "../../browser/resource-diagnostics-runtime.js";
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
import { countActiveAgents } from "../active-session-runs.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// system.resources.* (#138): cached status/history for the Manage -> System
// page plus explicit operator controls. Status/history/events are READ scoped;
// safe-mode and Development Testing mutations are ADMIN scoped.

const VALID_RESOLUTIONS = new Set([RESOLUTION_RAW, RESOLUTION_MINUTE, RESOLUTION_TEN_MINUTES]);

function readTimeRange(params: Record<string, unknown>): { fromMs: number; toMs: number } | null {
  const fromMs =
    typeof params.fromMs === "number" && Number.isFinite(params.fromMs) ? params.fromMs : null;
  const toMs =
    typeof params.toMs === "number" && Number.isFinite(params.toMs) ? params.toMs : Date.now();
  if (fromMs === null || fromMs < 0 || toMs < fromMs) {
    return null;
  }
  return { fromMs, toMs };
}

export const systemResourcesHandlers: GatewayRequestHandlers = {
  "system.resources.status": async ({ params, respond, context }) => {
    if (params.refresh === true) {
      await requestResourceDiskRefresh();
    }
    const snapshot = getResourceMonitorSnapshot();
    const browser = await readBrowserResourceDiagnosticsWithRuntime();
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
        execReservations: getExecMemoryReservationDiagnostics(),
      },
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
    if (
      typeof freePercent !== "number" ||
      !Number.isFinite(freePercent) ||
      freePercent < 0 ||
      freePercent > 100
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid freePercent: expected a finite number from 0 to 100",
        ),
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
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "invalid resolution: use 0 (raw), 60 (minute) or 600 (ten minutes)",
        ),
      );
      return;
    }
    const limit =
      typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.floor(params.limit)
        : undefined;
    const samples = queryResourceSamples({ ...range, resolution, limit }).map((row) => ({
      ...row,
      state: pressureStateForLevel(row.stateLevel),
    }));
    respond(true, { resolution, samples }, undefined);
  },
  "system.resources.events": ({ params, respond }) => {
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
      typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.floor(params.limit)
        : undefined;
    respond(true, { events: queryResourceEvents({ ...range, limit }) }, undefined);
  },
};
