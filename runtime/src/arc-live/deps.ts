import type { DatabaseSync } from "node:sqlite";
import { readSessionTeamTree, type SessionTeamTree } from "../chat-catalog/session-team.js";
import { getJournalDb } from "../journal/database.js";

/** What the live arc's methods read, handed in so they are tested without a gateway. */
export type ArcLiveDeps = {
  /** The team tree under the chat's root, depth first, at most `limit` rows (`session_team.tree`). */
  readTree: (sessionKey: string, limit: number) => SessionTeamTree;
  journalDb: () => DatabaseSync;
};

export function defaultArcLiveDeps(): ArcLiveDeps {
  return {
    readTree: (sessionKey, limit) => readSessionTeamTree({ sessionKey, limit }),
    journalDb: getJournalDb,
  };
}
