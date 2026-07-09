// Resource monitor boundary (#138) for plugins that react to container
// memory pressure without importing src internals. The monitor samples the
// cgroup envelope in-process; plugins read the latest snapshot and subscribe
// to episode-deduped alert actions (notify tiers, open-chat, recovered).
// State lives on a globalThis singleton, so this subpath entry shares it with
// the gateway chunks. Fail-open contract: a missing or stale snapshot means
// "unknown", never "healthy"; subscriber errors are isolated by the emitter.

export {
  getResourceMonitorSnapshot,
  isResourceAlertingEnabled,
  isResourceSnapshotStale,
  onResourcePressureAlert,
  type ResourcePressureAlertEvent,
  type ResourceSnapshot,
} from "../infra/resource-monitor.js";
export type { AlertAction, AlertTier } from "../infra/resource-alerts.js";
export type { PressureState } from "../infra/resource-pressure.js";
