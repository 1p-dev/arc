// Public restart helpers for plugins that ask the host runtime to restart, or
// need to say whether a restart is already scheduled or deferred, plus the
// runtime's own reload-plan rules so a plugin that just wrote config can tell
// whether that write needs a restart at all (#540, #541).

export { buildGatewayReloadPlan } from "../gateway/config-reload-plan.js";
export type { GatewayReloadPlan } from "../gateway/config-reload-plan.js";
export { getGatewayRestartStatus, scheduleGatewaySigusr1Restart } from "../infra/restart.js";
export type { GatewayRestartStatus, RestartAuditInfo, ScheduledRestart } from "../infra/restart.js";
