// Who wrote a shared skill's NOTES.md (T-1207, the fresh check of a full restore).
//
// `save_memory` writes lessons into `~/.1p/custom-skills/<skill>/NOTES.md`. A full
// restore's fresh check must tell the notes the move's own asking chat saved from
// anyone else's, and the file itself says nothing about its writer. So each
// shared-scope write stamps a row in 1p.db (`skill_note_writers`), never the note
// text and never the skill folder (which a backup carries whole).
//
// The stamp is only trusted while the file still is what the stamped writes left:
//   - every row holds the sha-256 of the file after that write; the check reads the
//     newest row's sha against the file as it is now, so any other writer (a UI
//     edit, an import, a hand edit) voids it;
//   - an append inherits what the file held before it. It stamps clean only when the
//     file was absent, or its text before the write is exactly what the stamped
//     writes left. Otherwise it writes a taint row (empty session) that no asking
//     chat matches, until a whole replace rewrites the file;
//   - a write with no session stamps the taint row too.
// Rows never travel: the census leaves the table behind and no importer writes it.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getPlayerOneDb } from "../../player-one-db/database.js";

/** The session of a taint row: the writer is unknown, or the text before the write was not a stamped one. */
export const UNKNOWN_NOTE_WRITER = "";

export interface SkillNoteWriterRow {
  skill: string;
  sessionKey: string;
  sha256: string;
  writtenAt: number;
}

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The sha-256 of a NOTES.md as it stands, or null when there is none. */
export async function notesFileSha(notesPath: string): Promise<string | null> {
  try {
    return sha256Hex(await readFile(notesPath));
  } catch {
    return null;
  }
}

export function notesFilePathIn(skillDir: string): string {
  return path.join(skillDir, "NOTES.md");
}

/** Every stamp row of one shared skill (or all skills), oldest first. Throws when the table cannot be read. */
export function readSkillNoteWriters(skill?: string): SkillNoteWriterRow[] {
  const db = getPlayerOneDb();
  const rows = (
    skill === undefined
      ? db.prepare("SELECT skill, session_key, sha256, written_at FROM skill_note_writers ORDER BY written_at").all()
      : db
          .prepare(
            "SELECT skill, session_key, sha256, written_at FROM skill_note_writers WHERE skill = ? ORDER BY written_at",
          )
          .all(skill)
  ) as Array<{ skill: string; session_key: string; sha256: string; written_at: number }>;
  return rows.map((row) => ({
    skill: row.skill,
    sessionKey: row.session_key,
    sha256: row.sha256,
    writtenAt: row.written_at,
  }));
}

export type SkillNoteWrite =
  /** One entry added in front of what the file held. `preSha` is the file's sha before the write, null when it was absent. */
  | { mode: "append"; preSha: string | null }
  /** The whole file replaced by the writer's text. */
  | { mode: "replace" };

/**
 * Records one successful shared-scope write. `postSha` is the file's sha after
 * the write, null when the write removed it (a cleared NOTES.md). Never throws:
 * a failed stamp leaves the old rows, whose sha no longer matches the file, so
 * the check refuses.
 */
export function recordSkillNoteWrite(params: {
  skill: string;
  sessionKey: string | undefined;
  write: SkillNoteWrite;
  postSha: string | null;
  now?: number;
}): void {
  try {
    const db = getPlayerOneDb();
    const session = params.sessionKey?.trim() || UNKNOWN_NOTE_WRITER;
    const existing = readSkillNoteWriters(params.skill);
    const newest = existing.at(-1);
    const wipe = db.prepare("DELETE FROM skill_note_writers WHERE skill = ?");
    const put = db.prepare(
      `INSERT INTO skill_note_writers (skill, session_key, sha256, written_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (skill, session_key) DO UPDATE SET sha256 = excluded.sha256, written_at = excluded.written_at`,
    );
    // Strictly after every row, so "newest" never ties.
    const at = Math.max(params.now ?? Date.now(), (newest?.writtenAt ?? 0) + 1);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (params.postSha === null) {
        // The file is gone: nothing left to vouch for.
        wipe.run(params.skill);
      } else if (params.write.mode === "replace" || params.write.preSha === null) {
        // The writer's text is the whole file now.
        wipe.run(params.skill);
        put.run(params.skill, session, params.postSha, at);
      } else {
        const stampedBefore =
          newest !== undefined &&
          newest.sha256 === params.write.preSha &&
          existing.every((row) => row.sessionKey !== UNKNOWN_NOTE_WRITER);
        put.run(params.skill, stampedBefore ? session : UNKNOWN_NOTE_WRITER, params.postSha, at);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch {
    // Fail closed: see above.
  }
}
