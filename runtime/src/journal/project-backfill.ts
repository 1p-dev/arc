import type { DatabaseSync } from "node:sqlite";
import { getSessionProjectIds } from "../projects/store.js";

/**
 * Entries that carry no project are tagged when the journal opens, each with
 * the project its writer's session is filed under now: the default project
 * for a session filed under none, or deleted since, as Player One reads any
 * chat with no filing (`getSessionProjectIds`). So an entry written before the
 * journal stamped projects (schema 5) reads by project like a new one, and a
 * reader's default keeps finding the entries of its own work.
 *
 * Two kinds of entry carry none: those written before the upgrade, and those
 * an older build writes to the file after it (a rollback), whose insert does
 * not name the column. An open with nothing to tag costs one probe of the
 * project index, which holds the untagged rows too, and takes no write lock.
 *
 * It runs once on a file, at the first open on a build that stamps projects,
 * synchronously as the schema's own upgrade does: one transaction per writer,
 * so the write-ahead log grows by one session's entries at a time rather than
 * by the whole table. An entry it cannot tag (1p.db out of reach) stays
 * untagged until the next open, and meanwhile is read only by a read of every
 * project.
 */

/** The project each session is filed under, the default for one filed under none. */
export type JournalProjectsOf = (sessionKeys: string[]) => Map<string, string>;

/** Tag every entry with no project; returns how many were tagged. */
export function tagUntaggedJournalEntries(
  db: DatabaseSync,
  projectsOf: JournalProjectsOf = getSessionProjectIds,
): number {
  const untagged = db
    .prepare("SELECT 1 FROM journal_entries INDEXED BY idx_journal_entries_project WHERE project IS NULL LIMIT 1")
    .get();
  if (!untagged) {
    return 0;
  }
  const sessionKeys = (
    db
      .prepare(
        "SELECT DISTINCT session_key FROM journal_entries INDEXED BY idx_journal_entries_project WHERE project IS NULL",
      )
      .all() as Array<{ session_key: string }>
  ).map((row) => row.session_key);
  // Read before any write lock is taken: it reads another file.
  const projects = projectsOf(sessionKeys);
  const tag = db.prepare(
    `UPDATE journal_entries INDEXED BY idx_journal_entries_session SET project = ?
      WHERE session_key = ? AND project IS NULL`,
  );
  let tagged = 0;
  for (const sessionKey of sessionKeys) {
    const project = projects.get(sessionKey);
    if (!project) {
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      tagged += Number(tag.run(project, sessionKey).changes);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return tagged;
}
