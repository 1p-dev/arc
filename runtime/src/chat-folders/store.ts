import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { listSidebarChats, type SidebarChatCursor, type SidebarChatPage } from "../sidebar/store.js";
import { updateUiPref } from "../ui-prefs/store.js";

export const MAX_CHAT_FOLDER_NAME_LENGTH = 40;
export const MAX_CHAT_FOLDER_ASSIGNMENTS_PER_CALL = 500;

export type ChatFolder = {
  id: string;
  name: string;
  collapsed?: boolean;
  parentId?: string | null;
};

export type ChatFoldersState = {
  folders: ChatFolder[];
  assign: Record<string, string>;
  pinnedOrder: string[];
  pinnedMode: "minimized" | "default" | "expanded";
  foldersHidden: boolean;
};

export type ChatFolderPosition = "before" | "after";

const EMPTY_CHAT_FOLDERS_STATE: ChatFoldersState = {
  folders: [],
  assign: {},
  pinnedOrder: [],
  pinnedMode: "default",
  foldersHidden: false,
};

function requiredText(value: string, code: string): string {
  const clean = value.trim();
  if (!clean) {
    throw new Error(code);
  }
  return clean;
}

function preferenceKey(projectId: string): string {
  return `chatFolders:${requiredText(projectId, "chat_folder_project_required")}`;
}

function cleanFolderName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, MAX_CHAT_FOLDER_NAME_LENGTH).trim();
}

function folderNameKey(name: string): string {
  return name.toLowerCase();
}

export function uniqueChatFolderName(
  folders: readonly ChatFolder[],
  requestedName: string,
  excludeId?: string,
): string | null {
  const clean = cleanFolderName(requestedName);
  if (!clean) {
    return null;
  }

  const taken = new Set(
    folders.filter((folder) => folder.id !== excludeId).map((folder) => folderNameKey(folder.name)),
  );
  if (!taken.has(folderNameKey(clean))) {
    return clean;
  }

  const numbered = clean.match(/^(.*)\s+(\d+)$/);
  const numberedSuffix = numbered ? Number.parseInt(numbered[2], 10) : 0;
  const base = numbered && numberedSuffix >= 2 ? numbered[1].trimEnd() : clean;
  let suffix = numberedSuffix >= 2 ? numberedSuffix + 1 : 2;
  while (true) {
    const suffixText = ` ${suffix}`;
    const candidate = `${base.slice(0, MAX_CHAT_FOLDER_NAME_LENGTH - suffixText.length).trimEnd()}${suffixText}`;
    if (!taken.has(folderNameKey(candidate))) {
      return candidate;
    }
    suffix += 1;
  }
}

export function chatFolderSubtreeIds(folders: readonly ChatFolder[], rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const folder of folders) {
    const parentId = folder.parentId ?? null;
    if (!parentId) {
      continue;
    }
    const entries = children.get(parentId) ?? [];
    entries.push(folder.id);
    children.set(parentId, entries);
  }

  const result = new Set<string>();
  const pending = [rootId];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (result.has(id)) {
      continue;
    }
    result.add(id);
    pending.push(...(children.get(id) ?? []));
  }
  return result;
}

