/**
 * The `seat_keys` table of 1p.db: every read and write of it. The schema is in
 * `player-one-db/seat-keys-schema.ts`. Writes go through the 1p.db write slot
 * (`runPlayerOneDbWrite`), one statement each; reads are point queries on the
 * primary key or an index, since `readSeatKeyRow` runs on every request a key
 * makes (`gate.ts`).
 */

import { MACHINE_SEAT_RESOURCE_PREFIX } from "../canon/machine-seat.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { isSeatKeyEndReason, type SeatKeyEndReason, type SeatKeyRow } from "./types.js";

type Row = {
  key_id: string;
  claim_id: string;
  resource: string;
  session_key: string;
  agent_id: string;
  arc_team: string | null;
  task: string | null;
  /** Absent on a row read from a table made before the column (a test's own), which reads as none. */
  harness?: string | null;
  project_id: string;
  vault_item_id: string;
  created_at: number;
  expires_at: number;
  ended_at: number | null;
  end_reason: string | null;
  vault_removed_at: number | null;
};

function fromRow(row: Row): SeatKeyRow {
  return {
    keyId: row.key_id,
    claimId: row.claim_id,
    resource: row.resource,
    sessionKey: row.session_key,
    agentId: row.agent_id,
    ...(row.arc_team === null ? {} : { arcTeam: row.arc_team }),
    ...(row.task === null ? {} : { task: row.task }),
    ...(typeof row.harness === "string" && row.harness ? { harness: row.harness } : {}),
    projectId: row.project_id,
    vaultItemId: row.vault_item_id,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    ...(row.ended_at === null
      ? {}
      : {
          endedAt: Number(row.ended_at),
          endReason: isSeatKeyEndReason(row.end_reason) ? row.end_reason : "seat-gone",
        }),
    ...(row.vault_removed_at === null ? {} : { vaultRemovedAt: Number(row.vault_removed_at) }),
  };
}

