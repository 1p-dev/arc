/**
 * A share's documents (`share_documents`, D4 as amended).
 *
 * A document's key in a share is its filename, unique after folding
 * (`name_key`), and each instance keeps its own `{ workspaceId, path }` for its
 * copy. A roster from the owner replaces only the rows the owner added; a row a
 * member added stays until that member drops it (A45).
 */

import type { DatabaseSync } from "node:sqlite";
import { db, type Row } from "../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import { shareNameKey } from "./paths.js";
import { rowToShareDocument, type ShareDocumentRecord } from "./store-rows.js";
import type { ShareDocumentState } from "./types.js";

export type { ShareDocumentRecord } from "./store-rows.js";

function documents(rows: Row[]): ShareDocumentRecord[] {
  return rows.map(rowToShareDocument).filter((doc): doc is ShareDocumentRecord => doc !== null);
}

export function getShareDocument(shareLocalId: string, filename: string): ShareDocumentRecord | null {
  const row = db()
    .prepare("SELECT * FROM share_documents WHERE share_local_id = ? AND filename = ?")
    .get(shareLocalId, filename) as Row | undefined;
  return row ? rowToShareDocument(row) : null;
}

/** The document a filename folds to in this share, whatever its exact spelling. */
export function findShareDocumentByName(shareLocalId: string, filename: string): ShareDocumentRecord | null {
  const row = db()
    .prepare("SELECT * FROM share_documents WHERE share_local_id = ? AND name_key = ?")
    .get(shareLocalId, shareNameKey(filename)) as Row | undefined;
  return row ? rowToShareDocument(row) : null;
}

export function listShareDocuments(shareLocalId: string): ShareDocumentRecord[] {
  return documents(
    db()
      .prepare("SELECT * FROM share_documents WHERE share_local_id = ? ORDER BY created_at, filename")
      .all(shareLocalId) as Row[],
  );
}

export type NewShareDocumentRow = {
  filename: string;
  state: ShareDocumentState;
  workspaceId: string | null;
  path: string | null;
  addedByParticipantId: string;
};

/** Insert inside the caller's transaction; a taken folded name throws the UNIQUE constraint. */
export function insertShareDocumentInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  row: NewShareDocumentRow,
  now: number,
): void {
  database
    .prepare(
      `INSERT INTO share_documents
         (share_local_id, filename, name_key, state, workspace_id, path, added_by_participant_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      shareLocalId,
      row.filename,
      shareNameKey(row.filename),
      row.state,
      row.workspaceId,
      row.path,
      row.addedByParticipantId,
      now,
      now,
    );
}

/**
 * A member's own new document (A45, Q14): refused `name_taken` when the share
 * already holds the name, compared folded; nothing is written then.
 */
export async function insertMemberShareDocument(
  shareLocalId: string,
  row: NewShareDocumentRow,
  now: number,
): Promise<{ ok: true } | { ok: false; code: "name_taken" }> {
  return runPlayerOneDbWrite(() => {
    const database = db();
    database.exec("BEGIN IMMEDIATE");
    try {
      const taken = database
        .prepare("SELECT 1 FROM share_documents WHERE share_local_id = ? AND name_key = ?")
        .get(shareLocalId, shareNameKey(row.filename));
      if (taken) {
        database.exec("ROLLBACK");
        return { ok: false as const, code: "name_taken" as const };
      }
      insertShareDocumentInTransaction(database, shareLocalId, row, now);
      database.exec("COMMIT");
      return { ok: true as const };
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  });
}

/** Record the hash this copy was last in step with (files-and-wake). */
export async function setShareDocumentBase(
  shareLocalId: string,
  filename: string,
  sha256: string | null,
  now: number,
): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE share_documents SET base_sha256 = ?, updated_at = ? WHERE share_local_id = ? AND filename = ?")
      .run(sha256, now, shareLocalId, filename),
  );
  return Number(result.changes ?? 0) === 1;
}

export function setShareDocumentStateInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  filename: string,
  state: ShareDocumentState,
  now: number,
): boolean {
  const result = database
    .prepare(
      "UPDATE share_documents SET state = ?, updated_at = ? WHERE share_local_id = ? AND filename = ? AND state <> ?",
    )
    .run(state, now, shareLocalId, filename, state);
  return Number(result.changes ?? 0) === 1;
}

/**
 * Replace the owner-added rows from a roster's document list (member side).
 * Rows a member added are left alone (A45); an owner row the roster no longer
 * lists is marked dropped, never deleted, so its local copy stays named.
 * Answers the filenames whose state changed, for the notices.
 */
export function replaceOwnerDocumentsInTransaction(
  database: DatabaseSync,
  params: {
    shareLocalId: string;
    ownerParticipantId: string;
    documents: ReadonlyArray<{ filename: string; state: "on" | "off" }>;
    local: (filename: string) => { workspaceId: string; path: string } | null;
    now: number;
  },
): Array<{ filename: string; from: ShareDocumentState | null; to: ShareDocumentState }> {
  const held = new Map(
    documents(
      database
        .prepare("SELECT * FROM share_documents WHERE share_local_id = ? AND added_by_participant_id = ?")
        .all(params.shareLocalId, params.ownerParticipantId) as Row[],
    ).map((doc) => [doc.filename, doc]),
  );
  const changes: Array<{ filename: string; from: ShareDocumentState | null; to: ShareDocumentState }> = [];
  const listed = new Set<string>();
  for (const doc of params.documents) {
    listed.add(doc.filename);
    const current = held.get(doc.filename);
    if (!current) {
      // A member already added this name (A45): the member's row stands and
      // the owner's listing of it is not taken, rather than failing the roster.
      const taken = database
        .prepare("SELECT 1 FROM share_documents WHERE share_local_id = ? AND name_key = ?")
        .get(params.shareLocalId, shareNameKey(doc.filename));
      if (taken) {
        continue;
      }
      const local = params.local(doc.filename);
      insertShareDocumentInTransaction(
        database,
        params.shareLocalId,
        {
          filename: doc.filename,
          state: doc.state,
          workspaceId: local?.workspaceId ?? null,
          path: local?.path ?? null,
          addedByParticipantId: params.ownerParticipantId,
        },
        params.now,
      );
      changes.push({ filename: doc.filename, from: null, to: doc.state });
    } else if (current.state !== doc.state) {
      setShareDocumentStateInTransaction(database, params.shareLocalId, doc.filename, doc.state, params.now);
      changes.push({ filename: doc.filename, from: current.state, to: doc.state });
    }
  }
  for (const [filename, current] of held) {
    if (!listed.has(filename) && current.state !== "dropped") {
      setShareDocumentStateInTransaction(database, params.shareLocalId, filename, "dropped", params.now);
      changes.push({ filename, from: current.state, to: "dropped" });
    }
  }
  return changes;
}
