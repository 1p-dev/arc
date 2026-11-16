/**
 * Where the arc journal's database is: `<stateDir>/journal.db`.
 *
 * A leaf on purpose, as `orchestration-store-path.ts` is: the agent
 * protected-path guard sits in every agent tool's import graph and needs the
 * path to keep agents' file tools off it, not the connection. An agent that
 * could write the file could forge who wrote an entry.
 */

import { join } from "node:path";
import { playerOneStatePath } from "../canon/paths.js";

export const JOURNAL_DB_FILENAME = "journal.db";

export function resolveJournalDbFilePath(options: { stateDir?: string } = {}): string {
  return options.stateDir ? join(options.stateDir, JOURNAL_DB_FILENAME) : playerOneStatePath(JOURNAL_DB_FILENAME);
}
