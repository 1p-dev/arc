import type { DatabaseSync } from "node:sqlite";
import { queryInboxView } from "../channels/operator/inbox-query.js";
import type { OperatorRequest } from "../channels/operator/registry.js";
import { sessionIndexList } from "../chat-catalog/session-index.js";
import { chatIsCatalogued, readSessionTeamTree, type SessionTeamTree } from "../chat-catalog/session-team.js";
import { loadConfig } from "../config/config.js";
import { getStartupDegradedState } from "../infra/startup-degraded.js";
import { getJournalDb } from "../journal/database.js";
import { getSessionProjectId } from "../projects/store.js";
import { readArcDivisionNames } from "../sessions/arc-division-names.js";
import { newestArcChat } from "./newest-arc.js";
import { isPretendProject, pretendProjectIdsOf, pretendSettingNotSetUp } from "./pretend.js";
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
  /**
   * The operator inbox's requests that still wait, newest first, at most `limit` (`operator.listRequests`). Those
   * raised by chats of a pretend project are in only when `includePretend`: the pretend arc's Now shows them, and no
   * other arc's does (`channels/operator/pretend-origin.ts`).
   */
  pendingRequests: (limit: number, includePretend: boolean) => OperatorRequest[];
  /** Whether this chat is filed in a pretend project. */
  isPretendChat: (sessionKey: string) => boolean;
  /** Whether the config names this project as a pretend one (`pretend.ts`); throws when the config cannot be read. */
  isPretendProject: (projectId: string) => boolean;
  /** Whether the pretend setting was dropped at boot and not set again (`pretend.ts`): no project can be told pretend. */
  pretendSettingNotSetUp: () => boolean;
  /** The project's newest lead chat, the one its arc is read from, or null when it has none (`arc.target`). */
  newestChatOf: (projectId: string) => string | null;
  /** The top chat of the arc that wrote to the journal last, in any project but a pretend one, or null (`arc.target`). */
  newestArcChat: () => string | null;
  /** Stored display names for divisions in `rootKey`'s arc (`sessions/arc-division-names.ts`). */
  readDivisionNames?: (rootKey: string) => ReadonlyMap<string, string>;
};

export function defaultArcLiveDeps(): ArcLiveDeps {
  return {
    readTree: (sessionKey, limit) => readSessionTeamTree({ sessionKey, limit }),
    chatKnown: chatIsCatalogued,
    journalDb: getJournalDb,
    records: defaultRecordsSources,
    pendingRequests: (limit, includePretend) => queryInboxView({ view: "needs-you", limit, includePretend }).requests,
    isPretendChat: (sessionKey) => isPretendProject(getSessionProjectId(sessionKey)),
    isPretendProject: (projectId) => isPretendProject(projectId),
    pretendSettingNotSetUp: () => pretendSettingNotSetUp(getStartupDegradedState(), loadConfig()),
    newestArcChat: () =>
      newestArcChat(getJournalDb(), {
        projects: pretendProjectIdsOf(loadConfig()),
        skipChat: (chat) => isPretendProject(getSessionProjectId(chat)),
      }),
    newestChatOf: (projectId) =>
      sessionIndexList({
        projectId,
        helpers: "exclude",
        isArchived: false,
        orderBy: "updatedAt",
        order: "desc",
        limit: 1,
      })[0]?.sessionKey ?? null,
    readDivisionNames: readArcDivisionNames,
  };
}
