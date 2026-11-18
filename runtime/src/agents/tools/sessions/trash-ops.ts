/**
 * The typed Trash's chat operations, run over the loopback gateway: resolve a
 * chat's linked tree, move it to the Trash, restore it from its immutable
 * proof, or delete it permanently. Every agent surface that touches the Trash
 * calls these: `oc_sessions_delete`, `oc_sessions_restore_from_trash` and
 * `oc_sessions_batch` (session-recovery.ts), and the `trash` tool and the purge
 * its card applies (trash-tool.ts, trash-purge.ts). The Trash page runs the
 * same gateway methods in the same order from the browser
 * (ui/src/lib/chat-trash.ts).
 */

import type { LoopbackGatewayClient } from "../../../gateway/loopback/client.js";
import { getTrashItem } from "../../../trash/store.js";

export type SessionDeleteMode = "trash" | "permanent" | "force_permanent";

export function sessionDeleteMode(value: unknown): SessionDeleteMode {
  return value === "permanent" || value === "force_permanent" ? value : "trash";
}

type TrashTreeItem = {
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionId?: string;
  generationIds?: string[];
  lineageStatus?: "complete" | "current_absent" | "ambiguous" | "probe_error";
  agentId?: string;
  title?: string | null;
};

function orderTrashTree(items: TrashTreeItem[], childrenFirst: boolean): TrashTreeItem[] {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const depthMemo = new Map<string, number>();
  const depth = (item: TrashTreeItem, visiting = new Set<string>()): number => {
    const cached = depthMemo.get(item.key);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(item.key)) {
      return 0;
    }
    const nextVisiting = new Set(visiting).add(item.key);
    const parent = item.parentKey ? byKey.get(item.parentKey) : undefined;
    const value = parent ? depth(parent, nextVisiting) + 1 : 0;
    depthMemo.set(item.key, value);
    return value;
  };
  return [...items].toSorted((left, right) => {
    const difference = depth(left) - depth(right);
    return (childrenFirst ? -difference : difference) || left.key.localeCompare(right.key);
  });
}

async function resolveTrashTree(
  c: LoopbackGatewayClient,
  requestedKey: string,
): Promise<{ rootKey: string; items: TrashTreeItem[] }> {
  let rootKey = requestedKey;
  let items: TrashTreeItem[] = [
    {
      key: requestedKey,
      parentKey: null,
      parentRelation: null,
    },
  ];
  let previousKeys = new Set(items.map((item) => item.key));
  for (let round = 0; round < 8; round++) {
    for (const item of items) {
      await c.request("chat.abort", { sessionKey: item.key });
    }
    const group = await c.request<{
      activeKey?: string;
      members?: Array<{
        key?: string;
        sessionId?: string;
        agentId?: string;
        parentKey?: string;
        parentRelation?: "spawnedBy" | "parentSessionKey";
        childKeys?: string[];
        label?: string;
        displayName?: string;
      }>;
    }>("session_group.get", { key: rootKey });
    rootKey = group?.activeKey?.trim() || rootKey;
    const byKey = new Map(
      (group?.members ?? [])
        .filter((member) => typeof member.key === "string" && member.key.trim())
        .map((member) => [member.key!, member]),
    );
    items = [];
    const seen = new Set<string>();
    const queue = [rootKey];
    while (queue.length > 0) {
      const key = queue.shift()!;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const member = byKey.get(key);
      items.push({
        key,
        parentKey: member?.parentKey?.trim() || null,
        parentRelation: member?.parentRelation ?? null,
        sessionId: member?.sessionId,
        agentId: member?.agentId,
        title: member?.displayName ?? member?.label ?? null,
      });
      for (const childKey of member?.childKeys ?? []) {
        if (typeof childKey === "string" && childKey.trim()) {
          queue.push(childKey.trim());
        }
      }
    }
    for (const item of items) {
      if (item.sessionId) {
        continue;
      }
      const indexed = await c.request<{
        session?: {
          sessionId?: string;
          agentId?: string;
          title?: string | null;
        } | null;
      }>("session_index.get", { sessionKey: item.key });
      const row = indexed?.session;
      const sessionId = row?.sessionId?.trim();
      if (sessionId) {
        item.sessionId = sessionId;
      }
      if (!item.agentId && row?.agentId?.trim()) {
        item.agentId = row.agentId.trim();
      }
      if (!item.title && row?.title) {
        item.title = row.title;
      }
    }
    const currentKeys = new Set(items.map((item) => item.key));
    const stable =
      previousKeys.size === currentKeys.size && [...currentKeys].every((itemKey) => previousKeys.has(itemKey));
    if (stable) {
      return { rootKey, items };
    }
    previousKeys = currentKeys;
  }
  throw new Error("chat_tree_did_not_quiesce");
}