export function coerceChatFoldersState(raw: unknown): ChatFoldersState {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<ChatFoldersState>) : {};
  const folders: ChatFolder[] = [];
  const ids = new Set<string>();
  if (Array.isArray(value.folders)) {
    for (const candidate of value.folders) {
      if (!candidate || typeof candidate !== "object") {
        continue;
      }
      const folder = candidate as Partial<ChatFolder>;
      const id = typeof folder.id === "string" ? folder.id.trim() : "";
      if (!id || ids.has(id)) {
        continue;
      }
      const name = uniqueChatFolderName(folders, typeof folder.name === "string" ? folder.name : "Folder");
      if (!name) {
        continue;
      }
      ids.add(id);
      folders.push({
        id,
        name,
        collapsed: folder.collapsed === true,
        parentId: typeof folder.parentId === "string" ? folder.parentId : null,
      });
    }
  }

  const assign: Record<string, string> = {};
  if (value.assign && typeof value.assign === "object" && !Array.isArray(value.assign)) {
    for (const [sessionKey, folderId] of Object.entries(value.assign)) {
      if (sessionKey.trim() && typeof folderId === "string") {
        assign[sessionKey] = folderId;
      }
    }
  }

  const pinnedOrder = Array.isArray(value.pinnedOrder)
    ? [...new Set(value.pinnedOrder.filter((entry): entry is string => typeof entry === "string" && !!entry.trim()))]
    : [];
  const pinnedMode = value.pinnedMode === "minimized" || value.pinnedMode === "expanded" ? value.pinnedMode : "default";
  return {
    folders,
    assign,
    pinnedOrder,
    pinnedMode,
    foldersHidden: value.foldersHidden === true,
  };
}

export function readChatFolders(projectId: string, db: DatabaseSync = getPlayerOneDb()): ChatFoldersState {
  const row = db.prepare("SELECT value_json FROM ui_preferences WHERE key = ?").get(preferenceKey(projectId)) as
    | { value_json: string }
    | undefined;
  if (!row) {
    return coerceChatFoldersState(EMPTY_CHAT_FOLDERS_STATE);
  }
  return coerceChatFoldersState(JSON.parse(row.value_json) as unknown);
}

function updateChatFolders(
  projectId: string,
  update: (state: ChatFoldersState, db: DatabaseSync) => ChatFoldersState,
  db: DatabaseSync = getPlayerOneDb(),
): ChatFoldersState {
  return updateUiPref(preferenceKey(projectId), (current) => update(coerceChatFoldersState(current), db), db);
}

function resolveFolderId(state: ChatFoldersState, value: string, code = "chat_folder_not_found"): string {
  const ref = requiredText(value, code);
  const byId = state.folders.find((folder) => folder.id === ref);
  if (byId) {
    return byId.id;
  }
  const key = folderNameKey(ref);
  const byName = state.folders.find((folder) => folderNameKey(folder.name) === key);
  if (byName) {
    return byName.id;
  }
  throw new Error(`${code}:${ref}`);
}

function newFolderId(folders: readonly ChatFolder[]): string {
  const taken = new Set(folders.map((folder) => folder.id));
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const id = randomUUID().slice(0, 8);
    if (!taken.has(id)) {
      return id;
    }
  }
  throw new Error("chat_folder_id_generation_failed");
}

function cleanSessionKeys(values: readonly string[]): string[] {
  const sessionKeys = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (sessionKeys.length === 0) {
    throw new Error("chat_folder_session_keys_required");
  }
  if (sessionKeys.length > MAX_CHAT_FOLDER_ASSIGNMENTS_PER_CALL) {
    throw new Error(`chat_folder_session_keys_limit:${MAX_CHAT_FOLDER_ASSIGNMENTS_PER_CALL}`);
  }
  return sessionKeys;
}

