import { isSessionInArcTree } from "../../sessions/arc-team-store.js";

/**
 * Whether a harness session is in an arc, for the line its first prompt may
 * carry (`harness-mcp.ts`). The session tree and the catalogue it is read from
 * are heavy to load, and no harness turn after the first needs them, so the
 * manager loads this on that first prompt only (`manager.types.ts`).
 */
export function isHarnessInArc(sessionKey: string): boolean {
  return isSessionInArcTree(sessionKey);
}
