/**
 * `trash.*` runtime methods: the global, typed Trash (chat is the first
 * supported entity type). Move captures the immutable proof for the complete
 * linked chat tree, restore and purge verify every member before the Trash
 * record goes, cleanupAbsent retires a tree the runtime has already proven
 * gone, and list / subtree / count read the index. The tree authority is the
 * runtime's own session-group loader.
 *
 * Moved from the plugin in plugin-migration chunk 09; the bodies are the
 * plugin's, and the methods keep their WRITE scope (`method-scopes.ts`).
 */
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { emitSessionIndexUpdated } from "../../infra/domain-events/publishers.js";
import { refreshAuthoritativeSessionTitleCache } from "../../sessions/session-title-authority.js";
import {
  CHAT_TRASH_TYPE,
  trashChatCount,
  trashChatFinalizeAlreadyAbsentTree,
  trashChatList,
  trashChatMoveTreeResult,
  trashChatProjectCounts,
  trashChatPurgeTreeResult,
  trashChatRestoreTree,
  trashChatSubtree,
  trashChatSubtreeKeys,
  type TrashChatTreeItem,
  type TrashedChatListOptions,
} from "../../trash/chat-trash.js";
import { loadSessionGroup } from "../session-utils.js";
import type { GatewayRequestHandlers } from "./types.js";

/** The authoritative session group, the same loader the plugin runtime handle exposed. */
function loadAuthoritativeSessionGroup(params: { sessionKey: string }) {
  return loadSessionGroup(params.sessionKey);
}

function readTrashFilters(
  params: unknown,
): Omit<TrashedChatListOptions, "limit" | "skip" | "offset"> {
  const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : undefined;
  return {
    projectId: typeof p.projectId === "string" ? p.projectId : undefined,
    excludeAgentIds: strings(p.excludeAgentIds),
    excludeSessionKeyContains: strings(p.excludeSessionKeyContains),
    allowSessionKeyContains: strings(p.allowSessionKeyContains),
  };
}

function requireSupportedTrashType(params: unknown): typeof CHAT_TRASH_TYPE {
  const value =
    params && typeof params === "object" ? (params as Record<string, unknown>).type : undefined;
  if (value !== CHAT_TRASH_TYPE) throw new Error("unsupported_trash_type");
  return CHAT_TRASH_TYPE;
}

function readTrashKey(params: unknown): string {
  const value =
    params && typeof params === "object" ? (params as Record<string, unknown>).key : undefined;
  return typeof value === "string" ? value.trim() : "";
}

function readTrashChatTreeItems(params: unknown): TrashChatTreeItem[] {
  const value =
    params && typeof params === "object" ? (params as Record<string, unknown>).items : undefined;
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const key = typeof row.key === "string" ? row.key.trim() : "";
    if (!key) return [];
    return [
      {
        key,
        parentKey: typeof row.parentKey === "string" ? row.parentKey : null,
        parentRelation:
          row.parentRelation === "spawnedBy" || row.parentRelation === "parentSessionKey"
            ? row.parentRelation
            : null,
        sessionId: typeof row.sessionId === "string" ? row.sessionId : undefined,
        agentId: typeof row.agentId === "string" ? row.agentId : undefined,
        title: typeof row.title === "string" ? row.title : null,
      },
    ];
  });
}

