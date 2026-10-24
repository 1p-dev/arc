import type { ConnectionRuntime } from "../connections/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The connections runtime as the workspace sync path sees it: Drive
 * credentials for Google Drive remotes, short-lived access tokens for Dropbox,
 * OneDrive and Box remotes.
 */
export type WorkspaceConnectionRuntime = Pick<
  ConnectionRuntime,
  "googleWorkspaceDriveCredentials" | "cloudDriveAccessToken"
>;

type Store = {
  candidates: WorkspaceConnectionRuntime[];
  preferred?: WorkspaceConnectionRuntime;
};

const UNAVAILABLE_CONNECTIONS_RUNTIME_MESSAGE =
  "Plugin runtime connections are only available while the gateway is running.";

// The candidates are process-wide, not module-scoped, and there are two
// reasons rather than one. Player One evaluates plugin code in both
// gateway-bound and hook-only contexts, so a later hook-only evaluation must
// not replace the runtime that background rclone sync operations are using;
// and the plugin loader evaluates modules in its own graph, so the store the
// gateway registers into has to be the same one the sync path reads from.
// `connection-runtime-store.plugin-graph-singleton.test.ts` proves both.
const store = resolveGlobalSingleton<Store>(Symbol.for("player-one.workspaces.connection-runtime"), () => ({
  candidates: [],
}));

export function configureWorkspaceConnectionRuntime(runtime: WorkspaceConnectionRuntime): void {
  if (store.candidates.includes(runtime)) {
    return;
  }
  store.candidates.unshift(runtime);
}

export function resetWorkspaceConnectionRuntimeForTests(): void {
  store.candidates = [];
  store.preferred = undefined;
}

function isUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message === UNAVAILABLE_CONNECTIONS_RUNTIME_MESSAGE;
}

/** Call the live connections runtime, skipping candidates that answer as an unavailable facade. */
export async function withWorkspaceConnectionRuntime<T>(
  call: (runtime: WorkspaceConnectionRuntime) => Promise<T>,
): Promise<T> {
  const candidates = [...store.candidates, ...(store.preferred ? [store.preferred] : [])].filter(
    (runtime, index, all) => all.indexOf(runtime) === index,
  );
  if (candidates.length === 0) {
    throw new Error("The connections runtime is unavailable");
  }
  let unavailableError: unknown;
  for (const runtime of candidates) {
    try {
      const result = await call(runtime);
      store.preferred = runtime;
      store.candidates = [runtime];
      return result;
    } catch (error) {
      if (!isUnavailable(error)) {
        store.preferred = runtime;
        throw error;
      }
      unavailableError = error;
      store.candidates = store.candidates.filter((candidate) => candidate !== runtime);
      if (store.preferred === runtime) {
        store.preferred = undefined;
      }
    }
  }
  throw unavailableError ?? new Error("The connections runtime is unavailable");
}