function assertSessionsInProject(sessionKeys: readonly string[], projectId: string, db: DatabaseSync): void {
  const found = new Map<string, string>();
  for (let offset = 0; offset < sessionKeys.length; offset += 400) {
    const batch = sessionKeys.slice(offset, offset + 400);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT chat.sessionKey,
                COALESCE(project.project_id, ?) AS projectId
           FROM session_index chat
      LEFT JOIN session_projects project ON project.session_key = chat.sessionKey
          WHERE chat.deletedAt IS NULL
            AND chat.sessionKey IN (${placeholders})`,
      )
      .all(DEFAULT_PROJECT_ID, ...batch) as Array<{ sessionKey: string; projectId: string }>;
    for (const row of rows) {
      found.set(row.sessionKey, row.projectId);
    }
  }

  const missing = sessionKeys.filter((sessionKey) => !found.has(sessionKey));
  if (missing.length > 0) {
    throw new Error(`chat_folder_sessions_not_found:${missing.join(",")}`);
  }
  const outside = sessionKeys.filter((sessionKey) => found.get(sessionKey) !== projectId);
  if (outside.length > 0) {
    throw new Error(`chat_folder_sessions_outside_project:${outside.join(",")}`);
  }
}

export function createChatFolder(
  projectId: string,
  input: {
    name: string;
    parent?: string | null;
    sessionKeys?: readonly string[];
  },
  db: DatabaseSync = getPlayerOneDb(),
): { state: ChatFoldersState; folder: ChatFolder } {
  let created: ChatFolder | null = null;
  const state = updateChatFolders(
    projectId,
    (current, transactionDb) => {
      const name = uniqueChatFolderName(current.folders, input.name);
      if (!name) {
        throw new Error("chat_folder_name_required");
      }
      const parentId = input.parent ? resolveFolderId(current, input.parent, "chat_folder_parent_not_found") : null;
      const sessionKeys = input.sessionKeys && input.sessionKeys.length > 0 ? cleanSessionKeys(input.sessionKeys) : [];
      if (sessionKeys.length > 0) {
        assertSessionsInProject(sessionKeys, projectId, transactionDb);
      }
      created = { id: newFolderId(current.folders), name, parentId };
      const assign = { ...current.assign };
      for (const sessionKey of sessionKeys) {
        assign[sessionKey] = created.id;
      }
      return {
        ...current,
        folders: [...current.folders, created],
        assign,
      };
    },
    db,
  );
  return { state, folder: created! };
}

export function renameChatFolder(
  projectId: string,
  folder: string,
  nameValue: string,
  db: DatabaseSync = getPlayerOneDb(),
): ChatFoldersState {
  return updateChatFolders(
    projectId,
    (state) => {
      const folderId = resolveFolderId(state, folder);
      const name = uniqueChatFolderName(state.folders, nameValue, folderId);
      if (!name) {
        throw new Error("chat_folder_name_required");
      }
      return {
        ...state,
        folders: state.folders.map((entry) => (entry.id === folderId ? { ...entry, name } : entry)),
      };
    },
    db,
  );
}

export function moveChatFolder(
  projectId: string,
  folder: string,
  parent: string | null,
  db: DatabaseSync = getPlayerOneDb(),
): ChatFoldersState {
  return updateChatFolders(
    projectId,
    (state) => {
      const folderId = resolveFolderId(state, folder);
      const parentId = parent ? resolveFolderId(state, parent, "chat_folder_parent_not_found") : null;
      if (folderId === parentId || (parentId && chatFolderSubtreeIds(state.folders, folderId).has(parentId))) {
        throw new Error("chat_folder_cycle");
      }
      return {
        ...state,
        folders: state.folders.map((entry) => {
          if (entry.id === folderId) {
            return { ...entry, parentId };
          }
          if (parentId && entry.id === parentId && entry.collapsed) {
            return { ...entry, collapsed: false };
          }
          return entry;
        }),
      };
    },
    db,
  );
}

export function reorderChatFolder(
  projectId: string,
  folder: string,
  target: string,
  position: ChatFolderPosition,
  db: DatabaseSync = getPlayerOneDb(),
): ChatFoldersState {
  return updateChatFolders(
    projectId,
    (state) => {
      const folderId = resolveFolderId(state, folder);
      const targetId = resolveFolderId(state, target, "chat_folder_target_not_found");
      if (folderId === targetId) {
        throw new Error("chat_folder_reorder_same_target");
      }
      const moved = state.folders.find((entry) => entry.id === folderId)!;
      const targetFolder = state.folders.find((entry) => entry.id === targetId)!;
      const validIds = new Set(state.folders.map((entry) => entry.id));
      const parentId = targetFolder.parentId && validIds.has(targetFolder.parentId) ? targetFolder.parentId : null;
      if (parentId && chatFolderSubtreeIds(state.folders, folderId).has(parentId)) {
        throw new Error("chat_folder_cycle");
      }

      const folders = state.folders.filter((entry) => entry.id !== folderId);
      const targetIndex = folders.findIndex((entry) => entry.id === targetId);
      folders.splice(targetIndex + (position === "after" ? 1 : 0), 0, { ...moved, parentId });
      return { ...state, folders };
    },
    db,
  );
}

export function deleteChatFolder(
  projectId: string,
  folder: string,
  db: DatabaseSync = getPlayerOneDb(),
): { state: ChatFoldersState; deletedFolderIds: string[]; unfiledSessionKeys: string[] } {
  let deletedFolderIds: string[] = [];
  let unfiledSessionKeys: string[] = [];
  const state = updateChatFolders(
    projectId,
    (current) => {
      const folderId = resolveFolderId(current, folder);
      const deleted = chatFolderSubtreeIds(current.folders, folderId);
      deletedFolderIds = [...deleted];
      const assign: Record<string, string> = {};
      for (const [sessionKey, assignedFolderId] of Object.entries(current.assign)) {
        if (deleted.has(assignedFolderId)) {
          unfiledSessionKeys.push(sessionKey);
        } else {
          assign[sessionKey] = assignedFolderId;
        }
      }
      return {
        ...current,
        folders: current.folders.filter((entry) => !deleted.has(entry.id)),
        assign,
      };
    },
    db,
  );
  return { state, deletedFolderIds, unfiledSessionKeys };
}

export function assignChatsToFolder(
  projectId: string,
  sessionKeyValues: readonly string[],
  folder: string | null,
  db: DatabaseSync = getPlayerOneDb(),
): ChatFoldersState {
  const sessionKeys = cleanSessionKeys(sessionKeyValues);
  return updateChatFolders(
    projectId,
    (state, transactionDb) => {
      assertSessionsInProject(sessionKeys, projectId, transactionDb);
      const folderId = folder ? resolveFolderId(state, folder) : null;
      const assign = { ...state.assign };
      for (const sessionKey of sessionKeys) {
        if (folderId) {
          assign[sessionKey] = folderId;
        } else {
          delete assign[sessionKey];
        }
      }
      return { ...state, assign };
    },
    db,
  );
}

export function listChatFolderChats(
  projectId: string,
  input: {
    folder?: string | null;
    limit?: number;
    cursor?: SidebarChatCursor;
  },
  db: DatabaseSync = getPlayerOneDb(),
): SidebarChatPage & { folderId: string | null } {
  const state = readChatFolders(projectId, db);
  const folderId = input.folder ? resolveFolderId(state, input.folder) : null;
  return {
    folderId,
    ...listSidebarChats(
      {
        projectId,
        folder: folderId ? { projectId, folderId } : null,
        limit: input.limit,
        cursor: input.cursor,
      },
      db,
    ),
  };
}

export function listChatFolders(
  projectId: string,
  db: DatabaseSync = getPlayerOneDb(),
): {
  projectId: string;
  folders: Array<ChatFolder & { directChatCount: number; directUnreadCount: number }>;
} {
  const state = readChatFolders(projectId, db);
  const folderStats =
    listSidebarChats(
      {
        projectId,
        folder: null,
        limit: 1,
        includeFolderStats: true,
      },
      db,
    ).folderStats ?? [];
  const folderStatsById = new Map(
    folderStats.filter((entry) => entry.projectId === projectId).map((entry) => [entry.folderId, entry] as const),
  );
  return {
    projectId,
    folders: state.folders.map((folder) => {
      const stats = folderStatsById.get(folder.id);
      return {
        ...folder,
        directChatCount: stats?.chatCount ?? 0,
        directUnreadCount: stats?.unreadCount ?? 0,
      };
    }),
  };
}
