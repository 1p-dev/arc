import { readAgentCounts, withAgentCounts } from "../../sidebar/agent-count.js";
import { ensurePrimaryOwnerAdoptedForClient, resolveSidebarOperatorId } from "../../sidebar/operator-participation.js";
import {
  listSidebarChats,
  type SidebarChatCursor,
  type SidebarChatPage,
  type SidebarChatRow,
  type SidebarFolderRef,
} from "../../sidebar/store.js";
import { loadHarnessChatEntries, withChatHarness } from "../chat-harness.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { withholdsSessionTarget } from "../session-target-access.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

function requiredText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionalTextList(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value.map(requiredText);
  return entries.every((entry): entry is string => entry !== null) ? entries : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "boolean" ? value : undefined;
}

function readFolderRef(value: unknown): SidebarFolderRef | null | undefined {
  if (value === null) {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const ref = value as Record<string, unknown>;
  const projectId = requiredText(ref.projectId);
  const folderId = requiredText(ref.folderId);
  return projectId && folderId ? { projectId, folderId } : undefined;
}

function readFolderRefs(value: unknown): SidebarFolderRef[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const refs = value.map(readFolderRef);
  return refs.every((ref): ref is SidebarFolderRef => ref !== null && ref !== undefined) ? refs : undefined;
}

function readCursor(value: unknown): SidebarChatCursor | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const cursor = value as Record<string, unknown>;
  const sortAt = requiredText(cursor.sortAt);
  const sessionKey = requiredText(cursor.sessionKey);
  return sortAt && sessionKey ? { sortAt, sessionKey } : undefined;
}

const rowsOf = (page: SidebarChatPage): SidebarChatRow[] =>
  [page, ...(page.folderPages ?? [])].flatMap((part) => part.sessions);

/** The page with every row changed, those of its bundled folder pages included. */
function withRows(page: SidebarChatPage, change: (rows: SidebarChatRow[]) => SidebarChatRow[]): SidebarChatPage {
  return {
    ...page,
    sessions: change(page.sessions),
    ...(page.folderPages
      ? { folderPages: page.folderPages.map((folder) => ({ ...folder, sessions: change(folder.sessions) })) }
      : {}),
  };
}

/** The page with the harness each chat runs on, from one lookup for all of its rows. */
function withHarnesses(page: SidebarChatPage): SidebarChatPage {
  const entries = loadHarnessChatEntries([...new Set(rowsOf(page).map((row) => row.sessionKey))]);
  return withRows(page, (rows) => rows.map((row) => withChatHarness(row, row.sessionKey, entries)));
}

/** The page with the number of agents in each chat, from one query for all of its rows. */
function withPageAgentCounts(page: SidebarChatPage): SidebarChatPage {
  const counts = readAgentCounts(rowsOf(page).map((row) => row.sessionKey));
  return withRows(page, (rows) => withAgentCounts(rows, counts));
}

/** What cannot be asked together with `pinnedOnly`: each would change which chats are pinned here, or their order. */
const NOT_WITH_PINNED_ONLY = [
  "participated",
  "kinds",
  "unreadOnly",
  "unreadState",
  "includePinned",
  "excludeSessionKeyContains",
  "allowSessionKeyContains",
  "includeFolderStats",
  "prefetchFolders",
] as const;

