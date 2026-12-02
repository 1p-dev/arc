/**
 * Process-global gateway shutdown flag shared between the gateway run-loop
 * (`SIGTERM`/`SIGINT` stop path) and the host-app supervisor.
 *
 * Kept in a zero-dependency leaf keyed by `Symbol.for` so it crosses module
 * graphs without pulling the supervisor into `run-loop.ts` or breaking tests
 * that mock `host-app/supervisor.js`.
 */

const GATEWAY_SHUTTING_DOWN_KEY = Symbol.for("player-one.host-app.gateway-shutting-down");

export function markHostAppsGatewayShuttingDown(): void {
  (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTTING_DOWN_KEY] = true;
}

export function isHostAppsGatewayShuttingDown(): boolean {
  return (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTTING_DOWN_KEY] === true;
}

export function resetHostAppsGatewayShuttingDownForTests(): void {
  delete (globalThis as Record<PropertyKey, unknown>)[GATEWAY_SHUTTING_DOWN_KEY];
}
