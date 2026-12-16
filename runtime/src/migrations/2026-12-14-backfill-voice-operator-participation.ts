/**
 * One-time repair: backfill `session_operator_last` for existing non-telephony
 * `:voice:` chats that `sidebar_operator_backfill_v1` missed (T-1214).
 *
 * `sidebar_operator_backfill_v1` queried `chat_history_offsets` with
 * `role = 'system'` and read `container.data` for `call-started` entries, but
 * `appendSystemEntry` writes `mode-change` (`call-started`) rows as
 * `role = 'user'` with `provenance.kind = 'internal_system'` and
 * `playerOneSystem.data`. As a result, pure browser/Pipecat voice calls with
 * `remoteLiveVoice.speaker === "operator"` failed closed and got no row in
 * `session_operator_last`.
 *
 * This boot-once migration scans only `agent:%:voice:%` rows missing from
 * `session_operator_last`, verifies both a confirmed non-telephony
 * `call-started` record and a `remoteLiveVoice.speaker === "operator"`
 * line via the shared backfill helper, and inserts the row under the
 * attributed operator (`startedByOperatorId ?? primary`). Telephony,
 * non-operator (`startedByOrigin !== "operator"`), and pre-format calls
 * without a confirmed non-telephony `call-started` marker stay excluded.
 * Defers until `sidebar_operator_backfill_v1` has completed.
 *
 * Idempotent: running twice changes nothing the second time.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  findConfirmedNonTelephonyVoiceTurnSync,
  OPERATOR_BACKFILL_DONE_META_KEY,
} from "../sidebar/operator-participation-backfill.js";
import { resolvePrimaryOwnerOperatorId } from "../sidebar/operator-participation.js";
import type { PlayerOneMigration } from "./types.js";

export const BACKFILL_VOICE_OPERATOR_PARTICIPATION_ID = "2026-12-14-backfill-voice-operator-participation";

type VoiceCandidateRow = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  transcriptPath: string;
};

type BackfillableVoiceHit = {
  operatorId: string;
  sessionKey: string;
  agentId: string;
  projectId: string;
  lastAt: string;
};

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function hasBackfillDoneMarker(db: DatabaseSync): boolean {
  if (!tableExists(db, "player_one_meta")) {
    return false;
  }
  const row = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY) as
    | { value?: unknown }
    | undefined;
  return typeof row?.value === "string" && row.value.trim().length > 0;
}

function requiredTablesExist(db: DatabaseSync): boolean {
  return (
    tableExists(db, "session_index") &&
    tableExists(db, "session_operator_last") &&
    tableExists(db, "chat_history_index") &&
    tableExists(db, "chat_history_offsets")
  );
}

function findBackfillableVoiceHits(
  db: DatabaseSync,
  primaryOperatorId: string,
  limit?: number,
): BackfillableVoiceHit[] {
  if (!requiredTablesExist(db)) {
    return [];
  }
  const candidates = db
    .prepare(
      `SELECT s.sessionKey, s.sessionId, s.agentId, s.projectId, h.transcriptPath
         FROM session_index s
         JOIN chat_history_index h ON h.sessionId = s.sessionId
        WHERE s.deletedAt IS NULL
          AND s.messageCount >= 1
          AND s.sessionKey LIKE 'agent:%:voice:%'
          AND s.sessionKey NOT LIKE 'agent:%:voice:%:%'
          AND NOT EXISTS (
            SELECT 1
              FROM session_operator_last p
             WHERE p.session_key = s.sessionKey
          )
     ORDER BY s.sessionKey ASC`,
    )
    .all() as VoiceCandidateRow[];

  const hits: BackfillableVoiceHit[] = [];
  for (const candidate of candidates) {
    const turn = findConfirmedNonTelephonyVoiceTurnSync({
      db,
      sessionKey: candidate.sessionKey,
      sessionId: candidate.sessionId,
      transcriptPath: candidate.transcriptPath,
    });
    if (turn) {
      hits.push({
        operatorId: turn.operatorId ?? primaryOperatorId,
        sessionKey: candidate.sessionKey,
        agentId: candidate.agentId,
        projectId: candidate.projectId,
        lastAt: turn.lastAt,
      });
      if (limit !== undefined && hits.length >= limit) {
        return hits;
      }
    }
  }
  return hits;
}

export function createBackfillVoiceOperatorParticipationMigration(): PlayerOneMigration {
  return {
    id: BACKFILL_VOICE_OPERATOR_PARTICIPATION_ID,
    introducedIn: "4.0.69",
    kind: "boot-once",
    deferral: ({ db }) => {
      if (!tableExists(db, "session_operator_last")) {
        return "waits for session_operator_last table before backfilling voice operator participation";
      }
      if (!hasBackfillDoneMarker(db)) {
        return `waits for ${OPERATOR_BACKFILL_DONE_META_KEY} before backfilling missed non-telephony voice chats`;
      }
      return undefined;
    },
    run: ({ db, log }) => {
      if (!requiredTablesExist(db)) {
        return;
      }
      const operatorId = resolvePrimaryOwnerOperatorId(db);
      const hits = findBackfillableVoiceHits(db, operatorId);
      if (hits.length === 0) {
        return;
      }
      const upsert = db.prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(operator_id, session_key) DO UPDATE SET
           last_at = CASE
             WHEN excluded.last_at > session_operator_last.last_at THEN excluded.last_at
             ELSE session_operator_last.last_at
           END,
           project_id = excluded.project_id,
           agent_id = excluded.agent_id`,
      );
      for (const hit of hits) {
        upsert.run(hit.operatorId, hit.sessionKey, hit.lastAt, hit.projectId, hit.agentId);
      }
      log.info(`backfill voice operator participation: recorded ${hits.length} non-telephony voice session(s)`);
    },
    verify: ({ db }) => {
      // `verify` runs before `deferral` in the migration runner; never adopt while
      // the prerequisite backfill has not finished.
      if (!tableExists(db, "session_operator_last") || !hasBackfillDoneMarker(db)) {
        return false;
      }
      if (!requiredTablesExist(db)) {
        return true;
      }
      const operatorId = resolvePrimaryOwnerOperatorId(db);
      return findBackfillableVoiceHits(db, operatorId, 1).length === 0;
    },
  };
}

export const migration: PlayerOneMigration = createBackfillVoiceOperatorParticipationMigration();
