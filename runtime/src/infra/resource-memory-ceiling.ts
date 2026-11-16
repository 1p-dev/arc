/**
 * The effective memory ceiling: one number, computed in one place, for what
 * this instance can actually have.
 *
 * WHO USES IT, this release. Exec admission applies its (unchanged) budget
 * fractions to the ceiling, which closes the agent-reachable path to an
 * eviction and refuses only what the machine cannot hold. The pressure
 * tracker deliberately does NOT: its fraction, the slope escalator, the PSI
 * guard and the governor's posture stay on the nominal cgroup limit, exactly
 * as before, because posture is customer-visible under load (lanes narrow,
 * cron defers) and this ships to every tenant at once. The ceiling is
 * reported instead -- on the snapshot, in the pressure line, in
 * `system.resources.status` and in the history db -- so the switch can be made
 * as one line after a soak with both numbers side by side.
 *
 * Why it exists. Both of those divide by the cgroup limit, and a cgroup limit
 * is a promise the NODE has to keep. On tenant `1a2b3c4e` it could not: the
 * container limit was 6 GiB on a node with 5.77 GiB allocatable, so `elevated`
 * needed 4608 MiB of working set and the kubelet -- which evicts on the node's
 * own available memory, ranking pods by usage above their REQUEST -- always
 * fired first. The pod was evicted while the monitor read 0.40 and said
 * nothing, and the exec budget would have admitted a 2.4 GiB command onto a
 * node with 4.1 GiB free. Neither component was wrong about its arithmetic;
 * both were dividing by a number the machine could not honour.
 *
 * What this changes, and what it deliberately does not:
 *
 * - The numerator is untouched. `workingSetBytes` stays the cgroup's own
 *   unreclaimable usage, current minus file cache and reclaimable slab (#185,
 *   #99); folding node figures into it is exactly the phantom pressure those
 *   fixes cost us.
 * - The thresholds are untouched (.75/.85/.92), and so are the exec fractions
 *   (.4 per command, .5 pool, .25-or-1-GiB reserve, 384 MiB floor). Only the
 *   ceiling the exec policy applies to moves.
 * - Where the node can honour the limit -- which is every ordinary install --
 *   the ceiling IS the limit, to the byte, and every number downstream is
 *   identical to what it was before this module existed.
 *
 * Two invariants make it safe to ship to every instance:
 *
 * 1. The ceiling is never above the limit, so the reported fraction can only
 *    ever RISE. Nothing here can hide pressure that the limit alone would
 *    have shown.
 * 2. The ceiling is never below the current working set plus the reserve, so
 *    exec admission's safe headroom can reach zero but never goes negative,
 *    and a ceiling-derived fraction could reach `elevated` (governor posture
 *    `conserve`) but never `shed` or `halt`. A collapsed or nonsensical node
 *    reading therefore cannot halt an instance, this release or after the
 *    fraction switch.
 *
 * The request is REPORTED, never a divisor. The kubelet ranks eviction
 * candidates by usage over request, so an operator needs to see it -- but a
 * request-derived ceiling would be catastrophic on precisely the tenant that
 * motivated this: it idles at 1536 MiB against a 1536 MiB request, so a
 * ceiling of "request plus a band" would leave the exec budget zero headroom
 * and refuse every command the instance ever ran again. The node bound
 * already carries the eviction risk the request is a proxy for.
 */

import type { PlayerOneConfig } from "../config/config.js";
import type { ContainerMemory, CgroupReader } from "./resource-cgroup.js";
import {
  DEFAULT_EXEC_MIN_RESERVE_MIB,
  DEFAULT_EXEC_RESERVE_FRACTION,
  resolveExecMemoryConfig,
} from "./resource-exec-budget.js";

const MIB = 1024 * 1024;

/**
 * Held back from the node's available memory when deriving the ceiling. The
 * kubelet's own hard eviction threshold is 100Mi by default and 250Mi on the
 * cluster this was measured on; counting memory the kubelet has already
 * promised itself would make the ceiling a number the node cannot give.
 */
export const NODE_AVAILABLE_HEADROOM_MIB = 256;

export type MemoryCeilingBound = "none" | "limit" | "node" | "floor";

export interface MemoryCeilingInput {
  /** cgroup memory limit; null when unlimited or unknown. */
  limitBytes: number | null;
  /** Unreclaimable usage (#185), the same figure the fraction divides. */
  workingSetBytes: number;
  /** Host MemTotal, used only to detect a container-scoped /proc/meminfo. */
  nodeTotalBytes: number | null;
  /** Host MemAvailable; null when unreadable. */
  nodeAvailableBytes: number | null;
  /** The cgroup's memory request where the kernel publishes one. Reported only. */
  requestBytes: number | null;
  /** Reserve policy, defaulted to the exec budget's own (unchanged) numbers. */
  reserveFraction?: number;
  minReserveBytes?: number;
}

export interface MemoryCeiling {
  /** The denominator to use. Null when the cgroup has no limit, as before. */
  ceilingBytes: number | null;
  /** Which input decided it, for the boot log, the notice and the history db. */
  boundBy: MemoryCeilingBound;
  limitBytes: number | null;
  /** What the node could still give us, null when /proc/meminfo was unusable. */
  nodeCeilingBytes: number | null;
  nodeAvailableBytes: number | null;
  nodeTotalBytes: number | null;
  requestBytes: number | null;
  /** Working set above the request: what the kubelet ranks on. Null with no request. */
  overRequestBytes: number | null;
  /** The reserve the floor was built from; null when there is no ceiling. */
  reserveBytes: number | null;
}

