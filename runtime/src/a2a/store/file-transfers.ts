/**
 * One file crossing between two instances, as a durable row.
 *
 * WHAT WAS MISSING. A transfer lived entirely inside the call that started it.
 * A restart therefore lost what had been offered, what was half-fetched and
 * what had already arrived: neither chat could be told the truth afterwards,
 * nothing could resume, and the receiver had no way to know it had already
 * confirmed a file. `docs/files.md` asks for exactly the opposite -- a durable
 * transfer identity and outcome, notices retried and deduplicated across
 * disconnects and restarts, and no claim that the other side has seen one until
 * delivery is confirmed.
 *
 * THE KEY IS THE PARTIAL'S KEY, PLUS THE DIRECTION.
 * `<direction>:<grantId>:<contentGrantId>:<sha256>` -- the three facts the
 * partial file is named after, for the same reasons: the
 * digest is what makes a resume unable to continue into a version its bytes do
 * not belong to, and the CONNECTION is the fact this instance owns, because the
 * share id is a string the PEER chose and nothing makes it unique across
 * connections. The receipt ruling is idempotent on the last two; adding the
 * connection only ever narrows that, and never widens it. The direction is this
 * row's own addition: one instance can hold both halves of one transfer, and
 * without it the second half would find the first half's row.
 *
 * A CONDITIONAL UPDATE IS ONLY HALF A WRITE. A row that did not move is not a
 * row that moved, so the two statements here that CLAIM something --
 * `startA2aFileTransferAttempt` and `claimA2aFileTransferReceipt` -- hand back
 * the row only when their own statement moved it, and null otherwise. They ask
 * SQLite, whose change count is exact; they do not infer it from a timestamp
 * read back afterwards, which is what the first version did and which two
 * callers in one millisecond both pass. That rule is chunk B's, recorded for
 * chunk C.
 *
 * STATE IS THE TRANSFER'S, NOT THE CHAT'S. `offered`, `downloading`,
 * `received`, `failed`. Whether a chat should hear `recovered` is a fact about
 * what it was told LAST, which is `notifiedState`, and collapsing the two would
 * leave a transfer that failed and then succeeded unable to say so.
 */

import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { db, optionalNumber, optionalText, type Row } from "./rows.js";

/** Whose half of a transfer a row is. */
export type A2aFileTransferDirection = "inbound" | "outbound";

/**
 * Where a transfer has got to.
 *
 * `offered`      it is known about and nothing has been fetched
 * `downloading`  an attempt is under way, or was when this instance stopped
 * `received`     the whole file hashed to what was pinned and was published
 * `failed`       it stopped, and `failureReason` is the token that says why
 */
export type A2aFileTransferState = "offered" | "downloading" | "received" | "failed";

const STATES: ReadonlySet<string> = new Set<A2aFileTransferState>(["offered", "downloading", "received", "failed"]);

export type A2aFileTransfer = {
  transferKey: string;
  grantId: string;
  contextKey: string;
  localSessionKey: string;
  direction: A2aFileTransferDirection;
  contentGrantId: string;
  sha256: string;
  lengthBytes: number;
  fileName?: string;
  mediaType?: string;
  uri?: string;
  state: A2aFileTransferState;
  /** A token from the transfer vocabulary. Never a sentence, never a path. */
  failureReason?: string;
  attempts: number;
  nextAttemptAtMs?: number;
  destinationWorkspaceId?: string;
  destinationDirectory?: string;
  localActorAgentId?: string;
  publishedPath?: string;
  /** What this transfer's delivery notices are a sequence under. */
  noticeKey: string;
  /** The last state a chat was told about, which is what makes `recovered` sayable. */
  notifiedState?: string;
  receiptAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
};

/**
 * The identity of one transfer.
 *
 * Exported because the downloader names the same three facts when it names a
 * partial, and two spellings of one identity is how a row and a file come
 * apart.
 */
export function a2aFileTransferKey(params: {
  direction: A2aFileTransferDirection;
  grantId: string;
  contentGrantId: string;
  sha256: string;
}): string {
  // AND THE DIRECTION, which the partial's name has no need of and this does.
  // One instance can hold both halves of one transfer -- a fixture that stands
  // the sender and the receiver up in one process does exactly that, and so
  // would two agents on one instance sharing through a loopback pairing -- and
  // without this the second half would silently find the first half's row and
  // report the sender's outcome into the receiver's chat.
  return `${params.direction}:${params.grantId}:${params.contentGrantId}:${params.sha256}`;
}