/**
 * A purge deletes only what its card counted: a tree naming any other chat (a live one linked under it, or one
 * trashed under it since the card) is refused before it is moved, and again before anything is deleted. Absent for
 * every other caller, which deletes the tree as it finds it.
 */
function refuseUncounted(items: readonly { key: string }[], expectedKeys: ReadonlySet<string> | undefined): void {
  const extra = expectedKeys ? items.map((item) => item.key).filter((key) => !expectedKeys.has(key)) : [];
  if (extra.length > 0) {
    throw new Error(`trash_purge_tree_uncounted:${extra.join(",")}`);
  }
}

async function syncTrashTree(c: LoopbackGatewayClient, key: string, expectedKeys?: ReadonlySet<string>) {
  const resolved = await resolveTrashTree(c, key);
  refuseUncounted(resolved.items, expectedKeys);
  const moved = await c.request<{
    moved?: boolean;
    items?: TrashTreeItem[];
    alreadyAbsent?: boolean;
    alreadyAbsentKeys?: string[];
    alreadyAbsentItems?: TrashTreeItem[];
  }>("trash.move", {
    type: "chat",
    key: resolved.rootKey,
    items: resolved.items,
  });
  const alreadyAbsentKeys = Array.isArray(moved?.alreadyAbsentKeys)
    ? moved.alreadyAbsentKeys
        .filter((candidate): candidate is string => typeof candidate === "string")
        .map((candidate) => candidate.trim())
        .filter(Boolean)
    : [];
  if (moved?.alreadyAbsent === true) {
    const expected = new Set(resolved.items.map((item) => item.key));
    const actual = new Set(alreadyAbsentKeys);
    if (
      expected.size === 0 ||
      actual.size !== expected.size ||
      [...expected].some((sessionKey) => !actual.has(sessionKey))
    ) {
      throw new Error("trash_already_absent_tree_unverified");
    }
    const identities = new Map(
      (Array.isArray(moved.alreadyAbsentItems) ? moved.alreadyAbsentItems : [])
        .filter((item) => item && typeof item.key === "string" && item.key.trim())
        .map((item) => [item.key.trim(), item]),
    );
    if (identities.size !== expected.size || [...expected].some((sessionKey) => !identities.has(sessionKey))) {
      throw new Error("trash_already_absent_identities_unverified");
    }
    resolved.items = resolved.items.map((item) => ({
      ...item,
      ...identities.get(item.key),
      key: item.key,
    }));
  }
  const items = moved?.alreadyAbsent === true ? resolved.items : Array.isArray(moved?.items) ? moved.items : [];
  refuseUncounted(items, expectedKeys);
  return {
    rootKey: resolved.rootKey,
    moved: moved?.moved === true,
    alreadyAbsent: moved?.alreadyAbsent === true,
    alreadyAbsentKeys,
    items,
  };
}

async function readExistingTrashTree(c: LoopbackGatewayClient, key: string) {
  const payload = await c.request<{ items?: TrashTreeItem[] }>("trash.subtree", {
    type: "chat",
    key,
  });
  const items = Array.isArray(payload?.items) ? payload.items : [];
  if (items.length === 0) {
    throw new Error(`trash_snapshot_missing:${key}`);
  }
  return {
    rootKey: key,
    moved: false,
    alreadyAbsent: false,
    alreadyAbsentKeys: [] as string[],
    items,
  };
}

