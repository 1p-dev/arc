import type { GatewayClient } from "@/gateway/client";
import type { ResponseFrame } from "@/gateway/types";
import {
  SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
  SIDEBAR_HIDDEN_KEY_FRAGMENTS,
} from "@/lib/sidebarSessions";

export type TrashedChat = {
  type: "chat";
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  deletedAt: string;
};

export type TrashProjectCount = { projectId: string; count: number };

const CHAT_TRASH_TYPE = "chat" as const;
const CHAT_TRASH_LIFECYCLE_ACTIONS = new Set([
  "delete",
  "purge",
  "reconcile",
  "restore",
  "restore_bulk",
  "trash",
  "trash_bulk",
]);

export function isChatTrashLifecycleAction(value: unknown): boolean {
  return typeof value === "string" && CHAT_TRASH_LIFECYCLE_ACTIONS.has(value);
}

type SessionGroupMember = {
  key: string;
  sessionId?: string;
  agentId?: string;
  parentKey?: string;
  parentRelation?: "spawnedBy" | "parentSessionKey";
  childKeys?: string[];
  label?: string;
  displayName?: string;
};

type SessionGroup = {
  activeKey?: string;
  members?: SessionGroupMember[];
};

type TrashTreeSeed = {
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionId?: string;
  agentId?: string;
  title?: string | null;
};

export const CHAT_TRASH_VISIBILITY_PARAMS = {
  excludeAgentIds: ["passthrough"],
  excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
  allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
} as const;

