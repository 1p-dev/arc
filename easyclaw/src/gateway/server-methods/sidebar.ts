import { listSidebarChats, type SidebarChatCursor } from "../../sidebar/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

function requiredText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionalTextList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value;
}

function readCursor(value: unknown): SidebarChatCursor | null | undefined {
  if (value === undefined || value === null) return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const cursor = value as Record<string, unknown>;
  const sortAt = requiredText(cursor.sortAt);
  const sessionKey = requiredText(cursor.sessionKey);
  return sortAt && sessionKey ? { sortAt, sessionKey } : undefined;
}

export const sidebarHandlers: GatewayRequestHandlers = {
  "sidebar.chats.list": ({ params, respond }) => {
    const projectId = requiredText(params.projectId);
    const folderId =
      params.folderId === null ? null : requiredText(params.folderId);
    const cursor = readCursor(params.cursor);
    const limit =
      params.limit === undefined || (Number.isSafeInteger(params.limit) && Number(params.limit) > 0)
        ? (params.limit as number | undefined)
        : null;
    const excludeAgentIds = optionalTextList(params.excludeAgentIds);
    const excludeSessionKeyContains = optionalTextList(params.excludeSessionKeyContains);
    const allowSessionKeyContains = optionalTextList(params.allowSessionKeyContains);
    const prefetchFolderIds = optionalTextList(params.prefetchFolderIds);
    if (
      !projectId
      || (params.folderId !== null && !folderId)
      || (params.cursor !== undefined && params.cursor !== null && cursor === undefined)
      || limit === null
      || (params.excludeAgentIds !== undefined && excludeAgentIds === undefined)
      || (
        params.excludeSessionKeyContains !== undefined
        && excludeSessionKeyContains === undefined
      )
      || (
        params.allowSessionKeyContains !== undefined
        && allowSessionKeyContains === undefined
      )
      || (
        params.prefetchFolderIds !== undefined
        && prefetchFolderIds === undefined
      )
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "sidebar.chats.list requires projectId, folderId, and valid paging filters",
        ),
      );
      return;
    }

    try {
      respond(
        true,
        listSidebarChats({
          projectId,
          folderId,
          agentId: requiredText(params.agentId) ?? undefined,
          allProjects: params.allProjects === true,
          unreadOnly: params.unreadOnly === true,
          limit,
          cursor: cursor ?? undefined,
          includeFolderStats: params.includeFolderStats === true,
          prefetchFolderIds,
          excludeAgentIds,
          excludeSessionKeyContains,
          allowSessionKeyContains,
        }),
      );
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
