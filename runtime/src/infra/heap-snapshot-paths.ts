import path from "node:path";
import { resolveStateDir } from "../canon/config-path.js";

/** Directory under `<stateDir>` reserved for operator-only gateway diagnostics. */
export const DIAGNOSTICS_DIRNAME = "diagnostics";

/** Subdirectory under `<stateDir>/diagnostics` holding V8 heap snapshots. */
export const HEAP_SNAPSHOTS_DIRNAME = "heapsnapshots";

/** Default CLI RPC timeout for `debug.heapsnapshot` when `--timeout` is not explicitly passed. */
export const HEAP_SNAPSHOT_CLI_TIMEOUT_MS = 180_000;

/**
 * Operator-only diagnostics directory: `<stateDir>/diagnostics`.
 *
 * Protected from agent file tools (`agent-protected-path.ts`) and from
 * unsandboxed agent `exec` reads unless the operator has granted Process
 * inspection (`exec-process-inspection-detect.ts`).
 */
export function resolveDiagnosticsDir(env: NodeJS.ProcessEnv = process.env, homedir?: () => string): string {
  return path.join(resolveStateDir(env, homedir), DIAGNOSTICS_DIRNAME);
}

/**
 * Persistent, operator-only directory for gateway heap snapshots:
 * `<stateDir>/diagnostics/heapsnapshots`.
 */
export function resolveHeapSnapshotsDir(env: NodeJS.ProcessEnv = process.env, homedir?: () => string): string {
  return path.join(resolveDiagnosticsDir(env, homedir), HEAP_SNAPSHOTS_DIRNAME);
}
