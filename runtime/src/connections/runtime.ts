import { configureGoogleWorkspaceDriveRuntime } from "../workspaces/google-workspace-drive.js";
import { createConnectionService, type ConnectionService, type ConnectionServiceDependencies } from "./service.js";
import type { ConnectionRuntime } from "./types.js";

type ConnectionRuntimeLogger = {
  warn(message: string): void;
};

type ConnectionServiceFactory = (dependencies: ConnectionServiceDependencies) => ConnectionService;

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
    const service = (input.createService ?? createConnectionService)(input.dependencies);
    gatewayConnectionRuntime = service.runtime;
    // The Google Workspace Drive bridge learns its runtime HERE, at boot, and
    // not from the `workspace.googleDrive.connect` handler alone. The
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
    configureGoogleWorkspaceDriveRuntime(service.runtime);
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
