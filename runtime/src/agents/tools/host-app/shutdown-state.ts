/**
 * Process-global gateway shutdown flag and teardown hooks shared between the
 * gateway run-loop / server-close path and the host-app supervisor.
 *
 * Kept in a zero-dependency leaf keyed by `Symbol.for` so it crosses module
 * graphs without pulling the supervisor into `run-loop.ts` or breaking tests
 * that mock `host-app/supervisor.js` or enforce the CLI eager-graph guard.
 */

const GATEWAY_SHUTTING_DOWN_KEY = Symbol.for("player-one.host-app.gateway-shutting-down");
const GATEWAY_SHUTDOWN_HANDLERS_KEY = Symbol.for("player-one.host-app.gateway-shutdown-handlers");

export interface HostAppsShutdownOptions {
  graceMs?: number;
  killGraceMs?: number;
}

export interface HostAppsShutdownHandlers {
  stopAll: (opts?: HostAppsShutdownOptions) => Promise<void>;
  signalAllSync: () => void;
}

export function markHostAppsGatewayShuttingDown(): void {
  (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTTING_DOWN_KEY] = true;
}

export function isHostAppsGatewayShuttingDown(): boolean {
  return (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTTING_DOWN_KEY] === true;
}

export function registerHostAppsShutdownHandlers(handlers: HostAppsShutdownHandlers): void {
  (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTDOWN_HANDLERS_KEY] = handlers;
}

export async function stopRegisteredHostAppsForGatewayShutdown(opts?: HostAppsShutdownOptions): Promise<void> {
  markHostAppsGatewayShuttingDown();
  const handlers = (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTDOWN_HANDLERS_KEY] as
    | HostAppsShutdownHandlers
    | undefined;
  if (handlers) {
    await handlers.stopAll(opts);
  }
}

export function signalRegisteredHostAppsForGatewayShutdownSync(): void {
  markHostAppsGatewayShuttingDown();
  const handlers = (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTDOWN_HANDLERS_KEY] as
    | HostAppsShutdownHandlers
    | undefined;
  if (handlers) {
    handlers.signalAllSync();
  }
}

export function resetHostAppsGatewayShuttingDownForTests(): void {
  const g = globalThis as Record<PropertyKey, unknown>;
  delete g[GATEWAY_SHUTTING_DOWN_KEY];
  delete g[GATEWAY_SHUTDOWN_HANDLERS_KEY];
}