function trashFailure(error: unknown, fallback: string): { error: string; message: string } {
  const raw = error instanceof Error ? error.message : String(error);
  const code = raw.split(":", 1)[0]?.trim() || "trash_operation_failed";
  const messages: Record<string, string> = {
    trash_chat_transcript_missing:
      "The transcript is already missing. Nothing was added to Trash; stale chat metadata will be cleaned safely.",
    trash_chat_transcript_probe_failed:
      "The transcript storage could not be checked safely. Nothing was changed.",
    trash_chat_transcript_lineage_ambiguous:
      "The chat has transcript generations that cannot be linked safely. Nothing was changed.",
    trash_chat_tree_partially_missing:
      "Part of the linked chat tree is already missing while other transcripts remain. Nothing was changed; run chat recovery before retrying.",
    trash_chat_tree_incomplete:
      "The linked chat tree changed or a child chat was omitted. Nothing was moved; refresh and try again.",
    trash_chat_tree_probe_unavailable:
      "The gateway cannot verify the complete linked chat tree. Nothing was moved.",
    trash_chat_tree_probe_failed:
      "The gateway could not recheck the complete linked chat tree safely. Nothing was moved.",
    trash_generation_conflict:
      "The chat changed while the operation was running. Refresh and try again.",
    trash_restore_generation_conflict:
      "A newer live chat now uses this key, so the older trashed generation was not restored over it.",
    trash_purge_verification_incomplete:
      "Not every linked chat was verified as deleted, so the Trash entry was kept.",
    trash_chat_purge_tree_probe_unavailable:
      "The gateway cannot perform the final linked-chat check, so the Trash entry was kept.",
    trash_chat_purge_tree_probe_failed:
      "The final linked-chat check failed, so the Trash entry was kept.",
    trash_chat_purge_tree_member_missing:
      "The linked-chat tree changed during permanent deletion, so the Trash entry was kept.",
    trash_chat_purge_live_children_remaining:
      "A newly linked child chat appeared during permanent deletion, so the Trash entry was kept.",
    trash_chat_purge_unverified:
      "Some captured transcript data could not be proven absent, so permanent deletion stopped safely.",
    trash_chat_history_index_purge_failed:
      "The transcript files are gone, but their history paging index could not be cleared. The Trash entry was kept.",
    trash_chat_snapshot_missing:
      "The immutable deletion record is missing, so permanent deletion stopped safely.",
  };
  return { error: code, message: messages[code] ?? (raw || fallback) };
}

