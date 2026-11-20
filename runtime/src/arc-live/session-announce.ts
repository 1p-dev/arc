import type { SessionEntry } from "../config/sessions/types.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { emitArcChanged } from "./events.js";

/**
 * Whether a session's run starting or ending is news to a page showing an arc
 * live: the session is in a tree, by its own row. It has a manager above it,
 * sessions below it, a division or a role, or a teammate start made it. A
 * plain chat with nothing above or below it, and the internal passthrough
 * runs, are in no tree, so their every turn does not reach every operator
 * page. Read from the row the caller already holds; nothing is loaded.
 */
export function isSessionInATree(
  entry: Pick<
    SessionEntry,
    | "arcTeam"
    | "arcTeamsLed"
    | "role"
    | "childSessionKeys"
    | "reportsTo"
    | "spawnedBy"
    | "parentSessionKey"
    | "spawnDepth"
    | "rootSessionKey"
  >,
  teammate: boolean,
): boolean {
  return (
    teammate ||
    Boolean(entry.arcTeam) ||
    Boolean(entry.arcTeamsLed?.length) ||
    Boolean(entry.role) ||
    Boolean(entry.childSessionKeys?.length) ||
    leadKeyOf(entry) !== null
  );
}

/** Announce a run's start or end for a session in a tree (`isSessionInATree`). */
export function announceSessionRun(params: { sessionKey: string; entry: SessionEntry; teammate: boolean }): void {
  if (isSessionInATree(params.entry, params.teammate)) {
    emitArcChanged({ what: "session", sessionKey: params.sessionKey, reason: "run" });
  }
}