function responseMessage(response: ResponseFrame, fallback: string): string {
  if (response.error?.message) return response.error.message;
  const payload = response.payload;
  if (payload && typeof payload === "object") {
    const message = (payload as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return fallback;
}

function requireSuccessfulResponse(response: ResponseFrame, fallback: string): void {
  if (!response.ok) throw new Error(responseMessage(response, fallback));
}

function payloadFlag(response: ResponseFrame, key: string): boolean {
  return Boolean(
    response.payload
      && typeof response.payload === "object"
      && (response.payload as Record<string, unknown>)[key] === true,
  );
}

function payloadObject(response: ResponseFrame): Record<string, unknown> {
  return response.payload && typeof response.payload === "object"
    ? response.payload as Record<string, unknown>
    : {};
}

function sessionGroupSubtree(
  group: SessionGroup,
  fallback: { sessionKey: string; sessionId?: string; title?: string | null },
): { rootKey: string; items: TrashTreeSeed[] } {
  const rootKey = group.activeKey?.trim() || fallback.sessionKey;
  const byKey = new Map(
    (Array.isArray(group.members) ? group.members : [])
      .filter((member) => typeof member?.key === "string" && member.key.trim())
      .map((member) => [member.key, member]),
  );
  const items: TrashTreeSeed[] = [];
  const seen = new Set<string>();
  const queue = [rootKey];
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (seen.has(key)) continue;
    seen.add(key);
    const member = byKey.get(key);
    items.push({
      key,
      parentKey: member?.parentKey?.trim() || null,
      parentRelation: member?.parentRelation === "spawnedBy" || member?.parentRelation === "parentSessionKey"
        ? member.parentRelation
        : null,
      sessionId: member?.sessionId ?? (key === rootKey ? fallback.sessionId : undefined),
      agentId: member?.agentId,
      title: member?.displayName ?? member?.label ?? (key === rootKey ? fallback.title ?? null : null),
    });
    for (const childKey of member?.childKeys ?? []) {
      if (typeof childKey === "string" && childKey.trim()) queue.push(childKey.trim());
    }
  }
  return { rootKey, items };
}

async function syncChatTrashTree(
  gateway: GatewayClient,
  chat: { sessionKey: string; sessionId?: string; title?: string | null },
): Promise<{ rootKey: string; items: TrashedChat[] }> {
  let tree = sessionGroupSubtree({}, chat);
  let previousKeys = new Set(tree.items.map((item) => item.key));
  let stable = false;
  for (let round = 0; round < 8; round++) {
    for (const item of tree.items) {
      const abortResponse = await gateway.request("chat.abort", { sessionKey: item.key });
      requireSuccessfulResponse(abortResponse, "A linked chat could not be stopped safely.");
    }
    const groupResponse = await gateway.request("session_group.get", { key: tree.rootKey });
    requireSuccessfulResponse(groupResponse, "The linked chat tree could not be read.");
    tree = sessionGroupSubtree(payloadObject(groupResponse) as SessionGroup, chat);
    const currentKeys = new Set(tree.items.map((item) => item.key));
    stable = previousKeys.size === currentKeys.size
      && [...currentKeys].every((key) => previousKeys.has(key));
    previousKeys = currentKeys;
    if (stable) break;
  }
  if (!stable) {
    throw new Error("The linked chat tree kept changing and could not be moved safely.");
  }
  const moveResponse = await gateway.request("trash.move", {
    type: CHAT_TRASH_TYPE,
    key: tree.rootKey,
    items: tree.items,
  });
  requireSuccessfulResponse(moveResponse, "The linked chats could not be moved to Trash.");
  if (!payloadFlag(moveResponse, "moved")) {
    throw new Error("The chat no longer exists in the chat index.");
  }
  const items = payloadObject(moveResponse).items;
  return {
    rootKey: tree.rootKey,
    items: Array.isArray(items) ? items as TrashedChat[] : [],
  };
}

export function trashSubtreeRoots(chats: TrashedChat[]): TrashedChat[] {
  const keys = new Set(chats.map((chat) => chat.sessionKey));
  return chats.filter((chat) => !chat.parentKey || !keys.has(chat.parentKey));
}

function orderChatTree(items: TrashedChat[], deepestFirst: boolean): TrashedChat[] {
  const byKey = new Map(items.map((item) => [item.sessionKey, item]));
  const depthByKey = new Map<string, number>();
  const depth = (item: TrashedChat, ancestors = new Set<string>()): number => {
    const cached = depthByKey.get(item.sessionKey);
    if (cached !== undefined) return cached;
    if (ancestors.has(item.sessionKey)) return 0;
    const nextAncestors = new Set(ancestors).add(item.sessionKey);
    const parent = item.parentKey ? byKey.get(item.parentKey) : undefined;
    const value = parent ? depth(parent, nextAncestors) + 1 : 0;
    depthByKey.set(item.sessionKey, value);
    return value;
  };
  return [...items].sort((a, b) => deepestFirst ? depth(b) - depth(a) : depth(a) - depth(b));
}

export async function getChatTrashCount(gateway: GatewayClient): Promise<number> {
  const response = await gateway.request("trash.count", {
    type: CHAT_TRASH_TYPE,
    ...CHAT_TRASH_VISIBILITY_PARAMS,
  });
  requireSuccessfulResponse(response, "Trash could not be counted.");
  const count = response.payload && typeof response.payload === "object"
    ? Number((response.payload as { count?: unknown }).count ?? 0)
    : 0;
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export async function listTrashedChats(
  gateway: GatewayClient,
  projectId?: string,
): Promise<{ sessions: TrashedChat[]; total: number; projectCounts: TrashProjectCount[] }> {
  const response = await gateway.request("trash.list", {
    type: CHAT_TRASH_TYPE,
    ...CHAT_TRASH_VISIBILITY_PARAMS,
    ...(projectId ? { projectId } : {}),
    limit: 500,
    offset: 0,
  });
  requireSuccessfulResponse(response, "Trash could not be loaded.");
  const payload = response.payload && typeof response.payload === "object"
    ? response.payload as {
        items?: unknown;
        total?: unknown;
        projectCounts?: unknown;
      }
    : {};
  return {
    sessions: Array.isArray(payload.items) ? payload.items as TrashedChat[] : [],
    total: Number(payload.total ?? 0),
    projectCounts: Array.isArray(payload.projectCounts)
      ? payload.projectCounts as TrashProjectCount[]
      : [],
  };
}

export async function moveChatToTrash(gateway: GatewayClient, sessionKey: string): Promise<void> {
  await syncChatTrashTree(gateway, { sessionKey });
}

export async function prepareTrashedChatForView(
  gateway: GatewayClient,
  chat: {
    sessionKey: string;
    sessionId?: string;
    parentKey?: string | null;
    parentRelation?: "spawnedBy" | "parentSessionKey" | null;
  },
): Promise<void> {
  if (!chat.sessionId) return;
  const response = await gateway.request("sessions.repoint", {
    key: chat.sessionKey,
    sessionId: chat.sessionId,
    create: true,
    restoreDeletedArchive: true,
    ...(chat.parentKey && chat.parentRelation === "spawnedBy"
      ? { spawnedBy: chat.parentKey }
      : {}),
    ...(chat.parentKey && chat.parentRelation === "parentSessionKey"
      ? { parentSessionKey: chat.parentKey }
      : {}),
  });
  requireSuccessfulResponse(response, "The trashed chat could not be opened.");
  if (chat.parentKey && !payloadFlag(response, "linksVerified")) {
    throw new Error("The trashed chat's parent link could not be restored safely.");
  }
}

export async function restoreChatFromTrash(
  gateway: GatewayClient,
  chat: TrashedChat,
): Promise<number> {
  const tree = await syncChatTrashTree(gateway, chat);
  for (const item of orderChatTree(tree.items, false)) {
    if (!item.sessionId) {
      throw new Error(`The transcript identity for "${item.title?.trim() || item.sessionKey}" is missing, so the linked chat tree could not be restored safely.`);
    }
    await prepareTrashedChatForView(gateway, item);
  }
  const response = await gateway.request("trash.restore", {
    type: CHAT_TRASH_TYPE,
    key: tree.rootKey,
  });
  requireSuccessfulResponse(response, "The chat could not be restored.");
  if (!payloadFlag(response, "restored")) {
    throw new Error("The chat is no longer in Trash.");
  }
  const sessionKeys = payloadObject(response).sessionKeys;
  return Array.isArray(sessionKeys) ? sessionKeys.length : tree.items.length;
}

export async function permanentlyDeleteChat(
  gateway: GatewayClient,
  chat: { sessionKey: string; sessionId?: string; title?: string | null },
): Promise<number> {
  let tree = await syncChatTrashTree(gateway, chat);
  const verifiedSessionKeys = new Set<string>();
  let stable = false;
  for (let round = 0; round < 8; round++) {
    const pending = orderChatTree(
      tree.items.filter((item) => !verifiedSessionKeys.has(item.sessionKey)),
      true,
    );
    for (const item of pending) {
      if (!item.sessionId) {
        throw new Error(`The transcript identity for "${item.title?.trim() || item.sessionKey}" is missing, so permanent deletion could not be verified.`);
      }
      const deleteResponse = await gateway.request("sessions.delete", {
        key: item.sessionKey,
        purgeTranscript: true,
        sessionId: item.sessionId,
        ...(item.parentKey ? { parentKey: item.parentKey } : {}),
      });
      requireSuccessfulResponse(deleteResponse, "The chat files could not be permanently deleted.");
      const deletePayload = payloadObject(deleteResponse);
      if (
        deletePayload.storeVerified !== true
        || deletePayload.purgeVerified !== true
        || deletePayload.linksVerified !== true
      ) {
        throw new Error(`Permanent deletion could not be verified for "${item.title?.trim() || item.sessionKey}".`);
      }
      verifiedSessionKeys.add(item.sessionKey);
    }
    tree = await syncChatTrashTree(gateway, { sessionKey: tree.rootKey });
    stable = tree.items.every((item) => verifiedSessionKeys.has(item.sessionKey));
    if (stable) break;
  }
  if (!stable) {
    throw new Error("Linked chats kept appearing, so permanent deletion was stopped safely.");
  }

  const purgeResponse = await gateway.request("trash.purge", {
    type: CHAT_TRASH_TYPE,
    key: tree.rootKey,
    verifiedSessionKeys: [...verifiedSessionKeys],
  });
  requireSuccessfulResponse(purgeResponse, "The chat could not be removed from Trash.");
  if (!payloadFlag(purgeResponse, "purged")) {
    throw new Error("The chat is no longer in Trash.");
  }
  const sessionKeys = payloadObject(purgeResponse).sessionKeys;
  return Array.isArray(sessionKeys) ? sessionKeys.length : tree.items.length;
}