export const sidebarHandlers: GatewayRequestHandlers = {
  "sidebar.chats.list": async ({ params, respond, client }) => {
    const projectId = requiredText(params.projectId);
    const folder = readFolderRef(params.folder);
    const agentId = params.agentId === undefined ? undefined : requiredText(params.agentId);
    const allProjectsValue = optionalBoolean(params.allProjects);
    const allProjectFoldersValue = optionalBoolean(params.allProjectFolders);
    const unreadOnlyValue = optionalBoolean(params.unreadOnly);
    const includeFolderStatsValue = optionalBoolean(params.includeFolderStats);
    const participatedValue = optionalBoolean(params.participated);
    const includePinnedValue = optionalBoolean(params.includePinned);
    const pinnedOnlyValue = optionalBoolean(params.pinnedOnly);
    const allProjects = allProjectsValue ?? false;
    const allProjectFolders = allProjectFoldersValue ?? false;
    const cursor = readCursor(params.cursor);
    const limit =
      params.limit === undefined || (Number.isSafeInteger(params.limit) && Number(params.limit) > 0)
        ? (params.limit as number | undefined)
        : null;
    const excludeAgentIds = optionalTextList(params.excludeAgentIds);
    const excludeSessionKeyContains = optionalTextList(params.excludeSessionKeyContains);
    const allowSessionKeyContains = optionalTextList(params.allowSessionKeyContains);
    const prefetchFolders = readFolderRefs(params.prefetchFolders);
    const kinds = optionalTextList(params.kinds);
    const unreadStateRaw = params.unreadState === undefined ? undefined : requiredText(params.unreadState);
    const unreadState = unreadStateRaw === "unread" || unreadStateRaw === "read" ? unreadStateRaw : undefined;
    if (
      !projectId ||
      folder === undefined ||
      (params.agentId !== undefined && agentId === null) ||
      (params.allProjects !== undefined && allProjectsValue === undefined) ||
      (params.allProjectFolders !== undefined && allProjectFoldersValue === undefined) ||
      (params.unreadOnly !== undefined && unreadOnlyValue === undefined) ||
      (params.includeFolderStats !== undefined && includeFolderStatsValue === undefined) ||
      (params.participated !== undefined && participatedValue === undefined) ||
      (params.includePinned !== undefined && includePinnedValue === undefined) ||
      (params.pinnedOnly !== undefined && pinnedOnlyValue === undefined) ||
      (pinnedOnlyValue === true &&
        (folder !== null || NOT_WITH_PINNED_ONLY.some((name) => params[name] !== undefined))) ||
      (!allProjectFolders && folder !== null && folder.projectId !== projectId) ||
      (!allProjectFolders && prefetchFolders?.some((entry) => entry.projectId !== projectId) === true) ||
      params.folderId !== undefined ||
      params.prefetchFolderIds !== undefined ||
      (params.cursor !== undefined && params.cursor !== null && cursor === undefined) ||
      limit === null ||
      (params.excludeAgentIds !== undefined && excludeAgentIds === undefined) ||
      (params.excludeSessionKeyContains !== undefined && excludeSessionKeyContains === undefined) ||
      (params.allowSessionKeyContains !== undefined && allowSessionKeyContains === undefined) ||
      (params.prefetchFolders !== undefined && prefetchFolders === undefined) ||
      (params.kinds !== undefined && kinds === undefined) ||
      (params.unreadState !== undefined && unreadState === undefined)
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "sidebar.chats.list requires projectId, folder, and valid paging filters",
        ),
      );
      return;
    }

    try {
      // Both say when the caller last wrote in a chat: My chats lists by it, the pinned rows only carry it.
      const readsOwnTimes = participatedValue === true || pinnedOnlyValue === true;
      if (readsOwnTimes) {
        await ensurePrimaryOwnerAdoptedForClient(client);
      }
      const operatorId = readsOwnTimes ? resolveSidebarOperatorId(client) : undefined;
      if (participatedValue === true && operatorId === null) {
        // Software callers never view `__owner__` or another person's My chats.
        respond(true, {
          sessions: [],
          nextCursor: null,
          ...(includeFolderStatsValue ? { folderStats: [] } : {}),
          ...(prefetchFolders
            ? {
                folderPages: prefetchFolders.map((ref) => ({
                  ...ref,
                  sessions: [],
                  nextCursor: null,
                })),
              }
            : {}),
        });
        return;
      }
      const listed = listSidebarChats({
        projectId,
        folder,
        agentId: agentId ?? undefined,
        allProjects,
        allProjectFolders,
        unreadOnly: unreadOnlyValue ?? false,
        kinds,
        unreadState,
        ...(participatedValue === true && operatorId ? { participatedByOperatorId: operatorId } : {}),
        ...(includePinnedValue === true ? { includePinned: true } : {}),
        ...(pinnedOnlyValue === true ? { pinnedOnly: true, lastWrittenByOperatorId: operatorId } : {}),
        limit,
        cursor: cursor ?? undefined,
        includeFolderStats: includeFolderStatsValue ?? false,
        prefetchFolders,
        excludeAgentIds,
        excludeSessionKeyContains,
        allowSessionKeyContains,
      });
      const page = withPageAgentCounts(listed);
      respond(true, withholdsSessionTarget(client) ? page : withHarnesses(page));
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
