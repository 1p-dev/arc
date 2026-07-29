import { Type } from "@sinclair/typebox";

import {
  assignChatsToFolder,
  createChatFolder,
  deleteChatFolder,
  listChatFolderChats,
  listChatFolders,
  MAX_CHAT_FOLDER_ASSIGNMENTS_PER_CALL,
  moveChatFolder,
  renameChatFolder,
  reorderChatFolder,
} from "../../chat-folders/store.js";
import { loadConfig } from "../../config/config.js";
import { getSessionProjectId } from "../../projects/store.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult, readStringArrayParam, readStringParam, ToolInputError } from "./common.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./sessions-helpers.js";

const CHAT_FOLDER_ACTIONS = [
  "list",
  "list_chats",
  "create",
  "rename",
  "move",
  "reorder",
  "delete",
  "assign",
] as const;

const ChatFoldersToolSchema = Type.Object({
  action: stringEnum([...CHAT_FOLDER_ACTIONS], {
    description:
      "list folders, list_chats in one folder, create, rename, move into/out of a parent, reorder beside a target, delete a subtree, or assign chats.",
  }),
  folder: Type.Optional(
    Type.String({
      description:
        "Folder id or exact name. Omit for unfiled chats with list_chats or assign.",
    }),
  ),
  name: Type.Optional(
    Type.String({
      description: "create/rename: requested folder name. Names are unique within the Project.",
    }),
  ),
  parent: Type.Optional(
    Type.String({
      description:
        "create/move: parent folder id or exact name. Omit with move to return the folder to the top level.",
    }),
  ),
  target: Type.Optional(
    Type.String({
      description: "reorder: target folder id or exact name.",
    }),
  ),
  position: optionalStringEnum(["before", "after"], {
    description: "reorder: place the folder before or after the target.",
  }),
  sessionKeys: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: MAX_CHAT_FOLDER_ASSIGNMENTS_PER_CALL,
      description:
        "create/assign: exact chat session keys. create can make and fill a folder atomically.",
    }),
  ),
  confirm: Type.Optional(
    Type.Boolean({
      description:
        "delete: must be true after confirming removal of the folder subtree. Chats are kept and become unfiled.",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 100,
      description: "list_chats: page size. Defaults to the sidebar page size.",
    }),
  ),
  cursor: Type.Optional(
    Type.Object(
      {
        sortAt: Type.String(),
        sessionKey: Type.String(),
      },
      {
        additionalProperties: false,
        description: "list_chats: nextCursor from the previous page.",
      },
    ),
  ),
});

export type ChatFoldersToolDependencies = {
  loadConfig: typeof loadConfig;
  getSessionProjectId: typeof getSessionProjectId;
  listChatFolders: typeof listChatFolders;
  listChatFolderChats: typeof listChatFolderChats;
  createChatFolder: typeof createChatFolder;
  renameChatFolder: typeof renameChatFolder;
  moveChatFolder: typeof moveChatFolder;
  reorderChatFolder: typeof reorderChatFolder;
  deleteChatFolder: typeof deleteChatFolder;
  assignChatsToFolder: typeof assignChatsToFolder;
};

const DEFAULT_DEPENDENCIES: ChatFoldersToolDependencies = {
  loadConfig,
  getSessionProjectId,
  listChatFolders,
  listChatFolderChats,
  createChatFolder,
  renameChatFolder,
  moveChatFolder,
  reorderChatFolder,
  deleteChatFolder,
  assignChatsToFolder,
};

function requireSessionKey(
  agentSessionKey: string | undefined,
  dependencies: ChatFoldersToolDependencies,
): string {
  if (!agentSessionKey?.trim()) {
    throw new ToolInputError("chat_folders requires a current chat session");
  }
  const { mainKey, alias } = resolveMainSessionAlias(dependencies.loadConfig());
  return resolveInternalSessionKey({
    key: agentSessionKey,
    alias,
    mainKey,
  });
}

function readOptionalString(params: Record<string, unknown>, key: string): string | undefined {
  return readStringParam(params, key);
}

