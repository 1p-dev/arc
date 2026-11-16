import { CHAT_TRASH_TYPE } from "../trash/types.js";

/**
 * A live catalogue row: not deleted, and its current generation not captured
 * in the Trash. A newer generation at a trashed key (an import) is live.
 *
 * The rule over `session_index`, for a query that reads the table under its
 * own name: the listings and counts in `session-index.ts` and the team reads in
 * `session-team.ts`, so a chat trashed on its own leaves its lead's team in the
 * sidebar and comes back on restore. `isChatGenerationTrashed`
 * (`trash/store.ts`) asks the same of one key and generation, for the runtime's
 * session-group walk.
 */
export const ACTIVE_SESSION_INDEX_WHERE = `session_index.deletedAt IS NULL AND NOT EXISTS (
  SELECT 1 FROM trash_index
   WHERE trash_index.entityType = '${CHAT_TRASH_TYPE}'
     AND trash_index.entityKey = session_index.sessionKey
     AND trash_index.snapshotVersion = 1
     AND json_extract(trash_index.snapshotJson, '$.currentSessionId') = session_index.sessionId
)`;
