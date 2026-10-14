/**
 * Where the orchestration store is: `<stateDir>/jobs/orchestration.db`.
 *
 * The one owner of that fact. It is a leaf on purpose: `agent-protected-path.ts`
 * sits in every agent tool's import graph and needs the path to guard it, not
 * the connection, so the path lives here and the store imports it.
 *
 * Resolved through the state-dir canon, never `os.homedir()`: on a k8s tenant
 * `PLAYER_ONE_STATE_DIR` is `/data/state` and is not `$HOME/.1p`, and
 * deriving the path from the home directory put this database in a different
 * tree from everything else the runtime persists (2026-06-14). The container
 * preflight passes an explicit state dir because it runs before any
 * environment exists; that is the only reason for the option.
 */

import { join } from "node:path";
import { playerOneStatePath } from "../canon/paths.js";

export const ORCHESTRATION_DB_DIRNAME = "jobs";
export const ORCHESTRATION_DB_FILENAME = "orchestration.db";

export function resolveOrchestrationDbPath(options: { stateDir?: string } = {}): string {
  return options.stateDir
    ? join(options.stateDir, ORCHESTRATION_DB_DIRNAME, ORCHESTRATION_DB_FILENAME)
    : playerOneStatePath(ORCHESTRATION_DB_DIRNAME, ORCHESTRATION_DB_FILENAME);
}
