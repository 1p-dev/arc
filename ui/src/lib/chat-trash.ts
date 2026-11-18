import type { GatewayClient } from "@/gateway/client";
import type { ResponseFrame } from "@/gateway/types";
import {
  PASSTHROUGH_HIDDEN_KEY_FRAGMENT,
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
  generationIds: string[];
  lineageStatus: "complete" | "current_absent" | "ambiguous" | "probe_error";
};

export type TrashProjectCount = { projectId: string; count: number };

export type ListTrashedChatsOptions = {
  projectId?: string;
  limit?: number;
  skip?: number;
};

export type TrashedChatList = {
  sessions: TrashedChat[];
  total: number;
  projectCounts: TrashProjectCount[];
};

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

export type ChatTrashCandidate = {
  sessionKey: string;
  sessionId?: string;
  agentId?: string;
  title?: string | null;
};

export type ChatTrashSelectionRoot = ChatTrashCandidate & {
  selectedKeys: string[];
};

/**
 * Trash lists what has already been deleted, so a row nobody can see is a row
 * nobody can restore or purge. It takes the sidebar's STRUCTURAL hides -- a
 * subagent, a flowdown run and a cron run are not chats anywhere -- and drops
 * the passthrough one, which exists to keep infrastructure out of a list of
 * LIVE chats. A passthrough row only reaches Trash by a deliberate act, and it
 * has always been listed here; that does not change with the sidebar's rule.
 * The runtime's copy, which the agents' `trash` tool lists and counts by, is
 * TRASH_PAGE_VISIBILITY (runtime/src/trash/purge-scope.ts), pinned by its
 * ui-parity test.
 */
