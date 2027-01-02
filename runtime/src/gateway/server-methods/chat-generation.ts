import { sessionIndexGetSessionId, sessionIndexOnStart } from "../../chat-catalog/session-index.js";
import { loadSessionMetaPoint } from "../../sessions/session-files.js";
import { harnessModeOf } from "../../sessions/session-kind.js";
import { readLeadEntryFromStore } from "../../sessions/session-lineage-stamp.js";
import { lineageFromEntry } from "../../sessions/session-lineage.js";
import { formatForLog } from "../ws-log.js";

/**
 * Name a chat's generation in its catalogue row as a turn starts, when the row
 * does not name one yet.
 *
 * The channel door gets this from `session_start` (`initSessionState`), whose
 * hook writes the session id into the row. This door fires no `session_start`,
 * so a row stayed unbound until the turn's first `llm_output` self-healed it,
 * and for that whole window `trash.move` found the catalogue naming no
 * generation while the session store named one and refused the chat as
 * `trash_chat_session_id_missing`. That was a brand-new chat's first turn
 * (#839), and it was every chat a spawn creates with `sessions.patch` before
 * its first turn here: a helper's row stayed unbound for its first turn, and
 * an ACP child's never healed at all, because its turns run in the harness
 * rather than the embedded runner and fire no `llm_output`, which left it and
 * the chat that spawned it undeletable (#861). Written the way
 * `chat.appendMessage` and a Fast voice call (#835) write it, behind the
 * hook's own guard: only the generation the store still names, so a reset
 * that raced this send is never overwritten by it. A row that already names a
 * generation is left alone. Best effort, as the hook is.
 */
export function recordChatGeneration(params: {
  sessionKey: string;
  agentId: string;
  sessionId?: string;
  playerOneSessionVersion?: number;
  warn: (message: string) => void;
}): void {
  try {
    if (sessionIndexGetSessionId(params.sessionKey)) {
      return;
    }
    const current = loadSessionMetaPoint(params.sessionKey, params.agentId);
    const sessionId = params.sessionId ?? current?.sessionId?.trim();
    if (!sessionId || current?.sessionId !== sessionId) {
      return;
    }
    const version = typeof current.playerOneSessionVersion === "number" ? current.playerOneSessionVersion : undefined;
    sessionIndexOnStart({
      sessionKey: params.sessionKey,
      sessionId,
      agentId: params.agentId,
      playerOneSessionVersion: params.playerOneSessionVersion ?? version,
      lineage: lineageFromEntry(params.sessionKey, current, readLeadEntryFromStore),
      harnessMode: harnessModeOf(current?.acp?.mode),
    });
  } catch (err) {
    params.warn(`session-index: chat generation not recorded: ${formatForLog(err)}`);
  }
}