function positive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function nonNegative(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * True when /proc/meminfo describes the NODE rather than this container.
 * Under lxcfs, MemTotal is the cgroup limit itself and MemAvailable is limit
 * minus usage; believing that would pull every ceiling just under the limit on
 * every such host, for no node reason at all. The two being the same number is
 * the tell.
 */
function meminfoIsNodeScoped(nodeTotalBytes: number | null, limitBytes: number): boolean {
  return positive(nodeTotalBytes) && Math.abs(nodeTotalBytes - limitBytes) >= MIB;
}

export function resolveMemoryCeiling(input: MemoryCeilingInput): MemoryCeiling {
  const limitBytes = positive(input.limitBytes) ? input.limitBytes : null;
  const workingSetBytes = Math.max(0, input.workingSetBytes);
  const requestBytes = positive(input.requestBytes) ? input.requestBytes : null;
  const overRequestBytes = requestBytes === null ? null : Math.max(0, workingSetBytes - requestBytes);
  const base = {
    limitBytes,
    nodeAvailableBytes: nonNegative(input.nodeAvailableBytes) ? input.nodeAvailableBytes : null,
    nodeTotalBytes: positive(input.nodeTotalBytes) ? input.nodeTotalBytes : null,
    requestBytes,
    overRequestBytes,
  };
  if (limitBytes === null) {
    // No limit, no denominator -- the tracker's own no-limit path, unchanged.
    // A host with no cgroup limit gains no new pressure from this module.
    return { ...base, ceilingBytes: null, boundBy: "none", nodeCeilingBytes: null, reserveBytes: null };
  }

  const nodeUsable =
    base.nodeAvailableBytes !== null &&
    base.nodeAvailableBytes >= 0 &&
    meminfoIsNodeScoped(base.nodeTotalBytes, limitBytes);
  // Anchored on the working set, not on `current`, because MemAvailable
  // already counts this cgroup's own reclaimable file cache as available:
  // adding `current` would count that cache twice.
  const nodeCeilingBytes = nodeUsable
    ? workingSetBytes + Math.max(0, (base.nodeAvailableBytes ?? 0) - NODE_AVAILABLE_HEADROOM_MIB * MIB)
    : null;

  const rawBytes = nodeCeilingBytes === null ? limitBytes : Math.min(limitBytes, nodeCeilingBytes);
  const reserveBytes = Math.max(
    positive(input.minReserveBytes) ? input.minReserveBytes : DEFAULT_EXEC_MIN_RESERVE_MIB * MIB,
    rawBytes * (positive(input.reserveFraction) ? input.reserveFraction : DEFAULT_EXEC_RESERVE_FRACTION),
  );
  const floorBytes = workingSetBytes + reserveBytes;
  const ceilingBytes = Math.min(limitBytes, Math.max(rawBytes, floorBytes));
  const boundBy: MemoryCeilingBound = ceilingBytes >= limitBytes ? "limit" : ceilingBytes > rawBytes ? "floor" : "node";
  return { ...base, ceilingBytes, boundBy, nodeCeilingBytes, reserveBytes };
}

function mib(bytes: number | null): string {
  return bytes === null ? "unknown" : `${Math.round(bytes / MIB)} MiB`;
}

/**
 * One line naming every input, so the boot log and the history event answer
 * "which number bound this instance" without anyone having to re-derive it.
 */
export function describeMemoryCeiling(ceiling: MemoryCeiling): string {
  if (ceiling.ceilingBytes === null) {
    return "memory ceiling: no limit (cgroup reports no memory limit; pressure is measured by the sampler's other arms only)";
  }
  const parts = [
    `ceiling ${mib(ceiling.ceilingBytes)}`,
    `bound by ${ceiling.boundBy}`,
    `limit ${mib(ceiling.limitBytes)}`,
    `node total ${mib(ceiling.nodeTotalBytes)}`,
    `node available ${mib(ceiling.nodeAvailableBytes)}`,
    `request ${mib(ceiling.requestBytes)}`,
    `reserve ${mib(ceiling.reserveBytes)}`,
  ];
  return `memory ceiling: ${parts.join(", ")}`;
}

/**
 * The one call both consumers make: the monitor's tick and exec admission.
 * Keeping the reader access here is what stops the two drifting apart.
 */
export function resolveMemoryCeilingFor(params: {
  reader: Pick<CgroupReader, "readMemoryEnvelope">;
  memory: Pick<ContainerMemory, "limitBytes" | "workingSetBytes">;
  cfg?: PlayerOneConfig;
}): MemoryCeiling {
  const envelope = params.reader.readMemoryEnvelope();
  const exec = resolveExecMemoryConfig(params.cfg);
  return resolveMemoryCeiling({
    limitBytes: params.memory.limitBytes,
    workingSetBytes: params.memory.workingSetBytes,
    nodeTotalBytes: envelope?.nodeTotalBytes ?? null,
    nodeAvailableBytes: envelope?.nodeAvailableBytes ?? null,
    requestBytes: envelope?.requestBytes ?? null,
    reserveFraction: exec.reserveFraction,
    minReserveBytes: exec.minReserveMiB * MIB,
  });
}