export function createChatFoldersTool(
  options?: { agentSessionKey?: string },
  dependencyOverrides: Partial<ChatFoldersToolDependencies> = {},
): AnyAgentTool {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  return {
    label: "Chat folders",
    name: "chat_folders",
    description:
      "Organise sidebar chats into project-specific nested folders. Actions: list folder ids, names, parents and direct counts; list_chats pages through one folder or unfiled chats; create, rename, move, reorder and delete folders; assign moves exact session keys into a folder or, when folder is omitted, back to unfiled. Folder names are trimmed to 40 characters and made project-wide unique with numeric suffixes. The tool is always scoped to this chat's current Project and rejects session keys from other Projects. Deleting a folder requires confirm=true, removes its descendants, and keeps every chat by moving it to unfiled. Pinned chats retain their folder assignment but appear in the separate Pinned section.",
    parameters: ChatFoldersToolSchema,
    execute: async (_toolCallId, rawArgs) => {
      const params = rawArgs as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const sessionKey = requireSessionKey(options?.agentSessionKey, dependencies);
      const projectId = dependencies.getSessionProjectId(sessionKey);

      switch (action) {
        case "list":
          return jsonResult(dependencies.listChatFolders(projectId));
        case "list_chats": {
          const folder = readOptionalString(params, "folder") ?? null;
          const limit =
            typeof params.limit === "number" && Number.isSafeInteger(params.limit)
              ? params.limit
              : undefined;
          const cursor =
            params.cursor && typeof params.cursor === "object" && !Array.isArray(params.cursor)
              ? params.cursor as { sortAt: string; sessionKey: string }
              : undefined;
          return jsonResult(
            dependencies.listChatFolderChats(projectId, { folder, limit, cursor }),
          );
        }
        case "create": {
          const name = readStringParam(params, "name", { required: true });
          const parent = readOptionalString(params, "parent") ?? null;
          const sessionKeys = readStringArrayParam(params, "sessionKeys");
          const result = dependencies.createChatFolder(projectId, {
            name,
            parent,
            sessionKeys,
          });
          return jsonResult({
            ok: true,
            projectId,
            folder: result.folder,
            assignedChatCount: sessionKeys?.length ?? 0,
          });
        }
        case "rename": {
          const folder = readStringParam(params, "folder", { required: true });
          const name = readStringParam(params, "name", { required: true });
          const state = dependencies.renameChatFolder(projectId, folder, name);
          return jsonResult({ ok: true, projectId, folders: state.folders });
        }
        case "move": {
          const folder = readStringParam(params, "folder", { required: true });
          const parent = readOptionalString(params, "parent") ?? null;
          const state = dependencies.moveChatFolder(projectId, folder, parent);
          return jsonResult({ ok: true, projectId, folders: state.folders });
        }
        case "reorder": {
          const folder = readStringParam(params, "folder", { required: true });
          const target = readStringParam(params, "target", { required: true });
          const position = readStringParam(params, "position", { required: true });
          if (position !== "before" && position !== "after") {
            throw new ToolInputError("position must be before or after");
          }
          const state = dependencies.reorderChatFolder(projectId, folder, target, position);
          return jsonResult({ ok: true, projectId, folders: state.folders });
        }
        case "delete": {
          if (params.confirm !== true) {
            throw new ToolInputError(
              "delete requires confirm=true after confirming the folder subtree",
            );
          }
          const folder = readStringParam(params, "folder", { required: true });
          const result = dependencies.deleteChatFolder(projectId, folder);
          return jsonResult({
            ok: true,
            projectId,
            deletedFolderIds: result.deletedFolderIds,
            unfiledChatCount: result.unfiledSessionKeys.length,
            unfiledSessionKeys: result.unfiledSessionKeys.slice(0, 100),
            unfiledSessionKeysTruncated: result.unfiledSessionKeys.length > 100,
          });
        }
        case "assign": {
          const sessionKeys = readStringArrayParam(params, "sessionKeys", { required: true });
          const folder = readOptionalString(params, "folder") ?? null;
          const state = dependencies.assignChatsToFolder(projectId, sessionKeys, folder);
          const folderId = folder ? state.assign[sessionKeys[0]] ?? null : null;
          return jsonResult({
            ok: true,
            projectId,
            folderId,
            assignedChatCount: sessionKeys.length,
          });
        }
        default:
          throw new ToolInputError(`unknown chat_folders action: ${action}`);
      }
    },
  };
}
