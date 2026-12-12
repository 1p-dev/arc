import { open } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { isSyntheticUserMessage } from "../sessions/operator-engagement.js";
import { resolvePrimaryOwnerOperatorId } from "./operator-participation.js";

const log = createSubsystemLogger("sidebar-backfill");

/** Set once the backfill reaches the end of `session_index`. Never set mid-run. */
export const OPERATOR_BACKFILL_DONE_META_KEY = "sidebar_operator_backfill_v1";
/** Resumable cursor: last processed `sessionKey` (ascending PK order). */
export const OPERATOR_BACKFILL_CURSOR_META_KEY = "sidebar_operator_backfill_v1_cursor";
/** Env opt-out for tests or constrained environments. */
export const SKIP_OPERATOR_BACKFILL_ENV = "PLAYER_ONE_SKIP_OPERATOR_BACKFILL";

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_MAX_USER_OFFSETS_PER_SESSION = 20;
const DEFAULT_BATCH_YIELD_MS = 25;
const MAX_OFFSET_READ_BYTES = 256 * 1024;

type SessionBackfillCandidate = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  transcriptPath: string;
};

type OffsetRow = {
  byteStart: number;
  byteLen: number;
  timestampMs: number | null;
};

/**
 * Legacy pre-provenance text markers that are never human-authored words
 * (system notices, mid-turn teammate relays, and synthetic prompt prefixes).
 */
const LEGACY_NON_HUMAN_PREFIXES: readonly string[] = ["[system]", "[Mid-turn message from agent", "[Job complete]"];

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n");
}

function isLegacyNonHumanText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return true;
  }
  if (isSyntheticUserMessage(trimmed)) {
    return true;
  }
  return LEGACY_NON_HUMAN_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * Surfaces whose pre-provenance user rows (written before `origin` existed)
 * were always the local operator's own chats: dashboard `:aa:`, `:main`, and
 * browser `:voice:`. External channels, groups, A2A and automation keys fail
 * closed unless the transcript line explicitly carries `origin: "operator"`.
 */
function isOperatorDefaultSurfaceKey(sessionKey: string): boolean {
  return sessionKey.includes(":aa:") || sessionKey.includes(":voice:") || sessionKey.endsWith(":main");
}

function isExcludedKeyForBackfill(sessionKey: string): boolean {
  return (
    sessionKey.startsWith("agent:engram:sleep:") ||
    sessionKey.includes(":cron:") ||
    sessionKey.includes(":flowdown:") ||
    sessionKey.includes(":a2a:") ||
    sessionKey.includes(":group:")
  );
}

/**
 * Decide whether one parsed transcript line (whose `chat_history_offsets.role`
 * is `'user'`) is a genuine human-operator turn, and return its ISO timestamp.
 */
export function extractOperatorTurnTimestamp(
  sessionKey: string,
  parsed: unknown,
  fallbackTimestampMs: number | null,
): string | null {
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const nested = record.message;
  const msg = (nested && typeof nested === "object" ? nested : record) as Record<string, unknown>;

  const rawTs = msg.timestamp ?? msg.createdAt ?? record.timestamp ?? record.createdAt ?? fallbackTimestampMs;
  const tsMs = typeof rawTs === "number" ? rawTs : typeof rawTs === "string" && rawTs.trim() ? Date.parse(rawTs) : NaN;
  if (!Number.isFinite(tsMs) || tsMs <= 0) {
    return null;
  }
  const iso = new Date(tsMs).toISOString();

  // Fast-voice / remote live voice user lines carry `remoteLiveVoice.speaker === "operator"`.
  const rlv = (msg.remoteLiveVoice ?? record.remoteLiveVoice) as Record<string, unknown> | undefined;
  if (rlv && typeof rlv === "object" && rlv.speaker === "operator") {
    return iso;
  }

  const prov = (msg.provenance ?? record.provenance) as Record<string, unknown> | undefined;
  if (prov && typeof prov === "object") {
    const kind = typeof prov.kind === "string" ? prov.kind : undefined;
    const origin = typeof prov.origin === "string" ? prov.origin : undefined;
    if (kind === "inter_session" || kind === "internal_system" || kind === "remote_peer") {
      return null;
    }
    if (origin !== undefined && origin !== "operator") {
      return null;
    }
    if (kind === "external_user") {
      if (origin === "operator") {
        return iso;
      }
      // Pre-origin `external_user` line (July–Nov 2026): admit on operator surfaces
      // and non-external-channel chats, fail closed on excluded/channel keys.
      if (!isExcludedKeyForBackfill(sessionKey) && !sessionKey.includes(":direct:")) {
        return iso;
      }
      return null;
    }
    return null;
  }

  // Pre-provenance transcript line: only admit non-synthetic text on operator
  // default surfaces (`:aa:`, `:voice:`, `:main`). Fail closed on channels,
  // subagents, ACP, cron, flowdown, A2A and groups so contacts/agents never leak.
  if (!isOperatorDefaultSurfaceKey(sessionKey)) {
    return null;
  }
  const text = extractMessageText(msg.content);
  if (isLegacyNonHumanText(text)) {
    return null;
  }
  return iso;
}

