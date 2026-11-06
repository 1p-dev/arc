import { configureWorkspaceConnectionRuntime } from "../workspaces/connection-runtime-store.js";
import { createConnectionService, type ConnectionService, type ConnectionServiceDependencies } from "./service.js";
import type { ConnectionRuntime } from "./types.js";

type ConnectionRuntimeLogger = {
  warn(message: string): void;
};

type ConnectionServiceFactory = (dependencies: ConnectionServiceDependencies) => ConnectionService;

/**
 * The session a connection started from the Connections page belongs to. The
 * page reads the outcome itself, so there is no chat to tell and nothing to wake.
 */
export const CONNECTIONS_PAGE_SESSION = "connections:page";

/** The page where a person connects, reconnects and disconnects everything. */
export const CONNECTIONS_PAGE_PATH = "/admin/connections";

let gatewayConnectionRuntime: ConnectionRuntime | undefined;

export function getGatewayConnectionRuntime(): ConnectionRuntime | undefined {
  return gatewayConnectionRuntime;
}

export function clearGatewayConnectionRuntime(expected?: ConnectionRuntime): void {
  if (!expected || gatewayConnectionRuntime === expected) {
    gatewayConnectionRuntime = undefined;
  }
}

export function initializeGatewayConnectionService(input: {
  dependencies: ConnectionServiceDependencies;
  logger?: ConnectionRuntimeLogger;
  createService?: ConnectionServiceFactory;
}): ConnectionService | null {
  clearGatewayConnectionRuntime();
  try {
    const deliver = input.dependencies.deliver;
    const service = (input.createService ?? createConnectionService)({
      ...input.dependencies,
      deliver: async (params) =>
        params.sessionKey === CONNECTIONS_PAGE_SESSION
          ? { deliveryId: CONNECTIONS_PAGE_SESSION, status: "dropped" }
          : await deliver(params),
    });
    gatewayConnectionRuntime = service.runtime;
    // The workspace cloud-drive bridge learns its runtime HERE, at boot, and
    // not from the `workspace.cloudDrive.connect` handler alone. The
    // boot-started workspace-sync daemon asks the bridge for credentials on its
    // first poll, a minute after boot and long before anyone presses Connect,
    // so a store fed only by that handler is empty for the life of a process
    // nobody clicks in (mai, every minute from 2026-08-30 19:58Z). The plugin
    // registered `api.runtime.connections` from `register()` -- a late-binding
    // proxy over the same slot, which is why a boot-time registration worked
    // before the slot was filled; this is the runtime's equivalent, at the one
    // place a gateway connection runtime comes into being. The handler keeps
    // its own configure: the candidate store dedups by identity and this is the
    // same object, so the connect path is unchanged.
    configureWorkspaceConnectionRuntime(service.runtime);
    return service;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      input.logger?.warn(`[connections] service disabled for this gateway process: ${message || "unknown error"}`);
    } catch {
      // Connection setup is fail-open for runtime boot, including logger failures.
    }
    return null;
  }
}