function readState(value: unknown): A2aFileTransferState {
  // FAIL CLOSED. A state this build cannot read is not a transfer to resume or
  // to report as finished, and `failed` is the only answer that is safe to be
  // wrong about: it says nothing arrived, which is true of every state a reader
  // cannot understand.
  return typeof value === "string" && STATES.has(value) ? (value as A2aFileTransferState) : "failed";
}

function rowToFileTransfer(row: Row): A2aFileTransfer {
  return {
    transferKey: String(row.transfer_key),
    grantId: String(row.grant_id),
    contextKey: String(row.context_key),
    localSessionKey: String(row.local_session_key),
    direction: row.direction === "outbound" ? "outbound" : "inbound",
    contentGrantId: String(row.content_grant_id),
    sha256: String(row.sha256),
    lengthBytes: Number(row.length_bytes),
    fileName: optionalText(row.file_name),
    mediaType: optionalText(row.media_type),
    uri: optionalText(row.uri),
    state: readState(row.state),
    failureReason: optionalText(row.failure_reason),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAtMs: optionalNumber(row.next_attempt_at),
    destinationWorkspaceId: optionalText(row.destination_workspace_id),
    destinationDirectory: optionalText(row.destination_directory),
    localActorAgentId: optionalText(row.local_actor_agent_id),
    publishedPath: optionalText(row.published_path),
    noticeKey: String(row.notice_key),
    notifiedState: optionalText(row.notified_state),
    receiptAtMs: optionalNumber(row.receipt_at),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

export function getA2aFileTransfer(transferKey: string): A2aFileTransfer | null {
  const row = db().prepare("SELECT * FROM a2a_file_transfers WHERE transfer_key = ?").get(transferKey) as
    | Row
    | undefined;
  return row ? rowToFileTransfer(row) : null;
}

/**
 * The row for a receipt, found the way the ruling keys one.
 *
 * (content grant id, sha256) is the ruling's pair, and the direction is asked
 * because a forged receipt naming another peer's share must not find this
 * instance's own inbound row and change it. The CONNECTION is not part of this
 * lookup deliberately: a receipt arrives on a conversation whose grant the
 * caller already knows, and the caller compares it.
 */
export function findA2aFileTransferByContent(params: {
  contentGrantId: string;
  sha256: string;
  direction: A2aFileTransferDirection;
}): A2aFileTransfer | null {
  const row = db()
    .prepare(
      `SELECT * FROM a2a_file_transfers
        WHERE content_grant_id = ? AND sha256 = ? AND direction = ?
        ORDER BY created_at ASC
        LIMIT 1`,
    )
    .get(params.contentGrantId, params.sha256, params.direction) as Row | undefined;
  return row ? rowToFileTransfer(row) : null;
}

/** Every transfer in one conversation, oldest touch first. */
export function listA2aFileTransfersForContext(contextKey: string): A2aFileTransfer[] {
  const rows = db()
    .prepare("SELECT * FROM a2a_file_transfers WHERE context_key = ? ORDER BY updated_at ASC")
    .all(contextKey) as Row[];
  return rows.map(rowToFileTransfer);
}

/**
 * Transfers a boot has work to do about, oldest first and bounded.
 *
 * `offered` and `downloading` are the two that are owed something: the first
 * never started, the second was interrupted by whatever stopped this instance.
 * A `failed` row is owed nothing automatically -- a retryable failure that
 * nobody asked to retry is not this sweep's business, and a terminal one is
 * over.
 */
export function listA2aFileTransfersToResume(params: {
  direction: A2aFileTransferDirection;
  now: number;
  limit: number;
}): A2aFileTransfer[] {
  const rows = db()
    .prepare(
      `SELECT * FROM a2a_file_transfers
        WHERE direction = ?
          AND state IN ('offered', 'downloading')
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        ORDER BY created_at ASC
        LIMIT ?`,
    )
    .all(params.direction, params.now, params.limit) as Row[];
  return rows.map(rowToFileTransfer);
}

export type RecordA2aFileTransferParams = {
  grantId: string;
  contextKey: string;
  localSessionKey: string;
  direction: A2aFileTransferDirection;
  contentGrantId: string;
  sha256: string;
  lengthBytes: number;
  fileName?: string;
  mediaType?: string;
  uri?: string;
  destinationWorkspaceId?: string;
  destinationDirectory?: string;
  localActorAgentId?: string;
  noticeKey: string;
  now?: () => number;
};

/**
 * Write down that a file has been offered, or leave the row that is already
 * there alone.
 *
 * INSERT-OR-NOTHING, NEVER INSERT-OR-REPLACE. The same share can be offered
 * twice -- a peer resending a message, a boot sweep meeting a live notice --
 * and the second offer must not walk a transfer that is half-finished back to
 * `offered`, nor re-point its notice sequence at a different message. The row
 * that exists is the one that knows what has happened.
 */
export async function recordA2aFileTransferOffer(params: RecordA2aFileTransferParams): Promise<A2aFileTransfer> {
  const at = (params.now ?? Date.now)();
  const transferKey = a2aFileTransferKey(params);
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_file_transfers (
           transfer_key, grant_id, context_key, local_session_key, direction,
           content_grant_id, sha256, length_bytes, file_name, media_type, uri,
           state, attempts, destination_workspace_id, destination_directory,
           local_actor_agent_id, notice_key, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offered', 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (transfer_key) DO NOTHING`,
      )
      .run(
        transferKey,
        params.grantId,
        params.contextKey,
        params.localSessionKey,
        params.direction,
        params.contentGrantId,
        params.sha256,
        params.lengthBytes,
        params.fileName ?? null,
        params.mediaType ?? null,
        params.uri ?? null,
        params.destinationWorkspaceId ?? null,
        params.destinationDirectory ?? null,
        params.localActorAgentId ?? null,
        params.noticeKey,
        at,
        at,
      ),
  );
  const row = getA2aFileTransfer(transferKey);
  if (!row) {
    // The insert did nothing AND no row is there, which cannot happen through
    // this statement. Saying so beats handing a caller a null it will read as
    // "no transfer".
    throw new Error("a2a_file_transfer_not_recorded");
  }
  return row;
}

/**
 * Claim a transfer for an attempt, or answer null because somebody else has it.
 *
 * THE CONDITIONAL UPDATE, AND WHO WON IT. Only a row that is `offered` or
 * `failed` may be claimed, so two arms that both want to fetch one share cannot
 * both start: the second's UPDATE matches nothing, and the caller is handed the
 * row only if ITS statement moved it -- a row that did not move is not a row
 * that moved.
 *
 * THE STATEMENT'S OWN CHANGE COUNT IS THE ANSWER. This used to read the row back
 * and compare its `updated_at` with the caller's own timestamp, which cannot
 * tell two callers in one millisecond apart: the loser read a row that said
 * `downloading` at the time it had also written, and believed it had won.
 * SQLite says exactly who matched, in the result of the statement that did.
 *
 * A NEW ATTEMPT OWES A NEW RECEIPT, so `receipt_at` is cleared here. A receipt
 * is sent for every settled outcome, a failure included, and success supersedes
 * failure once (`{a80}`'s ruling): a transfer that failed, was reported, and is
 * then fetched successfully has to be able to say so, which a write-once stamp
 * left over from the failure would forbid. An `offered` row has none to clear.
 */
export async function startA2aFileTransferAttempt(params: {
  transferKey: string;
  now?: () => number;
}): Promise<A2aFileTransfer | null> {
  const at = (params.now ?? Date.now)();
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_file_transfers
            SET state = 'downloading',
                attempts = attempts + 1,
                failure_reason = NULL,
                next_attempt_at = NULL,
                receipt_at = NULL,
                updated_at = ?
          WHERE transfer_key = ? AND state IN ('offered', 'failed')`,
      )
      .run(at, params.transferKey),
  );
  return Number(result.changes) === 1 ? getA2aFileTransfer(params.transferKey) : null;
}

/**
 * The file arrived whole, was verified and was published.
 *
 * `attempts` GOES BACK TO ZERO HERE, AND ONLY HERE. The count bounds how many
 * times this instance will ask one peer about one file, and both halves of a
 * transfer draw on it -- the download while the row is `offered` or
 * `downloading`, the receipt once it is settled. This state is the one place
 * where the first half is provably over, because `startA2aFileTransferAttempt`
 * claims only `offered` and `failed` rows, so nothing can ever spend the budget
 * on a download again. A transfer that really arrived therefore gets a full
 * budget for telling the other chat so, and a row that merely failed keeps the
 * attempts it has already spent against a peer that may simply be down.
 */
export async function markA2aFileTransferReceived(params: {
  transferKey: string;
  publishedPath?: string;
  now?: () => number;
}): Promise<A2aFileTransfer | null> {
  const at = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_file_transfers
            SET state = 'received',
                failure_reason = NULL,
                attempts = 0,
                next_attempt_at = NULL,
                published_path = COALESCE(?, published_path),
                updated_at = ?
          WHERE transfer_key = ?`,
      )
      .run(params.publishedPath ?? null, at, params.transferKey),
  );
  return getA2aFileTransfer(params.transferKey);
}