/**
 * Fast (<20 ms) idempotent seed from clean `session_index.lastExternalUserAt`
 * rows so the "My chats" sidebar is immediately populated on first paint after
 * deploy before the async transcript catch-up finishes.
 */
export function seedOperatorParticipationFromIndex(
  db: DatabaseSync = getPlayerOneDb(),
  operatorId: string = resolvePrimaryOwnerOperatorId(db),
): number {
  const result = db
    .prepare(
      `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
       SELECT ?, sessionKey, lastExternalUserAt, projectId, agentId
         FROM session_index
        WHERE deletedAt IS NULL
          AND lastExternalUserAt IS NOT NULL
          AND length(trim(lastExternalUserAt)) > 0
          AND chatKind IN ('chat', 'helper')
          AND sessionKey NOT LIKE 'agent:engram:sleep:%'
          AND sessionKey NOT LIKE '%:a2a:%'
          AND sessionKey NOT LIKE '%:cron:%'
          AND sessionKey NOT LIKE '%:flowdown:%'
          AND sessionKey NOT LIKE '%:direct:%'
          AND sessionKey NOT LIKE '%:group:%'
       ON CONFLICT(operator_id, session_key) DO UPDATE SET
         last_at = CASE
           WHEN excluded.last_at > session_operator_last.last_at THEN excluded.last_at
           ELSE session_operator_last.last_at
         END,
         project_id = excluded.project_id,
         agent_id = excluded.agent_id`,
    )
    .run(operatorId);
  return Number(result.changes ?? 0);
}