/** Record a key just made. Throws when the claim already has a live key (the unique index). */
export async function insertSeatKeyRow(row: SeatKeyRow): Promise<void> {
  const db = getPlayerOneDb();
  await runPlayerOneDbWrite(() =>
    db
      .prepare(
        `INSERT INTO seat_keys
           (key_id, claim_id, resource, session_key, agent_id, arc_team, task, harness, project_id, vault_item_id,
            created_at, expires_at, ended_at, end_reason, vault_removed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(
        row.keyId,
        row.claimId,
        row.resource,
        row.sessionKey,
        row.agentId,
        row.arcTeam ?? null,
        row.task ?? null,
        row.harness ?? null,
        row.projectId,
        row.vaultItemId,
        row.createdAt,
        row.expiresAt,
      ),
  );
}

/** The seat row of key `keyId`, or undefined when that key is not a seat key. Throws on a storage fault. */
export function readSeatKeyRow(keyId: string): SeatKeyRow | undefined {
  const row = getPlayerOneDb().prepare("SELECT * FROM seat_keys WHERE key_id = ?").get(keyId) as Row | undefined;
  return row ? fromRow(row) : undefined;
}

/** The live key made for `claimId`, if there is one. */
export function readLiveSeatKeyForClaim(claimId: string): SeatKeyRow | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT * FROM seat_keys WHERE claim_id = ? AND ended_at IS NULL")
    .get(claimId) as Row | undefined;
  return row ? fromRow(row) : undefined;
}

/** Whether any key, live or ended, was ever made for `claimId`. */
export function hasSeatKeyRowForClaim(claimId: string): boolean {
  return getPlayerOneDb().prepare("SELECT 1 FROM seat_keys WHERE claim_id = ? LIMIT 1").get(claimId) !== undefined;
}

/** Name the vault item a key's secret went into, once it is there. */
export async function setSeatKeyVaultItem(keyId: string, vaultItemId: string): Promise<void> {
  const db = getPlayerOneDb();
  await runPlayerOneDbWrite(() =>
    db.prepare("UPDATE seat_keys SET vault_item_id = ? WHERE key_id = ?").run(vaultItemId, keyId),
  );
}

/**
 * The installation's machine-seat bounds (`SEAT_KEY_LIMITS`) count the keys agents had made for machine seats only: a
 * harness session's own key (`harness-session-seat.ts`) is bounded by its session, and many harness sessions must not
 * use up what an agent may make for a server.
 */
const MACHINE_SEAT_ONLY = `resource LIKE '${MACHINE_SEAT_RESOURCE_PREFIX}%'`;

/** How many machine-seat keys are live across the installation. */
export function countLiveSeatKeys(): number {
  const row = getPlayerOneDb()
    .prepare(`SELECT COUNT(*) AS n FROM seat_keys WHERE ended_at IS NULL AND ${MACHINE_SEAT_ONLY}`)
    .get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** Machine-seat keys made across the installation since `since`, ended and failed ones included. */
export function countAllSeatKeysMadeSince(since: number): number {
  const row = getPlayerOneDb()
    .prepare(`SELECT COUNT(*) AS n FROM seat_keys WHERE created_at > ? AND ${MACHINE_SEAT_ONLY}`)
    .get(since) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** Keys `sessionKey` has had made since `since`, ended ones included. */
export function countSeatKeysMadeSince(sessionKey: string, since: number): number {
  const row = getPlayerOneDb()
    .prepare("SELECT COUNT(*) AS n FROM seat_keys WHERE session_key = ? AND created_at > ?")
    .get(sessionKey, since) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** Live keys, of one session, of one claim, or all of them. */
export function listLiveSeatKeys(filter: { sessionKey?: string; claimId?: string } = {}): SeatKeyRow[] {
  const db = getPlayerOneDb();
  const rows =
    filter.sessionKey !== undefined
      ? db.prepare("SELECT * FROM seat_keys WHERE session_key = ? AND ended_at IS NULL").all(filter.sessionKey)
      : filter.claimId !== undefined
        ? db.prepare("SELECT * FROM seat_keys WHERE claim_id = ? AND ended_at IS NULL").all(filter.claimId)
        : db.prepare("SELECT * FROM seat_keys WHERE ended_at IS NULL").all();
  return (rows as Row[]).map(fromRow);
}

/** Every seat row, ended ones included, by key id: what the API keys page shows beside the keys. */
export function listSeatKeyRows(): SeatKeyRow[] {
  return (getPlayerOneDb().prepare("SELECT * FROM seat_keys ORDER BY created_at DESC").all() as Row[]).map(fromRow);
}

/** Ended keys whose vault item is still to be removed (a key that never got one has nothing to remove). */
export function listSeatKeysAwaitingVaultRemoval(): SeatKeyRow[] {
  return (
    getPlayerOneDb()
      .prepare(
        "SELECT * FROM seat_keys WHERE ended_at IS NOT NULL AND vault_removed_at IS NULL AND vault_item_id <> ''",
      )
      .all() as Row[]
  ).map(fromRow);
}

/** End a live key for good. True when this call ended it; false when it had already ended. */
export async function endSeatKeyRow(keyId: string, reason: SeatKeyEndReason, now: number): Promise<boolean> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(
    () =>
      Number(
        db
          .prepare("UPDATE seat_keys SET ended_at = ?, end_reason = ? WHERE key_id = ? AND ended_at IS NULL")
          .run(now, reason, keyId).changes,
      ) > 0,
  );
}

export async function markSeatKeyVaultRemoved(keyId: string, now: number): Promise<void> {
  const db = getPlayerOneDb();
  await runPlayerOneDbWrite(() =>
    db
      .prepare("UPDATE seat_keys SET vault_removed_at = ? WHERE key_id = ? AND vault_removed_at IS NULL")
      .run(now, keyId),
  );
}