export const CHAT_TRASH_VISIBILITY_PARAMS = {
  excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS.filter(
    (fragment) => fragment !== PASSTHROUGH_HIDDEN_KEY_FRAGMENT,
  ),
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

async function readOptionalChatTrashSubtree(
  gateway: GatewayClient,
  sessionKey: string,
): Promise<{ rootKey: string; items: TrashedChat[]; alreadyAbsentCount: number } | null> {
  const response = await gateway.request("trash.subtree", {
    type: CHAT_TRASH_TYPE,
    key: sessionKey,
  });
  requireSuccessfulResponse(response, "The broken Trash record could not be read.");
  const items = payloadObject(response).items;
  if (!Array.isArray(items) || items.length === 0) return null;
  return { rootKey: sessionKey, items: items as TrashedChat[], alreadyAbsentCount: 0 };
}

async function readChatTrashSubtree(
  gateway: GatewayClient,
  sessionKey: string,
): Promise<{ rootKey: string; items: TrashedChat[]; alreadyAbsentCount: number }> {
  const tree = await readOptionalChatTrashSubtree(gateway, sessionKey);
  if (!tree) throw new Error("The chat is no longer in Trash.");
  return tree;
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

/**
 * Resolve overlapping selected chats before a destructive bulk operation.
 * If both a parent and one of its linked children were selected, only the
 * parent root is processed and it records every selected row it covers.
 */
export async function resolveChatTrashSelectionRoots(
  gateway: GatewayClient,
  chats: ChatTrashCandidate[],
): Promise<ChatTrashSelectionRoot[]> {
  const candidates = [...new Map(
    chats
      .filter((chat) => chat.sessionKey.trim())
      .map((chat) => [chat.sessionKey, chat]),
  ).values()];
  const trees: Array<{
    rootKey: string;
    keys: Set<string>;
    items: TrashTreeSeed[];
    fallback: ChatTrashCandidate;
  }> = [];

  for (let offset = 0; offset < candidates.length; offset += 8) {
    const batch = candidates.slice(offset, offset + 8);
    const batchTrees = await Promise.all(batch.map(async (chat) => {
      const response = await gateway.request("session_group.get", { key: chat.sessionKey });
      requireSuccessfulResponse(response, "A selected linked chat tree could not be read.");
      const tree = sessionGroupSubtree(payloadObject(response) as SessionGroup, chat);
      return {
        rootKey: tree.rootKey,
        keys: new Set(tree.items.map((item) => item.key)),
        items: tree.items,
        fallback: chat,
      };
    }));
    trees.push(...batchTrees);
  }

  const selectedKeys = new Set(candidates.map((chat) => chat.sessionKey));
  const rootTrees = trees.filter((tree, index) => !trees.some((other, otherIndex) => (
    otherIndex !== index
    && other.rootKey !== tree.rootKey
    && other.keys.has(tree.rootKey)
  )));
  const roots = new Map<string, ChatTrashSelectionRoot>();
  for (const tree of rootTrees) {
    const existing = roots.get(tree.rootKey);
    const rootItem = tree.items.find((item) => item.key === tree.rootKey);
    const matchingCandidate = candidates.find((chat) => chat.sessionKey === tree.rootKey);
    const covered = trees
      .filter((candidateTree) => (
        candidateTree.rootKey === tree.rootKey || tree.keys.has(candidateTree.rootKey)
      ))
      .flatMap((candidateTree) => [...candidateTree.keys])
      .filter((key) => selectedKeys.has(key));
    roots.set(tree.rootKey, {
      sessionKey: tree.rootKey,
      sessionId: matchingCandidate?.sessionId ?? rootItem?.sessionId ?? tree.fallback.sessionId,
      agentId: matchingCandidate?.agentId ?? rootItem?.agentId ?? tree.fallback.agentId,
      title: matchingCandidate?.title ?? rootItem?.title ?? tree.fallback.title,
      selectedKeys: [...new Set([...(existing?.selectedKeys ?? []), ...covered])],
    });
  }
  return [...roots.values()];
}

async function syncChatTrashTree(
  gateway: GatewayClient,
  chat: { sessionKey: string; sessionId?: string; title?: string | null },
): Promise<{ rootKey: string; items: TrashedChat[]; alreadyAbsentCount: number }> {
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
  const movePayload = payloadObject(moveResponse);
  if (movePayload.alreadyAbsent === true) {
    const alreadyAbsentKeys = new Set(
      Array.isArray(movePayload.alreadyAbsentKeys)
        ? movePayload.alreadyAbsentKeys.filter((key): key is string => typeof key === "string")
        : [],
    );
    if (
      alreadyAbsentKeys.size !== tree.items.length
      || tree.items.some((item) => !alreadyAbsentKeys.has(item.key))
    ) {
      throw new Error("The missing chat cleanup result did not match the linked chat tree.");
    }
    const absentIdentities = new Map(
      (Array.isArray(movePayload.alreadyAbsentItems) ? movePayload.alreadyAbsentItems : [])
        .filter((item): item is TrashTreeSeed => (
          Boolean(item)
          && typeof item === "object"
          && typeof (item as TrashTreeSeed).key === "string"
        ))
        .map((item) => [item.key, item]),
    );
    if (
      absentIdentities.size !== tree.items.length
      || tree.items.some((item) => !absentIdentities.has(item.key))
    ) {
      throw new Error("The missing chat identities did not match the linked chat tree.");
    }
    tree.items = tree.items.map((item) => {
      const identity = absentIdentities.get(item.key)!;
      return {
        ...item,
        sessionId: identity.sessionId ?? item.sessionId,
        agentId: identity.agentId ?? item.agentId,
        title: identity.title ?? item.title,
      };
    });
    const verifiedSessionKeys: string[] = [];
    for (const item of [...tree.items].reverse()) {
      if (item.sessionId === "") {
        // A chat created and never run: the runtime proved it unbound, so no
        // transcript exists to purge. trash.cleanupAbsent re-checks that and
        // removes the catalogue row.
        verifiedSessionKeys.push(item.key);
        continue;
      }
      if (!item.sessionId) {
        throw new Error(`The runtime identity for "${item.title?.trim() || item.key}" is missing, so stale chat cleanup could not be verified.`);
      }
      const deleteResponse = await gateway.request("sessions.delete", {
        key: item.key,
        purgeTranscript: true,
        sessionId: item.sessionId,
        internalDeleteKind: "stale_absent",
        ...(item.parentKey ? { parentKey: item.parentKey } : {}),
      });
      requireVerifiedDeleteResponse(deleteResponse, item.title?.trim() || item.key);
      if (payloadObject(deleteResponse).purgeOutcome !== "already_absent") {
        throw new Error(`The missing transcript returned for "${item.title?.trim() || item.key}"; cleanup stopped safely.`);
      }
      verifiedSessionKeys.push(item.key);
    }
    const cleanupResponse = await gateway.request("trash.cleanupAbsent", {
      type: CHAT_TRASH_TYPE,
      key: tree.rootKey,
      items: tree.items,
      verifiedSessionKeys,
    });
    requireSuccessfulResponse(cleanupResponse, "The stale chat metadata could not be cleaned up.");
    const cleanedKeys = new Set(
      Array.isArray(payloadObject(cleanupResponse).sessionKeys)
        ? (payloadObject(cleanupResponse).sessionKeys as unknown[])
          .filter((key): key is string => typeof key === "string")
        : [],
    );
    if (
      !payloadFlag(cleanupResponse, "cleaned")
      || cleanedKeys.size !== verifiedSessionKeys.length
      || verifiedSessionKeys.some((key) => !cleanedKeys.has(key))
    ) {
      throw new Error("The stale chat metadata cleanup could not be verified.");
    }
    return { rootKey: tree.rootKey, items: [], alreadyAbsentCount: tree.items.length };
  }
  if (!payloadFlag(moveResponse, "moved")) {
    throw new Error("The chat no longer exists in the chat index.");
  }
  const items = movePayload.items;
  return {
    rootKey: tree.rootKey,
    items: Array.isArray(items) ? items as TrashedChat[] : [],
    alreadyAbsentCount: 0,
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

async function deleteMatchingLiveChildrenForForcedTrash(
  gateway: GatewayClient,
  tree: { rootKey: string; items: TrashedChat[] },
  visitedForceKeys: ReadonlySet<string>,
): Promise<number> {
  const snapshotRoot = tree.items.find((item) => item.sessionKey === tree.rootKey);
  if (!snapshotRoot?.sessionId) return 0;

  // Children already in the Trash too: the live tree leaves them out, and the
  // parent's permanent delete still refuses while one of them exists.
  const groupResponse = await gateway.request("session_group.get", { key: tree.rootKey, includeTrashed: true });
  if (!groupResponse.ok) return 0;

  const group = payloadObject(groupResponse) as SessionGroup;
  const members = Array.isArray(group.members) ? group.members : [];
  const byKey = new Map(members.map((member) => [member.key, member]));
  const currentRoot = byKey.get(tree.rootKey);

  // A different current generation at the same key is not part of the
  // trashed tree. Force mode must preserve it and every child linked to it.
  if (currentRoot?.sessionId?.trim() !== snapshotRoot.sessionId) return 0;

  const directChildKeys = new Set([
    ...(currentRoot.childKeys ?? []),
    ...members
      .filter((member) => member.parentKey === tree.rootKey)
      .map((member) => member.key),
  ]);
  directChildKeys.delete(tree.rootKey);

  let deleted = 0;
  for (const childKey of directChildKeys) {
    const currentChild = byKey.get(childKey);
    const currentSessionId = currentChild?.sessionId?.trim();
    const childTrashTree = await readOptionalChatTrashSubtree(gateway, childKey);
    if (childTrashTree) {
      const childSnapshot = childTrashTree.items.find((item) => item.sessionKey === childKey);
      deleted += await permanentlyDeleteChat(
        gateway,
        {
          sessionKey: childKey,
          sessionId: childSnapshot?.sessionId,
          title: childSnapshot?.title ?? currentChild?.displayName ?? currentChild?.label ?? null,
        },
        {
          forceTrashGeneration: true,
          visitedForceKeys,
        },
      );
      if (childSnapshot?.sessionId === currentSessionId) continue;
    }

    // A force delete may encounter an old forward backlink whose child session,
    // Trash row and transcript identity are already gone. The runtime verifies
    // and omits that absent reference while deleting the captured parent.
    if (!currentSessionId) continue;

    deleted += await permanentlyDeleteChat(gateway, {
      sessionKey: childKey,
      sessionId: currentSessionId,
      title: currentChild?.displayName ?? currentChild?.label ?? null,
    });
  }
  return deleted;
}

function requireVerifiedDeleteResponse(response: ResponseFrame, title: string): void {
  requireSuccessfulResponse(response, "The chat files could not be permanently deleted.");
  const payload = payloadObject(response);
  const purgeOutcome = payload.purgeOutcome;
  if (
    payload.storeVerified !== true
    || payload.purgeVerified !== true
    || payload.linksVerified !== true
    || (purgeOutcome !== "deleted" && purgeOutcome !== "already_absent")
  ) {
    throw new Error(`Permanent deletion could not be verified for "${title}".`);
  }
}

/**
 * One `trash.count` round trip. With a `projectId` it is that project's count;
 * without one it is the instance total, which is what All projects shows.
 */
export async function getChatTrashCount(
  gateway: GatewayClient,
  options: { projectId?: string } = {},
): Promise<number> {
  const response = await gateway.request("trash.count", {
    type: CHAT_TRASH_TYPE,
    ...CHAT_TRASH_VISIBILITY_PARAMS,
    ...(options.projectId ? { projectId: options.projectId } : {}),
  });
  requireSuccessfulResponse(response, "Trash could not be counted.");
  const count = response.payload && typeof response.payload === "object"
    ? Number((response.payload as { count?: unknown }).count ?? 0)
    : 0;
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export async function listTrashedChats(
  gateway: GatewayClient,
  optionsOrProjectId: ListTrashedChatsOptions | string = {},
): Promise<TrashedChatList> {
  const options = typeof optionsOrProjectId === "string"
    ? { projectId: optionsOrProjectId }
    : optionsOrProjectId;
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 500)));
  const skip = Math.max(0, Math.floor(options.skip ?? 0));
  const response = await gateway.request("trash.list", {
    type: CHAT_TRASH_TYPE,
    ...CHAT_TRASH_VISIBILITY_PARAMS,
    ...(options.projectId ? { projectId: options.projectId } : {}),
    limit,
    skip,
  });
  requireSuccessfulResponse(response, "Trash could not be loaded.");
  const payload = response.payload && typeof response.payload === "object"
    ? response.payload as {
        items?: unknown;
        total?: unknown;
        projectCounts?: unknown;
      }
    : {};
  const total = Number(payload.total ?? 0);
  return {
    sessions: Array.isArray(payload.items) ? payload.items as TrashedChat[] : [],
    total: Number.isFinite(total) && total > 0 ? Math.floor(total) : 0,
    projectCounts: Array.isArray(payload.projectCounts)
      ? payload.projectCounts as TrashProjectCount[]
      : [],
  };
}

const COMPLETE_TRASH_LIST_ATTEMPTS = 3;
const COMPLETE_TRASH_LIST_MAX_PAGES = 10_000;

/**
 * Read a complete filtered Trash snapshot without making the visible list load
 * every row. Bulk actions use this before deriving subtree roots, so children
 * on later pages cannot be mistaken for independent chats.
 */
export async function listAllTrashedChats(
  gateway: GatewayClient,
  options: { projectId?: string; pageSize?: number } = {},
): Promise<TrashedChatList> {
  const pageSize = Math.min(500, Math.max(1, Math.floor(options.pageSize ?? 500)));

  for (let attempt = 0; attempt < COMPLETE_TRASH_LIST_ATTEMPTS; attempt++) {
    const sessions = new Map<string, TrashedChat>();
    let expectedTotal: number | null = null;
    let projectCounts: TrashProjectCount[] = [];
    let skip = 0;
    let stable = true;

    for (let page = 0; page < COMPLETE_TRASH_LIST_MAX_PAGES; page++) {
      const batch = await listTrashedChats(gateway, {
        projectId: options.projectId,
        limit: pageSize,
        skip,
      });
      projectCounts = batch.projectCounts;

      if (expectedTotal === null) {
        expectedTotal = batch.total;
      } else if (batch.total !== expectedTotal) {
        stable = false;
        break;
      }

      let added = 0;
      for (const chat of batch.sessions) {
        if (!sessions.has(chat.sessionKey)) added++;
        sessions.set(chat.sessionKey, chat);
      }

      const nextSkip = skip + batch.sessions.length;
      if (batch.sessions.length === 0 || nextSkip >= expectedTotal) {
        stable = sessions.size === expectedTotal;
        break;
      }
      if (added === 0) {
        stable = false;
        break;
      }
      skip = nextSkip;

      if (page === COMPLETE_TRASH_LIST_MAX_PAGES - 1) stable = false;
    }

    if (stable && expectedTotal !== null) {
      return {
        sessions: [...sessions.values()],
        total: expectedTotal,
        projectCounts,
      };
    }
  }

  throw new Error("Trash changed while the complete list was loading. Try again.");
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
  options: {
    forceTrashGeneration?: boolean;
    visitedForceKeys?: ReadonlySet<string>;
  } = {},
): Promise<number> {
  const forceTrashGeneration = options.forceTrashGeneration === true;
  const visitedForceKeys = new Set(options.visitedForceKeys);
  if (forceTrashGeneration) {
    if (visitedForceKeys.has(chat.sessionKey)) {
      throw new Error("The linked Trash tree contains a cycle and could not be deleted safely.");
    }
    visitedForceKeys.add(chat.sessionKey);
  }
  let tree = forceTrashGeneration
    ? await readChatTrashSubtree(gateway, chat.sessionKey)
    : await syncChatTrashTree(gateway, chat);
  if (tree.alreadyAbsentCount > 0) return tree.alreadyAbsentCount;
  let linkedDeleted = 0;
  if (forceTrashGeneration) {
    linkedDeleted = await deleteMatchingLiveChildrenForForcedTrash(
      gateway,
      tree,
      visitedForceKeys,
    );
    if (linkedDeleted > 0) {
      tree = await readChatTrashSubtree(gateway, tree.rootKey);
    }
  }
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
        trashEntityType: CHAT_TRASH_TYPE,
        ...(forceTrashGeneration ? { forceTrashGeneration: true } : {}),
        ...(item.parentKey ? { parentKey: item.parentKey } : {}),
      });
      requireVerifiedDeleteResponse(deleteResponse, item.title?.trim() || item.sessionKey);
      verifiedSessionKeys.add(item.sessionKey);
    }
    tree = forceTrashGeneration
      ? await readChatTrashSubtree(gateway, tree.rootKey)
      : await syncChatTrashTree(gateway, { sessionKey: tree.rootKey });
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
    ...(forceTrashGeneration ? { forceTrashGeneration: true } : {}),
  });
  requireSuccessfulResponse(purgeResponse, "The chat could not be removed from Trash.");
  if (!payloadFlag(purgeResponse, "purged")) {
    throw new Error("The chat is no longer in Trash.");
  }
  const sessionKeys = payloadObject(purgeResponse).sessionKeys;
  return linkedDeleted + (Array.isArray(sessionKeys) ? sessionKeys.length : tree.items.length);
}
