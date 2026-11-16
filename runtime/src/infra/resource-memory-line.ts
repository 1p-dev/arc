/**
 * The one memory sentence every pressure notice is built from, so the
 * transcript card and the operator-channel message cannot drift apart.
 *
 * It carries four things, and only when each is true and known:
 *
 * - the working set against the container limit, with the percentage the
 *   pressure state was decided on. Unchanged, and deliberately first: this is
 *   the number every existing card, alert and operator habit is built around;
 * - the effective ceiling when it is BELOW that limit, and which input bound
 *   it. An operator comparing the figure against the plan they pay for has to
 *   be told that the machine, not the plan, is what bounds the instance today,
 *   and that command admission is already working to the smaller number;
 * - the reclaimable file cache sitting on top (#185 honesty, unchanged);
 * - Player One's own V8 heap against its cap once it is near it. The heap cap is
 *   `--max-old-space-size=2400` on every tenant whatever the container size,
 *   so it, not the container, is the line the process actually dies on; a
 *   memory sentence that reads healthy while the heap is nearly full is the
 *   documented way an operator is misled.
 */

import type { ResourceSnapshot } from "./resource-monitor.js";

const MIB = 1024 * 1024;

/** Heap usage from which the cap is worth naming beside the container figure. */
export const HEAP_NEAR_CAP_FRACTION = 0.7;

function mib(bytes: number | null | undefined): string {
  return typeof bytes === "number" && Number.isFinite(bytes) ? `${Math.round(bytes / MIB)} MiB` : "unknown";
}

function positive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function formatMemoryPressureLine(snapshot: Pick<ResourceSnapshot, "memory" | "gateway">): string {
  const memory = snapshot.memory;
  const ceilingBytes = positive(memory.ceilingBytes) ? memory.ceilingBytes : null;
  const limitBytes = positive(memory.limitBytes) ? memory.limitBytes : null;
  const pct = typeof memory.fraction === "number" ? ` (${Math.round(memory.fraction * 100)}%)` : "";
  // Only when the ceiling is genuinely tighter than the limit: on every
  // install whose machine can honour the limit this whole clause is absent and
  // the sentence is the one that shipped before the ceiling existed. The
  // percentage above stays the limit's, because that is what the pressure
  // state was decided on; saying so here is what keeps the two numbers from
  // reading as a contradiction.
  const boundNote =
    ceilingBytes !== null && limitBytes !== null && ceilingBytes < limitBytes
      ? `; the machine can honour only ${mib(ceilingBytes)} of that today, which is what command admission is working to`
      : "";
  const requestBytes = positive(memory.requestBytes) ? memory.requestBytes : null;
  const overRequest = requestBytes === null ? 0 : memory.workingSetBytes - requestBytes;
  const requestNote =
    requestBytes !== null && overRequest > 0
      ? `; ${mib(overRequest)} above the ${mib(requestBytes)} guaranteed to this instance, which is what a host sheds first`
      : "";
  const cacheParts = [
    positive(memory.fileBytes) ? `${mib(memory.fileBytes)} reclaimable file cache` : null,
    positive(memory.slabReclaimableBytes) ? `${mib(memory.slabReclaimableBytes)} reclaimable kernel cache` : null,
  ].filter((part): part is string => part !== null);
  const cacheNote = cacheParts.length > 0 ? `, plus ${cacheParts.join(" and ")}` : "";
  const gateway = snapshot.gateway;
  const heapNote =
    gateway &&
    positive(gateway.heapLimitBytes) &&
    gateway.heapUsedBytes >= gateway.heapLimitBytes * HEAP_NEAR_CAP_FRACTION
      ? `; Player One's own heap is ${mib(gateway.heapUsedBytes)} of its ${mib(gateway.heapLimitBytes)} cap, which is the ceiling the process itself dies at`
      : "";
  return `${mib(memory.workingSetBytes)} of ${mib(limitBytes)}${pct}${cacheNote}${boundNote}${requestNote}${heapNote}`;
}
