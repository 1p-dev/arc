/**
 * The move's own rows in `orchestration.db`, beside the backup registry.
 *
 * `backup_moves` is the OLD instance's side: one row per export a code was
 * issued for, holding the key derived from the code's secret (never the code),
 * the claim's digest once the first puller claims it, and a revocation. Issuing
 * again for the same export replaces the row, so one export has one live code.
 *
 * `backup_pulls` is the NEW instance's side: one row per import that pulls,
 * holding what the pasted code carried (origin, the old instance's peer id, the
 * export id, the derived key) and this instance's claim token, so a pull
 * resumes after a restart without the code being pasted again. Once a pull has
 * ended and its sets need them no more, the key and the token are blanked.
 *
 * Both hold a key that authorises a transfer, so the census leaves both behind.
 */

import type { SQLInputValue } from "node:sqlite";
import { getOrchestrationDb as getDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import type { MoveListing, MoveRefusal, MoveRefusalDetail, PullState } from "../full-contracts.js";

export type MoveRecord = {
  exportId: string;
  keyId: string;
  /** Hex of the derived signing key. */
  signingKey: string;
  createdAt: number;
  createdBy: string;
  /** Claim deadline, epoch ms. */
  expiresAt: number;
  claimDigest: string | null;
  claimedAt: number | null;
  claimedByPeerId: string | null;
  claimedByLabel: string | null;
  revokedAt: number | null;
  refusal: MoveRefusal | null;
  refusalDetail: MoveRefusalDetail | null;
  /** Base64 `age` header of part 1, kept once read: part 1 may be deleted after it moves. */
  ageHeader: string | null;
};

type MoveRow = Omit<MoveRecord, "refusalDetail"> & { refusalPart: number | null; refusalBytes: number | null };

function toMove(row: MoveRow | undefined): MoveRecord | null {
  if (!row) {
    return null;
  }
  const { refusalPart, refusalBytes, ...rest } = row;
  return {
    ...rest,
    refusalDetail:
      refusalPart !== null && refusalBytes !== null ? { partNumber: refusalPart, bytes: refusalBytes } : null,
  };
}

/** Record a newly issued code, replacing any earlier one for the export. */
export function putMove(
  record: Pick<MoveRecord, "exportId" | "keyId" | "signingKey" | "createdAt" | "createdBy" | "expiresAt">,
): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO backup_moves (exportId, keyId, signingKey, createdAt, createdBy, expiresAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        record.exportId,
        record.keyId,
        record.signingKey,
        record.createdAt,
        record.createdBy,
        record.expiresAt,
      ),
    );
}

export function getMove(exportId: string): MoveRecord | null {
  return toMove(getDb().prepare(`SELECT * FROM backup_moves WHERE exportId = ?`).get(exportId) as MoveRow | undefined);
}

export function getMoveByKeyId(keyId: string): MoveRecord | null {
  return toMove(getDb().prepare(`SELECT * FROM backup_moves WHERE keyId = ?`).get(keyId) as MoveRow | undefined);
}

/**
 * The first puller claims the code. One statement, so two pullers racing on
 * one code cannot both win: only an unclaimed, unrevoked, unexpired row changes.
 */
export function claimMove(p: {
  exportId: string;
  keyId: string;
  claimDigest: string;
  peerId: string;
  label: string | null;
  now: number;
}): boolean {
  const changed = getDb()
    .prepare(
      `UPDATE backup_moves
          SET claimDigest = ?, claimedAt = ?, claimedByPeerId = ?, claimedByLabel = ?
        WHERE exportId = ? AND keyId = ? AND claimDigest IS NULL AND revokedAt IS NULL AND expiresAt > ?`,
    )
    .run(...sqlParams(p.claimDigest, p.now, p.peerId, p.label, p.exportId, p.keyId, p.now));
  return Number(changed.changes) === 1;
}

export function revokeMove(exportId: string, now: number): void {
  getDb()
    .prepare(`UPDATE backup_moves SET revokedAt = COALESCE(revokedAt, ?) WHERE exportId = ?`)
    .run(...sqlParams(now, exportId));
}

/** A refusal ends the move; the first one recorded stays. */
export function refuseMove(exportId: string, refusal: MoveRefusal, detail: MoveRefusalDetail | null): void {
  getDb()
    .prepare(
      `UPDATE backup_moves SET refusal = ?, refusalPart = ?, refusalBytes = ?
        WHERE exportId = ? AND refusal IS NULL`,
    )
    .run(...sqlParams(refusal, detail?.partNumber ?? null, detail?.bytes ?? null, exportId));
}

export function setMoveAgeHeader(exportId: string, ageHeader: string): void {
  getDb()
    .prepare(`UPDATE backup_moves SET ageHeader = ? WHERE exportId = ?`)
    .run(...sqlParams(ageHeader, exportId));
}

/** How long after issue a claimed move may still be sending: a part is fetchable for the component's twelve hours after it is offered, and a backup's parts live a day. */
export const MOVE_SENDING_HORIZON_MS = 36 * 60 * 60 * 1000;

