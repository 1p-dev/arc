/**
 * A plugin's run on a new chat key takes the project of the session it acts for.
 *
 * `subagent.run` starts a turn on any key a plugin names. On a key nobody has used, the run made the chat itself, in
 * no project, so it read as the Default Project and paid from that pool even when the plugin was working for a chat in
 * another one. The session a plugin acts for is the one it names as the source of the run
 * (`inputProvenance.sourceSessionKey`): its project is the new chat's, filed before the first turn.
 *
 * Only a chat that has not started is filed: a key that already holds a conversation keeps the project it has. A run
 * that names no calling session is host work and stays where an unfiled session goes, the Default Project. Throws when
 * the calling session's project cannot be read, so the run is refused rather than paid from another pool.
 */
import type { InputProvenance } from "../sessions/input-provenance.js";
import { fileStarterSession } from "../projects/starter-session-project.js";
import { isSessionStarted } from "../sessions/session-project-change.js";

export function filePluginRunSessionInCallerProject(params: {
  sessionKey: string;
  inputProvenance?: Pick<InputProvenance, "sourceSessionKey">;
}): string | undefined {
  const callerSessionKey = params.inputProvenance?.sourceSessionKey?.trim();
  if (!callerSessionKey || callerSessionKey === params.sessionKey.trim()) {
    return undefined;
  }
  if (isSessionStarted(params.sessionKey)) {
    return undefined;
  }
  return fileStarterSession({ sessionKey: params.sessionKey, fromSessionKey: callerSessionKey }).projectId;
}
