// The orchestration side's read of the runtime's low-disk safeguard.
//
// Ordinary prompt builds call the synchronous status getter the resource
// monitor exposes; no prompt turn performs statfs or any other filesystem
// measurement.
//
// It used to resolve the getter through a cached, feature-detected dynamic
// import of `player-one/plugin-sdk/resource-monitor`, because a plugin could be
// running against an older runtime that did not ship the export. Both halves
// now ship from one commit and one restart, so the only thing that layer could
// do was hide a genuine failure behind "unknown". What survives is the part
// callers actually depend on: a status read that answers null rather than
// throwing, where null means unknown and never healthy.

import type { DiskSafeguardStatus } from "../../infra/resource-disk.js";
import { getDiskSafeguardStatus } from "../../infra/resource-monitor.js";

/**
 * Read the runtime's cached safeguard state. Null means the status could not
 * be read at all, and must be treated as unknown -- never as healthy.
 */
export async function readCachedDiskSafeguardStatus(): Promise<DiskSafeguardStatus | null> {
  try {
    return getDiskSafeguardStatus() ?? null;
  } catch {
    return null;
  }
}
