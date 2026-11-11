import { SessionStore } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";

/**
 * A session's core team (`SessionEntry.team`): the id of the team in the
 * teams store (`teams/`) the session works in, beside its role
 * (`session-role.ts`). Not Arc's team (`arcTeam`, `arc-team.ts`), and not the
 * lineage a chat's helpers form (`chat-catalog/session-team.ts`). It is read
 * off the row like any other field; `teammate` start reads its starter's
 * (`agents/team-chat/start-team.ts`).
 *
 * Written through the store's partial update, which merges only this field,
 * on the new session's own row.
 */

/** Give a new session the team it works in. False when the store has no row for it. */
export async function writeSessionCoreTeam(params: { sessionKey: string; team: string }): Promise<boolean> {
  const { storePath } = loadSessionEntry(params.sessionKey);
  if (!storePath) {
    return false;
  }
  const written = await SessionStore.update(storePath, params.sessionKey, async () => ({ team: params.team }));
  return written !== null;
}