/** Claimed moves that may still send something: recent, not revoked, not refused. */
export function listClaimedLiveMoves(now: number): MoveRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM backup_moves
          WHERE revokedAt IS NULL AND refusal IS NULL AND claimDigest IS NOT NULL AND createdAt > ?
          ORDER BY createdAt DESC LIMIT 50`,
      )
      .all(now - MOVE_SENDING_HORIZON_MS) as MoveRow[]
  ).flatMap((row) => toMove(row) ?? []);
}

export type PullRecord = {
  importId: string;
  createdAt: number;
  createdBy: string;
  origin: string;
  sourcePeerId: string;
  exportId: string;
  keyId: string;
  /** Hex of the derived signing key. */
  signingKey: string;
  claim: string;
  state: PullState;
  refusal: MoveRefusal | null;
  refusalDetail: MoveRefusalDetail | null;
  /** The last listing the old instance returned. */
  listing: MoveListing | null;
  updatedAt: number;
};

type PullRow = Omit<PullRecord, "refusalDetail" | "listing"> & {
  refusalPart: number | null;
  refusalBytes: number | null;
  listingJson: string | null;
};

function toPull(row: PullRow | undefined): PullRecord | null {
  if (!row) {
    return null;
  }
  const { refusalPart, refusalBytes, listingJson, ...rest } = row;
  let listing: MoveListing | null = null;
  try {
    listing = listingJson ? (JSON.parse(listingJson) as MoveListing) : null;
  } catch {
    listing = null;
  }
  return {
    ...rest,
    listing,
    refusalDetail:
      refusalPart !== null && refusalBytes !== null ? { partNumber: refusalPart, bytes: refusalBytes } : null,
  };
}

export function putPull(
  record: Pick<
    PullRecord,
    | "importId"
    | "createdAt"
    | "createdBy"
    | "origin"
    | "sourcePeerId"
    | "exportId"
    | "keyId"
    | "signingKey"
    | "claim"
    | "state"
  >,
): void {
  getDb()
    .prepare(
      `INSERT INTO backup_pulls
         (importId, createdAt, createdBy, origin, sourcePeerId, exportId, keyId, signingKey, claim, state, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        record.importId,
        record.createdAt,
        record.createdBy,
        record.origin,
        record.sourcePeerId,
        record.exportId,
        record.keyId,
        record.signingKey,
        record.claim,
        record.state,
        record.createdAt,
      ),
    );
}

export function getPull(importId: string): PullRecord | null {
  return toPull(getDb().prepare(`SELECT * FROM backup_pulls WHERE importId = ?`).get(importId) as PullRow | undefined);
}

/** The newest pull of one export from one old instance: whose key signs a request for one of its sets. */
export function findPull(sourcePeerId: string, exportId: string): PullRecord | null {
  return toPull(
    getDb()
      .prepare(`SELECT * FROM backup_pulls WHERE sourcePeerId = ? AND exportId = ? ORDER BY createdAt DESC LIMIT 1`)
      .get(sourcePeerId, exportId) as PullRow | undefined,
  );
}

/** Pulls whose parts are moving or about to: the ones the timer asks the old instance about. */
export const MOVING_PULL_STATES: readonly PullState[] = ["claiming", "waitingForParts", "pulling"];
/** Pulls that have not ended: moving, or claimed and waiting for the operator to confirm. */
export const OPEN_PULL_STATES: readonly PullState[] = [...MOVING_PULL_STATES, "awaitingConfirmation"];

export function listActivePulls(): PullRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM backup_pulls WHERE state IN (${MOVING_PULL_STATES.map(() => "?").join(", ")})
          ORDER BY createdAt LIMIT 50`,
      )
      .all(...MOVING_PULL_STATES) as PullRow[]
  ).flatMap((row) => toPull(row) ?? []);
}

/** Pulls that have ended: they never move again. */
const ENDED_PULL_STATES: readonly PullState[] = ["pulled", "refused", "failed"];

/** Ended pulls that still hold the code's derived key or their claim token. */
export function listEndedPullsHoldingKeys(): PullRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM backup_pulls
          WHERE state IN (${ENDED_PULL_STATES.map(() => "?").join(", ")}) AND (signingKey != '' OR claim != '')
          ORDER BY updatedAt LIMIT 50`,
      )
      .all(...ENDED_PULL_STATES) as PullRow[]
  ).flatMap((row) => toPull(row) ?? []);
}

/** Blank an ended pull's derived key and claim token; an open pull keeps both. */
export function forgetPullKeys(importId: string): void {
  getDb()
    .prepare(
      `UPDATE backup_pulls SET signingKey = '', claim = ''
        WHERE importId = ? AND state IN (${ENDED_PULL_STATES.map(() => "?").join(", ")})`,
    )
    .run(importId, ...ENDED_PULL_STATES);
}

/**
 * Move a pull to a new state. A pull that has ended (`pulled`, `refused`,
 * `failed`) stays ended: a late listing or event cannot reopen it.
 */
export function updatePull(
  importId: string,
  patch: {
    state?: PullState;
    refusal?: MoveRefusal | null;
    refusalDetail?: MoveRefusalDetail | null;
    listing?: MoveListing;
  },
  now: number,
): void {
  const sets: string[] = ["updatedAt = ?"];
  const params: SQLInputValue[] = [now];
  if (patch.state !== undefined) {
    sets.push("state = ?");
    params.push(patch.state);
  }
  if (patch.refusal !== undefined) {
    sets.push("refusal = ?");
    params.push(patch.refusal);
  }
  if (patch.refusalDetail !== undefined) {
    sets.push("refusalPart = ?", "refusalBytes = ?");
    params.push(patch.refusalDetail?.partNumber ?? null, patch.refusalDetail?.bytes ?? null);
  }
  if (patch.listing !== undefined) {
    sets.push("listingJson = ?");
    params.push(JSON.stringify(patch.listing));
  }
  params.push(importId, ...OPEN_PULL_STATES);
  getDb()
    .prepare(
      `UPDATE backup_pulls SET ${sets.join(", ")}
        WHERE importId = ? AND state IN (${OPEN_PULL_STATES.map(() => "?").join(", ")})`,
    )
    .run(...params);
}
