/**
 * What a seat on a machine is called in the lock pool: a shared claim on the
 * resource `machine:<name>` (private-repo/1p/plans/machines/PLAN.md,
 * "Seats"; Frank, 2026-11-11: "a seat is a claim"). The `machines` registry
 * and tool name their seats with it, and the API keys page reads it back from
 * the machine seat keys an older build made (`seat-keys/view.ts`), so the
 * prefix has one owner here.
 */

export const MACHINE_SEAT_RESOURCE_PREFIX = "machine:";

/** The lock resource of a seat on `machineName`. */
export function machineSeatResource(machineName: string): string {
  return `${MACHINE_SEAT_RESOURCE_PREFIX}${machineName}`;
}

/** The machine a seat resource names, or undefined when the resource is not a seat (or names no machine). */
export function machineNameOfSeat(resource: string): string | undefined {
  if (!resource.startsWith(MACHINE_SEAT_RESOURCE_PREFIX)) {
    return undefined;
  }
  const name = resource.slice(MACHINE_SEAT_RESOURCE_PREFIX.length);
  return name.trim() ? name : undefined;
}
