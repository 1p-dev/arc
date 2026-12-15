import { readMachine } from "./store.js";
import { MACHINE_SEAT_PREFIX } from "./types.js";

/**
 * Extracts the machine slug from a `machine:<name>` lock resource, or undefined
 * when the resource does not name a machine seat.
 */
export function machineNameFromSeatResource(resource: string): string | undefined {
  const normalized = resource.trim().toLowerCase();
  if (!normalized.startsWith(MACHINE_SEAT_PREFIX)) {
    return undefined;
  }
  const name = normalized.slice(MACHINE_SEAT_PREFIX.length);
  return name ? name : undefined;
}

/**
 * Resolves the optional per-machine seat ceiling configured on `machines` for a
 * lock resource (`machine:<name>`).
 *
 * Returns `undefined` whenever:
 * - the resource is not a `machine:<name>` seat resource,
 * - the machine has no row or has `seatLimit` unset (`null` — default per D-95190464dc7b),
 * - or `1p.db` is unavailable (fail-open to the caller's own seat claim).
 */
export function resolveMachineSeatLimitForResource(resource: string): number | undefined {
  const machineName = machineNameFromSeatResource(resource);
  if (!machineName) {
    return undefined;
  }
  try {
    const machine = readMachine(machineName);
    return machine && machine.kind !== "damaged" ? machine.seatLimit : undefined;
  } catch {
    return undefined;
  }
}
