import type { GoogleWorkspaceConnectionAdapterDependencies } from "./google-workspace.js";
import { createConnectionService, type ConnectionService } from "./service.js";
import type { ConnectionRuntime } from "./types.js";

type ConnectionRuntimeLogger = {
  warn(message: string): void;
};

type ConnectionServiceFactory = (
  dependencies: GoogleWorkspaceConnectionAdapterDependencies,
) => ConnectionService;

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
  dependencies: GoogleWorkspaceConnectionAdapterDependencies;
  logger?: ConnectionRuntimeLogger;
  createService?: ConnectionServiceFactory;
}): ConnectionService | null {
  clearGatewayConnectionRuntime();
  try {
    const service = (input.createService ?? createConnectionService)(input.dependencies);
    gatewayConnectionRuntime = service.runtime;
    return service;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      input.logger?.warn(
        `[connections] service disabled for this gateway process: ${message || "unknown error"}`,
      );
    } catch {
      // Connection setup is fail-open for gateway boot, including logger failures.
    }
    return null;
  }
}
