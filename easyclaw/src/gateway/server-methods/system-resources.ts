import { getResourceGovernorStatus } from "../../infra/resource-governor.js";
import {
  getResourceMonitorSnapshot,
  isResourceSnapshotStale,
} from "../../infra/resource-monitor.js";
import {
  pressureStateForLevel,
  queryResourceEvents,
  queryResourceSamples,
  RESOLUTION_MINUTE,
  RESOLUTION_RAW,
  RESOLUTION_TEN_MINUTES,
} from "../../infra/resource-store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// system.resources.* (#138): read-only surface for the resource monitor.
// Backs the Manage -> System page (live snapshot + history graphs + event
// annotations). All three methods are READ scope (see method-scopes.ts).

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
  "system.resources.status": ({ respond }) => {
    const snapshot = getResourceMonitorSnapshot();
    respond(
      true,
      {
        available: snapshot !== null,
        stale: isResourceSnapshotStale(snapshot),
        snapshot,
        // Additive (#138 Phase 3): the load governor's posture for the UI
        // badge; older UIs ignore unknown fields.
        governor: getResourceGovernorStatus(),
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