export const trashHandlers: GatewayRequestHandlers = {
  // --- Global, typed Trash (chat is the first supported entity type) ---

  "trash.move": async ({ params, respond }: any) => {
    try {
      requireSupportedTrashType(params);
      const sessionKey = readTrashKey(params);
      if (!sessionKey) {
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      const loadGroup = loadAuthoritativeSessionGroup;
      const move = trashChatMoveTreeResult(sessionKey, readTrashChatTreeItems(params), (key) => {
        if (typeof loadGroup !== "function") {
          throw new Error("authoritative_session_group_unavailable");
        }
        return loadGroup({ sessionKey: key });
      });
      const items = move.items;
      const sessionKeys = items.map((item) => item.sessionKey);
      if (sessionKeys.length > 0) {
        emitSessionIndexUpdated("*", {
          action: "trash_bulk",
          trashType: CHAT_TRASH_TYPE,
          sessionKeys,
        });
      }
      respond(true, {
        ok: true,
        moved: sessionKeys.length > 0,
        alreadyAbsent: move.alreadyAbsentKeys.length > 0,
        alreadyAbsentKeys: move.alreadyAbsentKeys,
        alreadyAbsentItems: move.alreadyAbsentItems,
        items,
        sessionKeys: sessionKeys.length > 0 ? sessionKeys : move.alreadyAbsentKeys,
      });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to move chat to Trash"));
    }
  },

  "trash.cleanupAbsent": async ({ params, respond }: any) => {
    try {
      requireSupportedTrashType(params);
      const sessionKey = readTrashKey(params);
      if (!sessionKey) {
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      const verifiedSessionKeys = (
        Array.isArray(params?.verifiedSessionKeys) ? params.verifiedSessionKeys : []
      ).filter((key: unknown): key is string => typeof key === "string");
      const sessionKeys = trashChatFinalizeAlreadyAbsentTree(
        sessionKey,
        readTrashChatTreeItems(params),
        verifiedSessionKeys,
      );
      if (sessionKeys.length > 0) {
        emitSessionIndexUpdated("*", {
          action: "trash_bulk",
          trashType: CHAT_TRASH_TYPE,
          sessionKeys,
          searchDeleteSessionKeys: sessionKeys,
        });
      }
      respond(true, { ok: true, cleaned: sessionKeys.length > 0, sessionKeys });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to finalise absent chat cleanup"));
    }
  },

  "trash.restore": async ({ params, respond }: any) => {
    try {
      requireSupportedTrashType(params);
      const sessionKey = readTrashKey(params);
      if (!sessionKey) {
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      const sessionKeys = trashChatRestoreTree(sessionKey);
      if (sessionKeys.length > 0) {
        for (const restoredKey of sessionKeys) {
          const indexed = sessionIndexGet(restoredKey);
          await refreshAuthoritativeSessionTitleCache(restoredKey, indexed?.agentId);
        }
        emitSessionIndexUpdated("*", {
          action: "restore_bulk",
          trashType: CHAT_TRASH_TYPE,
          sessionKeys,
        });
      }
      respond(true, { ok: true, restored: sessionKeys.length > 0, sessionKeys });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to restore chat"));
    }
  },

  "trash.purge": async ({ params, respond }: any) => {
    try {
      requireSupportedTrashType(params);
      const sessionKey = readTrashKey(params);
      if (!sessionKey) {
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      const subtreeKeys = trashChatSubtreeKeys(sessionKey);
      const verifiedSessionKeys = new Set(
        (Array.isArray(params?.verifiedSessionKeys) ? params.verifiedSessionKeys : [])
          .filter((key: unknown): key is string => typeof key === "string")
          .map((key: string) => key.trim())
          .filter(Boolean),
      );
      if (
        subtreeKeys.length === 0 ||
        verifiedSessionKeys.size !== subtreeKeys.length ||
        subtreeKeys.some((key) => !verifiedSessionKeys.has(key))
      ) {
        throw new Error("trash_purge_verification_incomplete");
      }
      const loadGroup = loadAuthoritativeSessionGroup;
      const forceTrashGeneration = params?.forceTrashGeneration === true;
      if (!forceTrashGeneration && typeof loadGroup !== "function") {
        throw new Error("trash_chat_purge_tree_probe_unavailable");
      }
      const result = trashChatPurgeTreeResult(
        sessionKey,
        undefined,
        typeof loadGroup === "function" ? (key) => loadGroup({ sessionKey: key }) : undefined,
        { forceTrashGeneration },
      );
      if (result.purgedKeys.length > 0) {
        emitSessionIndexUpdated("*", {
          action: "trash_bulk",
          trashType: CHAT_TRASH_TYPE,
          sessionKeys: result.purgedKeys,
          searchDeleteSessionKeys: result.deletedIndexKeys,
          searchReindexSessionKeys: result.preservedIndexKeys,
        });
      }
      respond(true, {
        ok: true,
        purged: result.purgedKeys.length > 0,
        sessionKeys: result.purgedKeys,
        deletedIndexKeys: result.deletedIndexKeys,
        preservedIndexKeys: result.preservedIndexKeys,
      });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to permanently delete chat"));
    }
  },

  "trash.list": async ({ params, respond }: any) => {
    const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
    try {
      requireSupportedTrashType(p);
      const filters = readTrashFilters(p);
      const items = trashChatList({
        ...filters,
        limit: typeof p.limit === "number" ? p.limit : undefined,
        skip:
          typeof p.skip === "number" ? p.skip : typeof p.offset === "number" ? p.offset : undefined,
      });
      const total = trashChatCount(filters);
      const projectCounts = trashChatProjectCounts({
        excludeAgentIds: filters.excludeAgentIds,
        excludeSessionKeyContains: filters.excludeSessionKeyContains,
        allowSessionKeyContains: filters.allowSessionKeyContains,
      });
      respond(true, { items, total, projectCounts });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to list Trash"));
    }
  },

  "trash.subtree": async ({ params, respond }: any) => {
    try {
      requireSupportedTrashType(params);
      const sessionKey = readTrashKey(params);
      if (!sessionKey) {
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      respond(true, { items: trashChatSubtree(sessionKey) });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to read Trash subtree"));
    }
  },

  "trash.count": async ({ params, respond }: any) => {
    try {
      requireSupportedTrashType(params);
      respond(true, { count: trashChatCount(readTrashFilters(params)) });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to count Trash"));
    }
  },

  // --- Session index: read state ---
};