async function verifyAlreadyAbsentTree(c: LoopbackGatewayClient, items: TrashTreeItem[]): Promise<void> {
  for (const item of orderTrashTree(items, true)) {
    if (item.sessionId === "") {
      // A chat created and never run: the runtime proved it unbound, so no
      // transcript exists to purge. trash.cleanupAbsent re-checks that and
      // removes the catalogue row.
      continue;
    }
    if (!item.sessionId) {
      throw new Error(`missing_session_id:${item.key}`);
    }
    const deleted = await c.request<{
      storeVerified?: boolean;
      purgeVerified?: boolean;
      linksVerified?: boolean;
      purgeOutcome?: "deleted" | "already_absent" | "unverified";
    }>("sessions.delete", {
      key: item.key,
      purgeTranscript: true,
      sessionId: item.sessionId,
      internalDeleteKind: "stale_absent",
      ...(item.parentKey ? { parentKey: item.parentKey } : {}),
    });
    if (
      deleted?.storeVerified !== true ||
      deleted?.purgeVerified !== true ||
      deleted?.linksVerified !== true ||
      deleted?.purgeOutcome !== "already_absent"
    ) {
      throw new Error(`already_absent_delete_unverified:${item.key}:${deleted?.purgeOutcome ?? "missing_outcome"}`);
    }
  }
}

export async function runRestoreFromTrashOp(
  c: LoopbackGatewayClient,
  key: string,
): Promise<{ canonicalKey: string; restoredSessionKeys: string[] }> {
  if (!getTrashItem("chat", key)) {
    return { canonicalKey: key, restoredSessionKeys: [] };
  }

  const tree = await syncTrashTree(c, key);
  if (tree.items.length === 0) {
    throw new Error(`trash_snapshot_missing:${key}`);
  }

  for (const item of orderTrashTree(tree.items, false)) {
    if (!item.sessionId) {
      throw new Error(`trash_proof_missing_session_id:${item.key}`);
    }
    if (!item.generationIds?.includes(item.sessionId)) {
      throw new Error(`trash_proof_missing_current_generation:${item.key}`);
    }
    const restored = await c.request<{ sessionId?: string; linksVerified?: boolean }>("sessions.repoint", {
      key: item.key,
      sessionId: item.sessionId,
      create: true,
      restoreDeletedArchive: true,
      ...(item.parentKey && item.parentRelation === "spawnedBy" ? { spawnedBy: item.parentKey } : {}),
      ...(item.parentKey && item.parentRelation === "parentSessionKey" ? { parentSessionKey: item.parentKey } : {}),
    });
    if (restored?.sessionId && restored.sessionId !== item.sessionId) {
      throw new Error(`trash_restore_generation_conflict:${item.key}`);
    }
    if (item.parentKey && restored?.linksVerified !== true) {
      throw new Error(`trash_restore_parent_link_unverified:${item.key}`);
    }
  }

  const restored = await c.request<{ restored?: boolean; sessionKeys?: string[] }>("trash.restore", {
    type: "chat",
    key: tree.rootKey,
  });
  const restoredSessionKeys = Array.isArray(restored?.sessionKeys)
    ? restored.sessionKeys.filter((candidate): candidate is string => typeof candidate === "string")
    : [];
  const expected = new Set(tree.items.map((item) => item.key));
  const actual = new Set(restoredSessionKeys);
  if (
    restored?.restored !== true ||
    actual.size !== expected.size ||
    [...expected].some((sessionKey) => !actual.has(sessionKey))
  ) {
    throw new Error("trash_restore_tree_unverified");
  }
  return { canonicalKey: tree.rootKey, restoredSessionKeys };
}

/**
 * Move a chat to Trash, or permanently remove its store/transcript/index data.
 * The mode is explicit at this boundary; every caller defaults to reversible
 * Trash unless it deliberately passes `permanent`. `expectedKeys` is a purge's
 * count: a tree naming any other chat is refused before it is deleted.
 */
