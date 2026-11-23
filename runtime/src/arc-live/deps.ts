import type { DatabaseSync } from "node:sqlite";
import { readSessionTeamTree, type SessionTeamTree } from "../chat-catalog/session-team.js";
import { loadConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { loadSessionEntriesForKeys } from "../gateway/session-utils.js";
import { getJournalDb } from "../journal/database.js";
import { defaultRecordsSources, type RecordsSources } from "./records/sources.js";

/** What the live arc's methods read, handed in so they are tested without a gateway. */
export type ArcLiveDeps = {
  /** The team tree under the chat's root, depth first, at most `limit` rows (`session_team.tree`). */
  readTree: (sessionKey: string, limit: number) => SessionTeamTree;
  /** These sessions' rows, one bounded read. */
  loadEntries: (keys: readonly string[]) => Record<string, SessionEntry>;
  journalDb: () => DatabaseSync;
  /** Where `arc.records.list` looks and what it masks (`records/sources.ts`). */
  records: () => Promise<RecordsSources>;
};

export function defaultArcLiveDeps(): ArcLiveDeps {
  return {
    readTree: (sessionKey, limit) => readSessionTeamTree({ sessionKey, limit }),
    loadEntries: (keys) => loadSessionEntriesForKeys(keys, loadConfig()),
    journalDb: getJournalDb,
    records: defaultRecordsSources,
  };
}
