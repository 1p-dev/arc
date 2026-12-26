// Removes the unfinished copy an interrupted start left in `config-backups`.
//
// The same file can belong to a copy another process is making right now, and
// that copy fails if it goes. So only the running gateway removes one, and only
// when two looks, further apart than a copy may take, find it exactly the same:
// a copy under way at the first look has ended by the second, and a later one
// is another file. Two looks rather than the file's age: no clock change can
// make a live copy look old.

import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { PRE_MIGRATION_COPY_DIRNAME, preMigrationPartFiles } from "./pre-migration-copy.js";
import { SQLITE_SNAPSHOT_SYNC_TIMEOUT_MS } from "./sqlite-snapshot.js";

const log = createSubsystemLogger("db");

/** How long a part file must stay the same: the longest a copy may take, and a margin. */
export const PART_FILE_UNCHANGED_MS = SQLITE_SNAPSHOT_SYNC_TIMEOUT_MS + 5 * 60_000;

/** Each part file there is, never a folder or a link, with what differs once it is written to or replaced. */
function lookForPartFiles(backupsDir: string): Map<string, string> {
  const found = new Map<string, string>();
  if (fs.lstatSync(backupsDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const file of preMigrationPartFiles(backupsDir)) {
      const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (stat?.isFile()) {
        found.set(file, [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
      }
    }
  }
  return found;
}

function removePartFile(file: string): void {
  try {
    // Held open, the file only loses its name here; the close frees its space, off the event loop.
    const fd = fs.openSync(file, "r");
    try {
      const bytes = fs.fstatSync(fd).size;
      fs.unlinkSync(file);
      log.info(`evt=db-pre-migration-part-removed path=${file} bytes=${bytes}`);
    } finally {
      fs.close(fd, () => {});
    }
  } catch (error) {
    log.warn(`evt=db-pre-migration-part-not-removed path=${file}: ${String(error)}`);
  }
}

/** The gateway's background job; `signal` is its close. Ends once no part file is left to watch. */
export async function removeLeftoverPartFiles(signal: AbortSignal, unchangedMs = PART_FILE_UNCHANGED_MS) {
  const backupsDir = path.join(resolveStateDir(), PRE_MIGRATION_COPY_DIRNAME);
  let watched = lookForPartFiles(backupsDir);
  while (watched.size > 0) {
    await sleepWithAbort(unchangedMs, signal);
    // Look and unlink in one synchronous step: no store of this process can start a copy in between.
    const now = lookForPartFiles(backupsDir);
    for (const [file, state] of now) {
      if (watched.get(file) === state) {
        removePartFile(file);
        now.delete(file);
      }
    }
    watched = now;
  }
}
