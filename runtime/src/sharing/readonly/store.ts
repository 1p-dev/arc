/**
 * The read-only copies' rows in 1p.db (`share_readonly_copies`,
 * `player-one-db/share-readonly-schema.ts`, the one owner of its DDL).
 *
 * A row is read fail-closed, as the share rows are: one whose state or label
 * this build does not know reads as no row, so the public route never serves
 * a copy it cannot account for. Writes go through the write slot.
 */

import { db, type Row } from "../../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import {
  READONLY_OPERATOR_LABELS,
  READONLY_STATES,
  type ReadonlyOperatorLabel,
  type ReadonlyState,
} from "./types.js";

export type ReadonlyCopyRecord = {
  localId: string;
  sessionKey: string;
  agentId: string;
  name: string;
  state: ReadonlyState;
  linkDigest: string | null;
  linkGeneration: number;
  linkRotatedAt: number | null;
  expiresAt: number | null;
  includeToolDetails: boolean;
  operatorLabel: ReadonlyOperatorLabel;
  snapshotAt: number | null;
  snapshotMessages: number;
  views: number;
  lastViewedAt: number | null;
  rev: number;
  createdAt: number;
  updatedAt: number;
};

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function rowToCopy(row: Row | undefined): ReadonlyCopyRecord | null {
  if (!row || !oneOf(READONLY_STATES, row.state) || !oneOf(READONLY_OPERATOR_LABELS, row.operator_label)) {
    return null;
  }
  const localId = text(row.local_id);
  const sessionKey = text(row.session_key);
  const agentId = text(row.agent_id);
  if (!localId || !sessionKey || !agentId) {
    return null;
  }
  return {
    localId,
    sessionKey,
    agentId,
    name: text(row.name) ?? "",
    state: row.state,
    linkDigest: text(row.link_digest),
    linkGeneration: num(row.link_generation) ?? 0,
    linkRotatedAt: num(row.link_rotated_at),
    expiresAt: num(row.expires_at),
    includeToolDetails: row.include_tool_details === 1,
    operatorLabel: row.operator_label,
    snapshotAt: num(row.snapshot_at),
    snapshotMessages: num(row.snapshot_messages) ?? 0,
    views: num(row.views) ?? 0,
    lastViewedAt: num(row.last_viewed_at),
    rev: num(row.rev) ?? 0,
    createdAt: num(row.created_at) ?? 0,
    updatedAt: num(row.updated_at) ?? 0,
  };
}

function rows(list: unknown[]): ReadonlyCopyRecord[] {
  return list.map((row) => rowToCopy(row as Row)).filter((copy): copy is ReadonlyCopyRecord => copy !== null);
}

export function getReadonlyCopy(localId: string): ReadonlyCopyRecord | null {
  return rowToCopy(db().prepare("SELECT * FROM share_readonly_copies WHERE local_id = ?").get(localId) as Row);
}

/** The copy whose current link digest this is: the public route's only lookup. */
export function findReadonlyCopyByDigest(digest: string): ReadonlyCopyRecord | null {
  return rowToCopy(db().prepare("SELECT * FROM share_readonly_copies WHERE link_digest = ?").get(digest) as Row);
}

/** One chat's copies, newest first. */
export function listReadonlyCopiesForSession(sessionKey: string): ReadonlyCopyRecord[] {
  return rows(
    db()
      .prepare("SELECT * FROM share_readonly_copies WHERE session_key = ? ORDER BY created_at DESC")
      .all(sessionKey),
  );
}

/** Every copy, newest first: the Sharing page's list. */
export function listReadonlyCopies(): ReadonlyCopyRecord[] {
  return rows(db().prepare("SELECT * FROM share_readonly_copies ORDER BY created_at DESC").all());
}

/** Copies whose expiry has passed and that are still live, for the sweep. */
export function listExpiredReadonlyCopies(now: number): ReadonlyCopyRecord[] {
  return rows(
    db()
      .prepare(
        "SELECT * FROM share_readonly_copies WHERE state = 'active' AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .all(now),
  );
}

export type NewReadonlyCopy = {
  localId: string;
  sessionKey: string;
  agentId: string;
  name: string;
  linkDigest: string;
  expiresAt: number | null;
  includeToolDetails: boolean;
  operatorLabel: ReadonlyOperatorLabel;
  snapshotAt: number;
  snapshotMessages: number;
  now: number;
};

export async function insertReadonlyCopy(copy: NewReadonlyCopy): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO share_readonly_copies
           (local_id, session_key, agent_id, name, state, link_digest, link_generation, expires_at,
            include_tool_details, operator_label, snapshot_at, snapshot_messages, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        copy.localId,
        copy.sessionKey,
        copy.agentId,
        copy.name,
        copy.linkDigest,
        copy.expiresAt,
        copy.includeToolDetails ? 1 : 0,
        copy.operatorLabel,
        copy.snapshotAt,
        copy.snapshotMessages,
        copy.now,
        copy.now,
      ),
  );
}

export type ReadonlyCopyPatch = Partial<{
  name: string;
  linkDigest: string | null;
  linkGeneration: number;
  linkRotatedAt: number | null;
  expiresAt: number | null;
  includeToolDetails: boolean;
  operatorLabel: ReadonlyOperatorLabel;
  snapshotAt: number;
  snapshotMessages: number;
}>;

const PATCH_COLUMNS: Readonly<Record<keyof ReadonlyCopyPatch, string>> = {
  name: "name",
  linkDigest: "link_digest",
  linkGeneration: "link_generation",
  linkRotatedAt: "link_rotated_at",
  expiresAt: "expires_at",
  includeToolDetails: "include_tool_details",
  operatorLabel: "operator_label",
  snapshotAt: "snapshot_at",
  snapshotMessages: "snapshot_messages",
};

/** Change a live copy; answers the row as it is after, or null when no live copy has that id. */
export async function updateReadonlyCopy(
  localId: string,
  patch: ReadonlyCopyPatch,
  now: number,
): Promise<ReadonlyCopyRecord | null> {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(patch) as Array<[keyof ReadonlyCopyPatch, unknown]>) {
    if (value === undefined) {
      continue;
    }
    sets.push(`${PATCH_COLUMNS[key]} = ?`);
    values.push(typeof value === "boolean" ? (value ? 1 : 0) : (value as string | number | null));
  }
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_readonly_copies SET ${[...sets, "rev = rev + 1", "updated_at = ?"].join(", ")}
          WHERE local_id = ? AND state = 'active'`,
      )
      .run(...values, now, localId),
  );
  return getReadonlyCopy(localId);
}

/** One more read of the page. A failed count never stops the page. */
export async function countReadonlyView(localId: string, now: number): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE share_readonly_copies SET views = views + 1, last_viewed_at = ? WHERE local_id = ?")
      .run(now, localId),
  );
}

/** Ending a copy deletes it: the row goes with its snapshot. */
export async function deleteReadonlyCopyRow(localId: string): Promise<void> {
  await runPlayerOneDbWrite(() => db().prepare("DELETE FROM share_readonly_copies WHERE local_id = ?").run(localId));
}
