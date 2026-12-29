import type { DatabaseSync } from "node:sqlite";
import { resolveExistingSessionTranscriptPath } from "../gateway/session-utils.fs.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import {
  LAST_REPLY_FILL_CURSOR_META_KEY,
  LAST_REPLY_FILL_DONE_META_KEY,
} from "../player-one-db/session-last-reply-schema.js";
import { readLastReplyFromTranscript, type TranscriptLastReply } from "./last-reply-transcript.js";
import { OPERATOR_BACKFILL_DONE_META_KEY } from "./operator-participation-backfill.js";

/**
 * Fills the last reply of chats that were there before it was stored, once, in
 * the background: newest first, and only chats a person has written in.
 *
 * It touches nothing but the two last-reply columns, and only where they are
 * still empty and the chat has not moved on since it was looked at, so it never
 * replaces what a live reply wrote. It keeps its place across restarts.
 */

const log = createSubsystemLogger("sidebar/last-reply-fill");

/** Set once every chat has been looked at. Never set midway. */
/** Where a run stands, as JSON (`FillCursor`). */
export { LAST_REPLY_FILL_CURSOR_META_KEY, LAST_REPLY_FILL_DONE_META_KEY };
/** Env opt-out, for tests or constrained environments. */
export const SKIP_LAST_REPLY_FILL_ENV = "PLAYER_ONE_SKIP_LAST_REPLY_FILL";

const BATCH_SIZE = 25;
const BATCH_YIELD_MS = 25;
/** The fill needs to know who wrote where, so it waits for that sweep, but not forever: the next start tries again. */
const PARTICIPATION_WAIT_MS = 10_000;
const PARTICIPATION_WAIT_TRIES = 180;

/**
 * `startedAt` is when the first run began. A chat written in since then sorts
 * above the place the run has reached, so a resumed run looks at those too.
 */
type FillCursor = { startedAt: string; lastAt: string; sessionKey: string };

type Candidate = { sessionKey: string; agentId: string; lastAt: string };

/** The state a chat was in when its transcript was read. */
type Seen = { sessionId: string; updatedAt: string };

type Found = { sessionKey: string; seen: Seen; reply: TranscriptLastReply };

/** The transcript of a chat, from its session record; undefined when it has none. Tests give their own. */
export type TranscriptPathOf = (chat: { sessionKey: string; agentId: string }) => string | undefined;

const transcriptPathFromStore: TranscriptPathOf = ({ sessionKey, agentId }) => {
  const { entry, storePath } = loadSessionEntry(sessionKey);
  return entry?.sessionId
    ? resolveExistingSessionTranscriptPath(entry.sessionId, storePath, entry.sessionFile, agentId)
    : undefined;
};

function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" && row.value.trim() ? row.value : null;
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

/** The saved place, or a new run's start: every chat sorts after it. An unreadable one starts again, which is safe. */
function readCursor(db: DatabaseSync): FillCursor {
  try {
    const saved = JSON.parse(readMeta(db, LAST_REPLY_FILL_CURSOR_META_KEY) ?? "null") as Partial<FillCursor> | null;
    if (saved?.startedAt && saved.lastAt && saved.sessionKey) {
      return { startedAt: saved.startedAt, lastAt: saved.lastAt, sessionKey: saved.sessionKey };
    }
  } catch {
    // Falls through to a fresh start.
  }
  const startedAt = new Date().toISOString();
  return { startedAt, lastAt: startedAt, sessionKey: "" };
}

/**
 * The chats still to look at, newest first. Read once per run rather than once
 * per batch: it goes over the participation table, which holds only the chats
 * people wrote in, and finds each chat by its key.
 */
function listCandidates(db: DatabaseSync, cursor: FillCursor): Candidate[] {
  return db
    .prepare(
      `WITH written(session_key, last_at) AS (
         SELECT session_key, MAX(last_at) FROM session_operator_last GROUP BY session_key
       )
       SELECT chat.sessionKey, chat.agentId, written.last_at AS lastAt
         FROM written
   CROSS JOIN session_index chat
        WHERE chat.sessionKey = written.session_key
          AND chat.deletedAt IS NULL
          AND chat.messageCount >= 1
          AND chat.lastReplyAt IS NULL
          AND (written.last_at > ? OR written.last_at < ? OR (written.last_at = ? AND written.session_key > ?))
     ORDER BY written.last_at DESC, written.session_key ASC`,
    )
    .all(cursor.startedAt, cursor.lastAt, cursor.lastAt, cursor.sessionKey) as Candidate[];
}

async function findReplies(batch: readonly Candidate[], transcriptPathOf: TranscriptPathOf): Promise<Found[]> {
  // Read right before each transcript: the list of chats can be minutes old by the time a batch comes to one.
  const see = getPlayerOneDb().prepare(
    "SELECT sessionId, updatedAt FROM session_index WHERE sessionKey = ? AND lastReplyAt IS NULL",
  );
  const found: Found[] = [];
  for (const candidate of batch) {
    try {
      const seen = see.get(candidate.sessionKey) as Seen | undefined;
      const transcriptPath = seen && transcriptPathOf(candidate);
      const reply = transcriptPath ? await readLastReplyFromTranscript(candidate, transcriptPath) : null;
      if (seen && reply) {
        found.push({ sessionKey: candidate.sessionKey, seen, reply });
      }
    } catch {
      // A chat whose transcript is gone or unreadable keeps its agent's name alone.
    }
  }
  return found;
}