export async function runDeleteOp(
  c: LoopbackGatewayClient,
  key: string,
  mode: SessionDeleteMode,
  expectedKeys?: ReadonlySet<string>,
): Promise<{
  canonicalKey: string;
  storeDeleted: boolean;
  indexDeleted: boolean;
  alreadyAbsent: boolean;
}> {
  const forceTrashGeneration = mode === "force_permanent";
  let tree = forceTrashGeneration ? await readExistingTrashTree(c, key) : await syncTrashTree(c, key, expectedKeys);
  if (tree.alreadyAbsent) {
    await verifyAlreadyAbsentTree(c, tree.items);
    const verifiedSessionKeys = tree.items.map((item) => item.key);
    const cleaned = await c.request<{ cleaned?: boolean; sessionKeys?: string[] }>("trash.cleanupAbsent", {
      type: "chat",
      key: tree.rootKey,
      items: tree.items,
      verifiedSessionKeys,
    });
    const cleanedKeys = new Set(
      Array.isArray(cleaned?.sessionKeys)
        ? cleaned.sessionKeys.filter((candidate): candidate is string => typeof candidate === "string")
        : [],
    );
    if (
      cleaned?.cleaned !== true ||
      cleanedKeys.size !== verifiedSessionKeys.length ||
      verifiedSessionKeys.some((sessionKey) => !cleanedKeys.has(sessionKey))
    ) {
      throw new Error("trash_absent_cleanup_unverified");
    }
    return {
      canonicalKey: tree.rootKey,
      storeDeleted: true,
      indexDeleted: true,
      alreadyAbsent: true,
    };
  }
  if (mode === "trash") {
    return {
      canonicalKey: tree.rootKey,
      storeDeleted: false,
      indexDeleted: tree.moved,
      alreadyAbsent: false,
    };
  }

  const verifiedSessionKeys = new Set<string>();
  let stable = false;
  for (let round = 0; round < 8; round++) {
    const pending = orderTrashTree(
      tree.items.filter((item) => !verifiedSessionKeys.has(item.key)),
      true,
    );
    for (const item of pending) {
      if (!item.sessionId) {
        throw new Error(`missing_session_id:${item.key}`);
      }
      if (!item.generationIds?.includes(item.sessionId)) {
        throw new Error(`trash_proof_missing_current_generation:${item.key}`);
      }
      const deleted = await c.request<{
        storeVerified?: boolean;
        purgeVerified?: boolean;
        linksVerified?: boolean;
        purgeOutcome?: "deleted" | "already_absent" | "unverified";
      }>("sessions.delete", {
        key: item.key,
        purgeTranscript: true,
        sessionId: item.sessionId,
        trashEntityType: "chat",
        ...(forceTrashGeneration ? { forceTrashGeneration: true } : {}),
        ...(item.parentKey ? { parentKey: item.parentKey } : {}),
      });
      if (
        deleted?.storeVerified !== true ||
        deleted?.purgeVerified !== true ||
        deleted?.linksVerified !== true ||
        (deleted?.purgeOutcome !== "deleted" && deleted?.purgeOutcome !== "already_absent")
      ) {
        throw new Error(`permanent_delete_unverified:${item.key}:${deleted?.purgeOutcome ?? "missing_outcome"}`);
      }
      verifiedSessionKeys.add(item.key);
    }
    tree = forceTrashGeneration
      ? await readExistingTrashTree(c, tree.rootKey)
      : await syncTrashTree(c, tree.rootKey, expectedKeys);
    stable = tree.items.every((item) => verifiedSessionKeys.has(item.key));
    if (stable) {
      break;
    }
  }
  if (!stable) {
    throw new Error("permanent_delete_tree_did_not_quiesce");
  }
  const purged = await c.request<{ purged?: boolean; sessionKeys?: string[] }>("trash.purge", {
    type: "chat",
    key: tree.rootKey,
    verifiedSessionKeys: [...verifiedSessionKeys],
    ...(forceTrashGeneration ? { forceTrashGeneration: true } : {}),
  });
  const purgedKeys = new Set(
    Array.isArray(purged?.sessionKeys)
      ? purged.sessionKeys.filter((candidate): candidate is string => typeof candidate === "string")
      : [],
  );
  if (
    purged?.purged !== true ||
    purgedKeys.size !== verifiedSessionKeys.size ||
    [...verifiedSessionKeys].some((sessionKey) => !purgedKeys.has(sessionKey))
  ) {
    throw new Error("trash_purge_tree_unverified");
  }
  return {
    canonicalKey: tree.rootKey,
    storeDeleted: verifiedSessionKeys.size > 0,
    indexDeleted: true,
    alreadyAbsent: false,
  };
}
