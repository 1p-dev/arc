/**
 * Storing one suggestion, with the caps shared fairly between chats.
 *
 * One chat may record `SUGGESTIONS_PER_SESSION_MAX` in its life. The agent
 * holds at most `SUGGESTIONS_PENDING_PER_AGENT_MAX` the owner has not marked.
 * With only those two, one visitor opening twenty chats filled the agent's
 * whole queue and every later visitor was refused until the owner caught up
 * (review of the jail floor trim, 2026-10-20, note 4).
 *
 * SO A FULL QUEUE MAKES ROOM FROM THE BIGGEST SHARE. When it is full, the new
 * row is taken by removing the oldest unreviewed row of the chat holding the
 * most, but only when that chat holds more than this chat would after the
 * insert; otherwise the insert is refused. A chat can therefore only displace
 * chats with a bigger share than its own, never one with the same or less:
 * a flood of busy chats gives way to a visitor with one note, a visitor with
 * one note never pushes out another with one, and the queue settles towards
 * equal shares. A note pushed out is deleted and counted per agent
 * (`sandbox_suggestion_displacements`), and the owner's view says how many. What it cannot tell apart is one person behind many chats with
 * one note each, which is the same shape as many people; that queue stays full
 * until the owner reviews, and the owner's view says so.
 *
 * ONE TRANSACTION, taken first, so two chats racing for the last place cannot
 * both have it and an eviction never happens without its insert.
 */
import { randomUUID } from "node:crypto";
import { runPlayerOneDbWrite } from "../../../player-one-db/database.js";
import {
  SANDBOX_SUGGESTION_DISPLACEMENTS_TABLE,
  SANDBOX_SUGGESTIONS_TABLE,
  suggestionsDatabase,
  SUGGESTIONS_PENDING_PER_AGENT_MAX,
  SUGGESTIONS_PER_SESSION_MAX,
  type SuggestionKind,
} from "./store.js";

export type RecordSuggestionResult =
  | { ok: true; id: string; displaced: boolean }
  | { ok: false; reason: "session_limit_reached" | "agent_limit_reached" };

const T = SANDBOX_SUGGESTIONS_TABLE;

/**
 * Store one suggestion from a tool call, unless a cap refuses it. The caller
 * has validated the kind, the topic and the text's length; the table refuses
 * any of them otherwise.
 */
export async function recordSandboxSuggestion(params: {
  agentId: string;
  sessionKey: string | null;
  kind: SuggestionKind;
  topic: string;
  text: string;
  nowMs: number;
}): Promise<RecordSuggestionResult> {
  const { agentId, sessionKey } = params;
  const id = randomUUID();
  // The table in place before the write slot: its first-use DDL is a write of
  // its own and must not sit inside a run the slot may retry.
  const db = suggestionsDatabase();
  return await runPlayerOneDbWrite((): RecordSuggestionResult => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const count = (sql: string, ...args: Array<string | null>): number =>
        Number((db.prepare(sql).get(...args) as { n: number }).n);
      const chatLifetime = count(
        `SELECT COUNT(*) AS n FROM ${T} WHERE agent_id = ? AND session_key IS ? AND source = 'tool'`,
        agentId,
        sessionKey,
      );
      if (chatLifetime >= SUGGESTIONS_PER_SESSION_MAX) {
        db.exec("ROLLBACK");
        return { ok: false, reason: "session_limit_reached" };
      }
      const pending = count(
        `SELECT COUNT(*) AS n FROM ${T} WHERE agent_id = ? AND source = 'tool' AND status = 'new'`,
        agentId,
      );
      let displaced = false;
      if (pending >= SUGGESTIONS_PENDING_PER_AGENT_MAX) {
        const ownPending = count(
          `SELECT COUNT(*) AS n FROM ${T} WHERE agent_id = ? AND session_key IS ? AND source = 'tool' AND status = 'new'`,
          agentId,
          sessionKey,
        );
        const biggest = db
          .prepare(
            `SELECT session_key, COUNT(*) AS n FROM ${T}
              WHERE agent_id = ? AND source = 'tool' AND status = 'new'
              GROUP BY session_key ORDER BY n DESC, MIN(created_at) ASC LIMIT 1`,
          )
          .get(agentId) as { session_key: string | null; n: number } | undefined;
        if (!biggest || Number(biggest.n) <= ownPending + 1) {
          db.exec("ROLLBACK");
          return { ok: false, reason: "agent_limit_reached" };
        }
        db.prepare(
          `DELETE FROM ${T} WHERE id = (
             SELECT id FROM ${T}
              WHERE agent_id = ? AND session_key IS ? AND source = 'tool' AND status = 'new'
              ORDER BY created_at ASC, id ASC LIMIT 1)`,
        ).run(agentId, biggest.session_key);
        db.prepare(
          `INSERT INTO ${SANDBOX_SUGGESTION_DISPLACEMENTS_TABLE} (agent_id, count, last_at) VALUES (?, 1, ?)
           ON CONFLICT(agent_id) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
        ).run(agentId, params.nowMs);
        displaced = true;
      }
      db.prepare(
        `INSERT INTO ${T} (id, agent_id, session_key, kind, topic, text, source, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'tool', 'new', ?)`,
      ).run(id, agentId, sessionKey, params.kind, params.topic, params.text, params.nowMs);
      db.exec("COMMIT");
      return { ok: true, id, displaced };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