/**
 * Put one transfer's next attempt off, or stop it for good.
 *
 * WHAT IT DELIBERATELY DOES NOT TOUCH: `state` and `failure_reason`. A receipt
 * that could not be sent says nothing about whether the FILE arrived, and a row
 * whose state moved because a courtesy message failed would tell both chats the
 * opposite of what happened. This writes the two numbers R8 asked for and
 * nothing else.
 *
 * `nextAttemptAtMs` null is the STOP half of "back off and stop": the row keeps
 * its state, its reason and its attempt count, and no arm will pick it up
 * again. `a2aTransferNextAttemptAt` is what decides which of the two it is.
 */
export async function deferA2aFileTransferAttempt(params: {
  transferKey: string;
  nextAttemptAtMs: number | null;
  now?: () => number;
}): Promise<A2aFileTransfer | null> {
  const at = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_file_transfers
            SET attempts = attempts + 1,
                next_attempt_at = ?,
                updated_at = ?
          WHERE transfer_key = ?`,
      )
      .run(params.nextAttemptAtMs, at, params.transferKey),
  );
  return getA2aFileTransfer(params.transferKey);
}

/**
 * It stopped, with the token that says why and when it may be asked again.
 *
 * `nextAttemptAtMs` absent means never automatically: that is what a TERMINAL
 * refusal is, and the caller is the side that knows which it had.
 */
export async function markA2aFileTransferFailed(params: {
  transferKey: string;
  reason: string;
  nextAttemptAtMs?: number;
  now?: () => number;
}): Promise<A2aFileTransfer | null> {
  const at = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_file_transfers
            SET state = 'failed',
                failure_reason = ?,
                next_attempt_at = ?,
                updated_at = ?
          WHERE transfer_key = ? AND state != 'received'`,
      )
      .run(params.reason, params.nextAttemptAtMs ?? null, at, params.transferKey),
  );
  return getA2aFileTransfer(params.transferKey);
}

