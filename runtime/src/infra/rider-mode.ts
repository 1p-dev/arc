/**
 * An Easy Rider computer's access mode, as it reaches the gateway.
 *
 * The connect frame is closed to extra fields (`ConnectParamsSchema`,
 * `additionalProperties: false`) and there is no node metadata method, so the
 * companion reports its mode as a capability alongside `vault.substitute`:
 * `rider.mode:full-access`. That makes the mode a fact `node.list` already
 * carries, with no new wire shape, and `rider.mode.changed` keeps it current
 * while the node stays connected.
 *
 * The mode read here is never a boundary. The local gate on the computer is,
 * and it refuses with `RIDER_MODE_REFUSED` whatever this says; knowing the mode
 * only lets the gateway refuse in the same words without a round trip, and lets
 * the agent see what a computer will accept before it tries.
 *
 * The vocabulary itself -- the modes and the capability prefix -- belongs to
 * `rider-contract.ts`, which the companion's own copy is pinned against. This
 * file is the reading of it.
 */

import { RIDER_MODE_CAP_PREFIX, RIDER_MODES, type RiderMode } from "./rider-contract.js";

export { RIDER_MODE_CAP_PREFIX, RIDER_MODES, type RiderMode };

export const RIDER_FULL_ACCESS: RiderMode = "full-access";

const MODE_LABELS: Record<RiderMode, string> = {
  off: "Off",
  observe: "Observe",
  control: "Control",
  "full-access": "Full access",
};

/** The mode a node declares, or undefined when it declares none. */
export function readRiderModeFromCaps(caps: readonly string[] | undefined): RiderMode | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(RIDER_MODE_CAP_PREFIX)) {
      continue;
    }
    const value = cap.slice(RIDER_MODE_CAP_PREFIX.length).trim().toLowerCase();
    const mode = RIDER_MODES.find((candidate) => candidate === value);
    if (mode) {
      return mode;
    }
  }
  return undefined;
}

/** Replace whatever mode a capability list carries with this one. */
export function withRiderModeCap(caps: readonly string[] | undefined, mode: RiderMode): string[] {
  const rest = (caps ?? []).filter((cap) => typeof cap === "string" && !cap.startsWith(RIDER_MODE_CAP_PREFIX));
  return [...rest, `${RIDER_MODE_CAP_PREFIX}${mode}`];
}

export function riderModeLabel(mode: RiderMode): string {
  return MODE_LABELS[mode];
}

/** The words the companion's own gate uses, so both refusals read the same. */
export function riderModeRefusalMessage(computer: string, mode: RiderMode): string {
  return `Easy Rider on ${computer} is in ${riderModeLabel(mode)}; shell commands need Full access`;
}

export function parseRiderMode(value: unknown): RiderMode | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return RIDER_MODES.find((candidate) => candidate === normalized);
}
