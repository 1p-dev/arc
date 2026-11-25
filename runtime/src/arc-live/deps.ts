import type { DatabaseSync } from "node:sqlite";
import { listOperatorRequests, type OperatorRequest } from "../channels/operator/registry.js";
import { chatIsCatalogued, readSessionTeamTree, type SessionTeamTree } from "../chat-catalog/session-team.js";
import { getJournalDb } from "../journal/database.js";
import { defaultRecordsSources, type RecordsSources } from "./records/sources.js";

/** Pending requests one read of the inbox walks before it stops and says it stopped. */
export const NEEDS_SCAN_ROWS = 500;

/** What the live arc's methods read, handed in so they are tested without a gateway. */
export type ArcLiveDeps = {
  /** The team tree under the chat's root, depth first, at most `limit` rows (`session_team.tree`). */
  readTree: (sessionKey: string, limit: number) => SessionTeamTree;
  /** Whether the chat catalogue holds a chat with this key: one point read, so asking costs the same for any key. */
  chatKnown: (sessionKey: string) => boolean;
  journalDb: () => DatabaseSync;
  /** Where `arc.records.list` looks and what it masks (`records/sources.ts`). */
  records: () => Promise<RecordsSources>;
  /** The operator inbox's requests that still wait, newest first, at most `limit` (`operator.listRequests`). */
  pendingRequests: (limit: number) => OperatorRequest[];
};

export function defaultArcLiveDeps(): ArcLiveDeps {
  return {
    readTree: (sessionKey, limit) => readSessionTeamTree({ sessionKey, limit }),
    chatKnown: chatIsCatalogued,
    journalDb: getJournalDb,
    records: defaultRecordsSources,
    pendingRequests: (limit) => listOperatorRequests({ status: "pending", limit }),
  };
}