function inTransaction(db: DatabaseSync, work: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    work();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function saveBatch(db: DatabaseSync, found: readonly Found[], cursor: FillCursor): number {
  let filled = 0;
  inTransaction(db, () => {
    // Any message or edit since the chat was read moves `updatedAt`: what was found may be old by then.
    const fill = db.prepare(
      `UPDATE session_index SET lastReply = ?, lastReplyAt = ?
        WHERE sessionKey = ? AND sessionId = ? AND updatedAt = ? AND lastReplyAt IS NULL`,
    );
    for (const { sessionKey, seen, reply } of found) {
      const at = reply.at ?? seen.updatedAt;
      filled += Number(fill.run(reply.line, at, sessionKey, seen.sessionId, seen.updatedAt).changes);
    }
    writeMeta(db, LAST_REPLY_FILL_CURSOR_META_KEY, JSON.stringify(cursor));
  });
  return filled;
}

function markDone(db: DatabaseSync): void {
  inTransaction(db, () => {
    writeMeta(db, LAST_REPLY_FILL_DONE_META_KEY, new Date().toISOString());
    db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(LAST_REPLY_FILL_CURSOR_META_KEY);
  });
}

export type LastReplyFillResult = { status: "done" | "already-done" | "stopped"; scanned: number; filled: number };

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

/** One run, from the saved place to the end or until `stopped` answers true between two batches. */
export async function runLastReplyFill(
  options: {
    transcriptPathOf?: TranscriptPathOf;
    batchSize?: number;
    yieldMs?: number;
    stopped?: () => boolean;
  } = {},
): Promise<LastReplyFillResult> {
  const totals = { scanned: 0, filled: 0 };
  if (readMeta(getPlayerOneDb(), LAST_REPLY_FILL_DONE_META_KEY)) {
    return { status: "already-done", ...totals };
  }
  const batchSize = Math.max(1, options.batchSize ?? BATCH_SIZE);
  const start = readCursor(getPlayerOneDb());
  const candidates = listCandidates(getPlayerOneDb(), start);
  let place = start;
  for (let index = 0; index < candidates.length; index += batchSize) {
    if (options.stopped?.()) {
      return { status: "stopped", ...totals };
    }
    const batch = candidates.slice(index, index + batchSize);
    const found = await findReplies(batch, options.transcriptPathOf ?? transcriptPathFromStore);
    const last = batch[batch.length - 1];
    if (last.lastAt <= start.startedAt) {
      // Chats written in since the first run stand above every saved place, and are looked at again if this run stops.
      place = { startedAt: start.startedAt, lastAt: last.lastAt, sessionKey: last.sessionKey };
    }
    const cursor = place;
    totals.filled += await runPlayerOneDbWrite(() => saveBatch(getPlayerOneDb(), found, cursor));
    totals.scanned += batch.length;
    await pause(options.yieldMs ?? BATCH_YIELD_MS);
  }
  if (options.stopped?.()) {
    return { status: "stopped", ...totals };
  }
  await runPlayerOneDbWrite(() => markDone(getPlayerOneDb()));
  return { status: "done", ...totals };
}

let activeRun: { stopped: boolean } | null = null;

async function waitForParticipation(run: { stopped: boolean }): Promise<boolean> {
  for (let tries = 0; tries < PARTICIPATION_WAIT_TRIES && !run.stopped; tries += 1) {
    if (readMeta(getPlayerOneDb(), OPERATOR_BACKFILL_DONE_META_KEY)) {
      return true;
    }
    await pause(PARTICIPATION_WAIT_MS);
  }
  return false;
}

/** Start the fill at gateway boot. Does nothing once it has finished, or with `PLAYER_ONE_SKIP_LAST_REPLY_FILL=1`. */
export function startLastReplyFill(): void {
  if (process.env[SKIP_LAST_REPLY_FILL_ENV] === "1" || activeRun) {
    return;
  }
  const run = { stopped: false };
  activeRun = run;
  void (async () => {
    if (readMeta(getPlayerOneDb(), LAST_REPLY_FILL_DONE_META_KEY) || !(await waitForParticipation(run))) {
      return;
    }
    const result = await runLastReplyFill({ stopped: () => run.stopped });
    log.info(`last reply fill ${result.status}: scanned=${result.scanned} filled=${result.filled}`);
  })()
    .catch((error: unknown) => {
      const kind = error instanceof Error ? error.name : typeof error;
      log.warn(`last reply fill stopped, and goes on at the next start: ${kind}`);
    })
    .finally(() => {
      if (activeRun === run) {
        activeRun = null;
      }
    });
}

export function stopLastReplyFill(): void {
  if (activeRun) {
    activeRun.stopped = true;
    activeRun = null;
  }
}
