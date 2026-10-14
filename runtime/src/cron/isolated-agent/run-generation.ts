import { sessionIndexGetSessionId, sessionIndexOnStart } from "../../chat-catalog/session-index.js";
import { loadSessionMetaPoint } from "../../sessions/session-files.js";
import { lineageFromEntry } from "../../sessions/session-lineage.js";

/**
 * Name a cron run's session in the catalogue as the run starts (#863).
 *
 * An isolated job gets a fresh session on every run. Cron runs start in the
 * embedded runner, not the `agent` door, so no `session_start` and no turn-start
 * write told the catalogue: the row kept naming the PREVIOUS run's session
 * until the new run's model replied and the `llm_output` self-heal rewrote it.
 * For that whole first turn, Trash, delete and transcript reads that trust the
 * catalogue acted on the old session. Written the way #835, #839 and #861 write
 * it, behind the same guard: only a session the store still names for that
 * key, so a later run or a reset is never overwritten by this one. A row that
 * already names the session is left alone. Best effort; the self-heal remains.
 */
export function recordCronRunGeneration(params: {
  sessionKeys: readonly string[];
  agentId: string;
  sessionId: string;
  playerOneSessionVersion?: number;
  onError: (error: unknown) => void;
}): void {
  for (const sessionKey of new Set(params.sessionKeys)) {
    try {
      if (sessionIndexGetSessionId(sessionKey) === params.sessionId) {
        continue;
      }
      const current = loadSessionMetaPoint(sessionKey, params.agentId);
      if (current?.sessionId !== params.sessionId) {
        continue;
      }
      sessionIndexOnStart({
        sessionKey,
        sessionId: params.sessionId,
        agentId: params.agentId,
        playerOneSessionVersion: params.playerOneSessionVersion,
        lineage: lineageFromEntry(sessionKey, current),
      });
    } catch (error) {
      params.onError(error);
    }
  }
}