/**
 * Remember what the chat was told, so the next thing said is the next thing.
 *
 * The delivery notices are a SEQUENCE and the idempotency key carries the
 * state, so this is not about deduplication -- it is about `recovered` being
 * sayable at all: a transfer that reaches `received` having already said
 * `failed` has recovered, and one that never said anything has simply arrived.
 */
export async function markA2aFileTransferNotified(params: {
  transferKey: string;
  notifiedState: string;
  now?: () => number;
}): Promise<A2aFileTransfer | null> {
  const at = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE a2a_file_transfers SET notified_state = ?, updated_at = ? WHERE transfer_key = ?")
      .run(params.notifiedState, at, params.transferKey),
  );
  return getA2aFileTransfer(params.transferKey);
}

/**
 * Say, once, that a receipt for this transfer has been sent or acted on.
 *
 * WRITE-ONCE PER ATTEMPT, AND THE CHANGE COUNT IS WHAT MAKES IT USEFUL. The
 * ruling is idempotent on (content grant id, sha256): a receipt re-sent after a
 * restart, or a peer repeating one, must change nothing. `receipt_at IS NULL` in
 * the WHERE is the claim, and the statement's own change count is how the caller
 * knows whether it made it -- null means somebody else already did, which is the
 * caller's signal to do nothing rather than to do it again. (It used to compare
 * the row's stamp with the caller's own timestamp, which two callers in one
 * millisecond both pass.) On the receiving side a new attempt clears the stamp;
 * see `startA2aFileTransferAttempt`.
 */
export async function claimA2aFileTransferReceipt(params: {
  transferKey: string;
  now?: () => number;
}): Promise<A2aFileTransfer | null> {
  const at = (params.now ?? Date.now)();
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_file_transfers
            SET receipt_at = ?, updated_at = ?
          WHERE transfer_key = ? AND receipt_at IS NULL`,
      )
      .run(at, at, params.transferKey),
  );
  return Number(result.changes) === 1 ? getA2aFileTransfer(params.transferKey) : null;
}