async function findLastOperatorTurnInTranscript(
  candidate: SessionBackfillCandidate,
  offsets: readonly OffsetRow[],
): Promise<string | null> {
  if (offsets.length === 0 || !candidate.transcriptPath) {
    return null;
  }
  let handle;
  try {
    handle = await open(candidate.transcriptPath, "r");
  } catch {
    return null;
  }
  try {
    for (const offset of offsets) {
      if (offset.byteLen <= 0 || offset.byteLen > MAX_OFFSET_READ_BYTES) {
        continue;
      }
      const buffer = Buffer.allocUnsafe(offset.byteLen);
      const { bytesRead } = await handle.read(buffer, 0, offset.byteLen, offset.byteStart);
      if (bytesRead <= 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.toString("utf8", 0, bytesRead));
      } catch {
        continue;
      }
      const iso = extractOperatorTurnTimestamp(candidate.sessionKey, parsed, offset.timestampMs);
      if (iso) {
        return iso;
      }
    }
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export type OperatorBackfillBatchResult = {
  done: boolean;
  scanned: number;
  recorded: number;
  cursor: string | null;
};

/**
 * Process one bounded, idempotent, resumable batch of `session_index` rows.
 *
 * Advances `OPERATOR_BACKFILL_CURSOR_META_KEY` inside the same transaction as
 * the batch's writes, and sets `OPERATOR_BACKFILL_DONE_META_KEY` only after the
 * final batch finishes. Restarting mid-run resumes cleanly from the saved cursor.
 */
export async function runOperatorParticipationBackfillBatch(
  params: {
    db?: DatabaseSync;
    operatorId?: string;
    batchSize?: number;
    maxUserOffsetsPerSession?: number;
  } = {},
): Promise<OperatorBackfillBatchResult> {
  const db = params.db ?? getPlayerOneDb();
  const doneRow = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY) as
    | { value?: unknown }
    | undefined;
  if (typeof doneRow?.value === "string" && doneRow.value.trim().length > 0) {
    return { done: true, scanned: 0, recorded: 0, cursor: null };
  }

  const batchSize = Math.max(1, Math.min(params.batchSize ?? DEFAULT_BATCH_SIZE, 200));
  const maxOffsets = Math.max(
    1,
    Math.min(params.maxUserOffsetsPerSession ?? DEFAULT_MAX_USER_OFFSETS_PER_SESSION, 100),
  );
  const cursorRow = db
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(OPERATOR_BACKFILL_CURSOR_META_KEY) as { value?: unknown } | undefined;
  const cursor = typeof cursorRow?.value === "string" ? cursorRow.value : "";

  // Walks `session_index` in primary-key order (`sessionKey > ?`), never a full scan.
  const candidates = db
    .prepare(
      `SELECT s.sessionKey, s.sessionId, s.agentId, s.projectId, h.transcriptPath
         FROM session_index s
         JOIN chat_history_index h ON h.sessionId = s.sessionId
        WHERE s.deletedAt IS NULL
          AND s.messageCount >= 1
          AND s.sessionKey > ?
     ORDER BY s.sessionKey ASC
        LIMIT ?`,
    )
    .all(cursor, batchSize) as SessionBackfillCandidate[];

  if (candidates.length === 0) {
    const finish = () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(OPERATOR_BACKFILL_DONE_META_KEY, new Date().toISOString());
        db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(OPERATOR_BACKFILL_CURSOR_META_KEY);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    if (params.db) {
      finish();
    } else {
      await runPlayerOneDbWrite(finish);
    }
    return { done: true, scanned: 0, recorded: 0, cursor: null };
  }

  const readOffsetsStmt = db.prepare(
    `SELECT byteStart, byteLen, timestampMs
       FROM chat_history_offsets
      WHERE sessionId = ?
        AND role = 'user'
   ORDER BY seq DESC
      LIMIT ?`,
  );

  const hits: Array<{ sessionKey: string; agentId: string; projectId: string; lastAt: string }> = [];
  for (const candidate of candidates) {
    if (isExcludedKeyForBackfill(candidate.sessionKey)) {
      continue;
    }
    const offsets = readOffsetsStmt.all(candidate.sessionId, maxOffsets) as OffsetRow[];
    const lastAt = await findLastOperatorTurnInTranscript(candidate, offsets);
    if (lastAt) {
      hits.push({
        sessionKey: candidate.sessionKey,
        agentId: candidate.agentId,
        projectId: candidate.projectId,
        lastAt,
      });
    }
  }

  const nextCursor = candidates[candidates.length - 1].sessionKey;
  const reachedEnd = candidates.length < batchSize;

  const commitBatch = () => {
    const operatorId = params.operatorId?.trim() || resolvePrimaryOwnerOperatorId(db);
    db.exec("BEGIN IMMEDIATE");
    try {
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
        upsert.run(operatorId, hit.sessionKey, hit.lastAt, hit.projectId, hit.agentId);
      }
      if (reachedEnd) {
        db.prepare(
          `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(OPERATOR_BACKFILL_DONE_META_KEY, new Date().toISOString());
        db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(OPERATOR_BACKFILL_CURSOR_META_KEY);
      } else {
        db.prepare(
          `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(OPERATOR_BACKFILL_CURSOR_META_KEY, nextCursor);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  if (params.db) {
    commitBatch();
  } else {
    await runPlayerOneDbWrite(commitBatch);
  }

  return {
    done: reachedEnd,
    scanned: candidates.length,
    recorded: hits.length,
    cursor: reachedEnd ? null : nextCursor,
  };
}

let activeBackfillTimer: ReturnType<typeof setTimeout> | null = null;
let activeBackfillStopped = true;

/**
 * Start the one-shot, resumable, off-the-event-loop backfill at gateway boot.
 * Skippable via `PLAYER_ONE_SKIP_OPERATOR_BACKFILL=1` or `{ skip: true }`.
 */
export function startOperatorParticipationBackfill(
  options: {
    skip?: boolean;
    batchSize?: number;
    yieldMs?: number;
  } = {},
): void {
  if (options.skip === true || process.env[SKIP_OPERATOR_BACKFILL_ENV] === "1") {
    return;
  }
  if (!activeBackfillStopped) {
    return;
  }
  try {
    const db = getPlayerOneDb();
    const doneRow = db
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(OPERATOR_BACKFILL_DONE_META_KEY) as { value?: unknown } | undefined;
    if (typeof doneRow?.value === "string" && doneRow.value.trim().length > 0) {
      return;
    }
    // Immediate fast seed from clean `lastExternalUserAt` rows so first paint
    // already shows recent chats before the async transcript catch-up finishes.
    seedOperatorParticipationFromIndex(db);
  } catch (error) {
    log.warn(`operator participation seed failed: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  activeBackfillStopped = false;
  const yieldMs = Math.max(0, options.yieldMs ?? DEFAULT_BATCH_YIELD_MS);
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  let totalScanned = 0;
  let totalRecorded = 0;

  const scheduleNext = () => {
    if (activeBackfillStopped) {
      return;
    }
    activeBackfillTimer = setTimeout(() => {
      activeBackfillTimer = null;
      if (activeBackfillStopped) {
        return;
      }
      void runOperatorParticipationBackfillBatch({ batchSize })
        .then((result) => {
          totalScanned += result.scanned;
          totalRecorded += result.recorded;
          if (result.done) {
            activeBackfillStopped = true;
            log.info(`operator participation backfill complete: scanned=${totalScanned} recorded=${totalRecorded}`);
            return;
          }
          scheduleNext();
        })
        .catch((error: unknown) => {
          activeBackfillStopped = true;
          log.warn(
            `operator participation backfill stopped on error: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }, yieldMs);
    activeBackfillTimer.unref?.();
  };

  scheduleNext();
}

export function stopOperatorParticipationBackfill(): void {
  activeBackfillStopped = true;
  if (activeBackfillTimer) {
    clearTimeout(activeBackfillTimer);
    activeBackfillTimer = null;
  }
}
