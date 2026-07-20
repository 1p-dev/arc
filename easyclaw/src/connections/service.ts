import { createGoogleWorkspaceConnectionAdapter } from "./google-workspace.js";
import type { GoogleWorkspaceConnectionAdapterDependencies } from "./google-workspace.js";
import type {
  ConnectionAdapter,
  ConnectionOAuthCallbackInput,
  ConnectionOAuthCallbackResult,
  ConnectionRuntime,
} from "./types.js";

export type ConnectionService = ReturnType<typeof createConnectionService>;

function adapterName(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(normalized)) {
    throw new Error("connection adapter is invalid");
  }
  return normalized;
}

export function createConnectionService(
  dependencies: GoogleWorkspaceConnectionAdapterDependencies,
) {
  const adapters = new Map<string, ConnectionAdapter>();
  const register = (adapter: ConnectionAdapter): void => {
    const id = adapterName(adapter.id);
    if (adapters.has(id)) throw new Error(`connection adapter already registered: ${id}`);
    adapters.set(id, adapter);
  };
  const googleWorkspace = createGoogleWorkspaceConnectionAdapter(dependencies);
  register(googleWorkspace);

  const get = (id: string): ConnectionAdapter => {
    const normalized = adapterName(id);
    const adapter = adapters.get(normalized);
    if (!adapter) throw new Error(`unsupported connection adapter: ${normalized}`);
    return adapter;
  };

  const runtime: ConnectionRuntime = {
    requirements: async (params) => await get(params.adapter).requirements(params.options),
    start: async (params) =>
      await get(params.adapter).start({
        credentialRef: params.credentialRef,
        options: params.options,
        caller: params.caller,
      }),
    status: async (params) =>
      await get(params.adapter).status({
        connectionId: params.connectionId,
        credentialRef: params.credentialRef,
        caller: params.caller,
      }),
    disconnect: async (params) =>
      await get(params.adapter).disconnect({
        credentialRef: params.credentialRef,
        caller: params.caller,
      }),
    googleWorkspaceDriveReadiness: async (params) =>
      await googleWorkspace.driveReadiness(params),
    googleWorkspaceDriveCredentials: async (params) =>
      await googleWorkspace.driveCredentials(params),
  };

  return {
    runtime,
    hasAdapter(id: string): boolean {
      try {
        return adapters.has(adapterName(id));
      } catch {
        return false;
      }
    },
    async oauthCallback(
      adapter: string,
      input: ConnectionOAuthCallbackInput,
    ): Promise<ConnectionOAuthCallbackResult> {
      return await get(adapter).oauthCallback(input);
    },
  };
}
