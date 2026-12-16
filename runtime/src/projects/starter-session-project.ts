/**
 * File a session that work starts with no chat behind it under the project the work serves, before its first turn.
 *
 * A session with no `session_projects` row reads as the Default Project, so a run started for a project from outside
 * its chat (a dashboard job, a file summary, a phone call) paid from the Default Project's pool, whatever project it
 * served. Once the row is written, the ordinary order (session, agent, project, Default) picks the pool: nothing here
 * chooses one.
 *
 * Three rules, each one a reason a starter must not write the row by hand:
 * - Stamp only when unset. A chat that someone has since moved keeps that decision, and a key reused by a later run
 *   is not filed twice.
 * - Never write the Default Project. "Never filed" and "deliberately filed in Default" are different facts; the first
 *   is what a run with no project is.
 * - Never swallow a fault. A project that cannot be read or does not exist is not "no project": the run must not
 *   start on another pool's accounts, so the error goes to the caller, which refuses the start.
 */
import { DEFAULT_PROJECT_ID, getSessionProjectId, hasSessionProjectAssignment, setSessionProjectId } from "./store.js";

export type FiledStarterSession = {
  /** The project the session is filed in, or undefined when it stays where an unfiled session goes (Default). */
  projectId: string | undefined;
  /** True when this call wrote the row. */
  filed: boolean;
};

/**
 * File `sessionKey` under `projectId`, or under the project `fromSessionKey` is filed in when no project is named.
 * A project of Default, or none, leaves the session unfiled. Throws when the project cannot be read or written.
 */
export function fileStarterSession(params: {
  sessionKey: string;
  projectId?: string;
  /** The session the work is done for: its project is the one the new session takes. */
  fromSessionKey?: string;
}): FiledStarterSession {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { projectId: undefined, filed: false };
  }
  const named = params.projectId?.trim();
  const fromKey = params.fromSessionKey?.trim();
  const projectId = named || (fromKey && fromKey !== sessionKey ? getSessionProjectId(fromKey) : undefined);
  if (!projectId || projectId === DEFAULT_PROJECT_ID) {
    return { projectId: undefined, filed: false };
  }
  if (hasSessionProjectAssignment(sessionKey)) {
    return { projectId: getSessionProjectId(sessionKey), filed: false };
  }
  setSessionProjectId(sessionKey, projectId);
  return { projectId, filed: true };
}
