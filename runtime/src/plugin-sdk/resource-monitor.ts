// Resource monitor boundary (#138) for plugins that react to container
// memory pressure without importing src internals. The monitor samples the
// cgroup envelope in-process; plugins read the latest snapshot and subscribe
// to episode-deduped alert actions (notify tiers, open-chat, recovered).
// State lives on a globalThis singleton, so this subpath entry shares it with
// the gateway chunks. Fail-open contract: a missing or stale snapshot means
// "unknown", never "healthy"; subscriber errors are isolated by the emitter.

export {
  getDiskSafeguardStatus,
  getResourceMonitorSnapshot,
  isDiskSafeguardActive,
  isResourceAlertingEnabled,
  isResourceSnapshotStale,
  onDiskSafeguardChange,
  onResourcePressureAlert,
  requestResourceDiskRefresh,
  type DiskSafeguardChangeEvent,
  type ResourcePressureAlertEvent,
  type ResourceSnapshot,
} from "../infra/resource-monitor.js";
export type { AlertAction, AlertTier } from "../infra/resource-alerts.js";
export type { PressureState } from "../infra/resource-pressure.js";
// Load governor (#138 Phase 3): posture reads and admission checks for
// plugin choke points (orchestrator claims/resumes, worker spawn pacing).
// Same globalThis singleton as the gateway; decisions fail open when the
// governor is not running or the snapshot is stale.
export {
  checkGovernor,
  getGovernorPosture,
  getResourceGovernorStatus,
  onGovernorPostureChange,
  type GovernorChoke,
  type GovernorCheckContext,
  type GovernorGateDecision,
  type GovernorMode,
  type GovernorPosture,
  type GovernorPostureChangeEvent,
  type GovernorStatus,
} from "../infra/resource-governor.js";
// Turn budget (#223): the orchestrator's auto-recovery reads this. Background
// turn dispatch held by a hold (operator pause, critical disk) idles workers
// that look exactly like dead ones to the 15-minute stuck-task reaper, so the
// reaper must stand down for the same reason it does at shed/halt.
// Feature-detect at runtime: older gateways ship this subpath without it.
export {
  getTurnBudgetSnapshot,
  type TurnBudgetSnapshot,
  type TurnHold,
  type TurnWaiterInfo,
} from "../process/turn-budget.js";
// OOM safe mode (#138 Phase 4): read surface for plugins (operator paging at
// boot, job-card annotations). Enforcement flows through checkGovernor's
// posture floor — no plugin changes needed for the holds themselves.
export {
  getSafeModeStatus,
  isSafeModeActive,
  onSafeModeChange,
  type SafeModeCause,
  type SafeModeStatus,
} from "../infra/resource-safe-mode.js";
// Disk-space awareness (#138 Phase 5): a SEPARATE alert subscription from the
// memory one — old plugins format every ResourcePressureAlertEvent with
// memory wording, so disk alerts ride an export they never import.
// Feature-detect at runtime: older gateways ship this subpath without it.
export { onResourceDiskAlert, type ResourceDiskAlertEvent } from "../infra/resource-monitor.js";
export type {
  DiskMountSample,
  DiskSafeguardStatus,
  DiskSnapshot,
  DiskUsageEntry,
} from "../infra/resource-disk.js";
