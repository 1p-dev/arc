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
import { pauseSharesForTrashedChats } from "../../sharing/lifecycle.js";
import { freeTrashedChatLabels, restoreTrashedChatLabels } from "../../trash/chat-trash-label.js";
import { releaseTrashedChatLocks } from "../../trash/chat-trash-locks.js";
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
import { markUiCardsSessionStale } from "../../ui-cards/index.js";
import { endWorkOfGoneChats } from "../chat-work-end.js";
import { noticeSessionsClosed } from "../session-end-notices.js";
import { loadSessionGroup } from "../session-utils.js";
import { isInternalLoopbackToolCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import { readSessionKeyParam } from "./session-key-param.js";
import { describePurgeUnverified } from "./trash-purge-refusal.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The authoritative session group, the same loader the plugin runtime handle
 * exposed. A move reads the live tree, which leaves out chats already in the
 * Trash; the purge's linked-child check passes `includeTrashed`, so a trashed
 * child outside the purged record still keeps its parent.
 */
function loadAuthoritativeSessionGroup(params: { sessionKey: string; includeTrashed?: boolean }) {
  return loadSessionGroup(params.sessionKey, { includeTrashed: params.includeTrashed });
}

function readTrashFilters(params: unknown): Omit<TrashedChatListOptions, "limit" | "skip" | "offset"> {
  const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
  return {
    projectId: typeof p.projectId === "string" ? p.projectId : undefined,
    excludeAgentIds: strings(p.excludeAgentIds),
    excludeSessionKeyContains: strings(p.excludeSessionKeyContains),
    allowSessionKeyContains: strings(p.allowSessionKeyContains),
  };
}

function requireSupportedTrashType(params: unknown): typeof CHAT_TRASH_TYPE {
  const value = params && typeof params === "object" ? (params as Record<string, unknown>).type : undefined;
  if (value !== CHAT_TRASH_TYPE) {
    throw new Error("unsupported_trash_type");
  }
  return CHAT_TRASH_TYPE;
}

/**
 * The items-only form: `trash.move {items:[{type:"chat", key, sessionId}, ...]}`
 * with no top-level `type` or `key`. The refusal text itself offers it ("or
 * name the chat in items[] with its sessionId") and the 0.3.245 shakedown
 * used it, and it came back `unsupported_trash_type: Pass type:"chat"` while
 * every item carried exactly that, then `missing key` (abnormality 3). The
 * type is the items' own when they agree on one; the root is resolved by the
 * caller from the tree the items name.
 */
function liftTrashTypeFromItems(params: unknown): unknown {
  if (!params || typeof params !== "object") {
    return params;
  }
  const row = params as Record<string, unknown>;
  if (row.type !== undefined || !Array.isArray(row.items)) {
    return params;
  }
  const types = new Set(
    row.items
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
      .map((item) => item.type)
      .filter((type) => type !== undefined),
  );
  return types.size === 1 ? { ...row, type: [...types][0] } : params;
}

/**
 * The chat this Trash call addresses. `key` is Trash's primary name -- Trash is
 * entity-type-agnostic and `{type, key}` addresses a row of any type -- and
 * `sessionKey` is accepted as the alias, because `session_index.delete`'s own
 * refusal sends callers here from a surface where `sessionKey` is the name
 * (0.3.201 shakedown, N10). See `session-key-param.ts`.
 */
function readTrashKey(params: unknown): string {
  const value = readSessionKeyParam(params, "key");
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The root's identity, when the caller supplies it beside `key` rather than
 * inside `items`.
 *
 * `items[].sessionId` was the only route, so a caller that named the chat by
 * `{type:"chat", key, sessionId}` -- the obvious shape, and the one the 0.3.198
 * shakedown tried -- had its `sessionId` silently dropped and got
 * `trash_chat_session_id_missing:<key>` back, naming the field it had just
 * supplied. Seeding it as the root item is sugar for `items:[{key, sessionId}]`
 * and carries exactly that authority: an explicit `items` entry for the same key
 * still wins, and every generation check downstream is unchanged.
 */
function rootTrashSeed(params: unknown, rootKey: string): TrashChatTreeItem[] {
  const row = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
  const sessionId = typeof row.sessionId === "string" ? row.sessionId.trim() : "";
  const agentId = typeof row.agentId === "string" ? row.agentId.trim() : "";
  if (!rootKey || (!sessionId && !agentId)) {
    return [];
  }
  return [
    {
      key: rootKey,
      parentKey: null,
      parentRelation: null,
      ...(sessionId ? { sessionId } : {}),
      ...(agentId ? { agentId } : {}),
      title: null,
    },
  ];
}

/**
 * The chats named in `items[]`, each by `key` -- or by `sessionKey`, the alias
 * the root takes through the same `readSessionKeyParam` (session-key-param.ts).
 * An item under the other spelling used to be dropped here without a word, and
 * the tree check then reported as missing the very children the caller had
 * listed: two shakedowns named the children the way they had named the root
 * and could not trash four chat trees between them (0.3.239 abnormality 1,
 * 0.3.244 abnormality 9).
 */
function readTrashChatTreeItems(params: unknown): TrashChatTreeItem[] {
  const value = params && typeof params === "object" ? (params as Record<string, unknown>).items : undefined;
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") {
      return [];
    }
    const row = item as Record<string, unknown>;
    const rawKey = readSessionKeyParam(row, "key");
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key) {
      return [];
    }
    return [
      {
        key,
        parentKey: typeof row.parentKey === "string" ? row.parentKey : null,
        parentRelation:
          row.parentRelation === "spawnedBy" || row.parentRelation === "parentSessionKey" ? row.parentRelation : null,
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
    trash_chat_transcript_probe_failed: "The transcript storage could not be checked safely. Nothing was changed.",
    trash_chat_transcript_lineage_ambiguous:
      "The chat has transcript generations that cannot be linked safely. Nothing was changed.",
    trash_chat_tree_partially_missing:
      "Part of the linked chat tree is already missing while other transcripts remain. Nothing was changed; run chat recovery before retrying.",
    trash_chat_never_run_changed:
      "A linked chat that had never run started or changed while the tree was being moved. Nothing was moved; try again.",
    trash_chat_tree_incomplete:
      "Nothing was moved: items[] must name every chat in the linked tree and nothing else, " +
      "{key, sessionId} each (parentKey and parentRelation are optional).",
    trash_chat_tree_parent_conflict:
      "A chat in items[] asserts a parent that is not the one the linked tree holds. Nothing was moved. " +
      "Omit parentKey and parentRelation on that item, or pass the parent the tree holds.",
    trash_chat_tree_probe_unavailable: "The gateway cannot verify the complete linked chat tree. Nothing was moved.",
    trash_chat_tree_probe_failed:
      "The gateway could not recheck the complete linked chat tree safely. Nothing was moved.",
    trash_chat_protected:
      "The main chat is protected and never goes to Trash. Nothing was moved; " +
      "name only the other chats, or start a new chat to leave this one behind.",
    trash_generation_conflict: "The chat changed while the operation was running. Refresh and try again.",
    trash_restore_generation_conflict:
      "A newer live chat now uses this key, so the older trashed generation was not restored over it.",
    trash_purge_verification_incomplete: "Not every linked chat was verified as deleted, so the Trash entry was kept.",
    trash_chat_purge_tree_probe_unavailable:
      "The gateway cannot perform the final linked-chat check, so the Trash entry was kept.",
    trash_chat_purge_tree_probe_failed: "The final linked-chat check failed, so the Trash entry was kept.",
    trash_chat_purge_tree_member_missing:
      "The linked-chat tree changed during permanent deletion, so the Trash entry was kept.",
    trash_chat_purge_live_children_remaining:
      "A newly linked child chat appeared during permanent deletion, so the Trash entry was kept.",
    trash_chat_purge_unverified:
      "Some captured transcript data could not be proven absent, so permanent deletion stopped safely.",
    trash_chat_history_index_purge_failed:
      "The transcript files are gone, but their history paging index could not be cleared. The Trash entry was kept.",
    trash_chat_snapshot_missing: "The immutable deletion record is missing, so permanent deletion stopped safely.",
    // Both of these used to answer with the bare code and no message, so the
    // caller learned neither the accepted shape nor how to supply what was
    // missing -- between them, the 0.3.198 shakedown could not delete one chat.
    unsupported_trash_type: `Trash supports one entity type. Pass type:"${CHAT_TRASH_TYPE}".`,
    trash_chat_session_id_missing:
      "The chat catalogue holds no session id for that chat, so nothing was moved. " +
      `Call trash.move with {type:"${CHAT_TRASH_TYPE}", key, sessionId} (or name the chat in items[] with its sessionId), ` +
      "or repair the catalogue row first with oc_session_index_repair.",
    trash_chat_tree_session_id_missing:
      "The gateway session group holds no session id for one of the linked chats, so its generation cannot be proven. " +
      "Nothing was moved. Repair the catalogue with oc_session_index_repair, or delete through oc_sessions_delete.",
    trash_chat_tree_runtime_missing:
      "The gateway does not know that chat, so its linked tree cannot be read. Nothing was moved.",
    // The one step of the already-absent route a caller can skip: the store
    // row goes first, then this. Without the step named, a shakedown read the
    // bare code as "no public path removes this chat" (#870).
    trash_chat_absent_runtime_remaining:
      "The chat's transcript is gone but its session is still in the session store, so nothing was cleaned. " +
      'Remove it first with sessions.delete {key, sessionId, purgeTranscript: true, internalDeleteKind: "stale_absent"}, ' +
      "then call trash.cleanupAbsent again.",
  };
  const message = messages[code] ?? (raw || fallback);
  // The tree codes carry the keys that settle the retry (missing=, extra=,
  // expected=); a caller that only sees the prose has to guess them. For an
  // incomplete tree they are also spelt out as the two edits that satisfy it,
  // and the raw detail stays for the callers that already parse it.
  const detail = raw.startsWith(`${code}:`) ? raw.slice(code.length + 1) : "";
  const edits = code === "trash_chat_tree_incomplete" ? describeTreeEdits(detail) : "";
  if (code === "trash_chat_purge_unverified") {
    // Which chat, what is left of it and the step that removes it (#167).
    const what = describePurgeUnverified(detail);
    return { error: code, message: what ? `${message} ${what}` : message };
  }
  const withDetail =
    messages[code] && detail && (code === "trash_chat_tree_incomplete" || code === "trash_chat_tree_parent_conflict")
      ? `${message}${edits ? ` ${edits}` : ""} (${detail})`
      : message;
  return { error: code, message: withDetail };
}

/**
 * The edits that turn an incomplete `items[]` into the linked tree, from the
 * `missing=` and `extra=` lists the store puts on the code. Empty when the
 * detail carries neither list.
 */
function describeTreeEdits(detail: string): string {
  const match = /^(?:before_prepare|before_commit):missing=(.*):extra=(.*)$/s.exec(detail);
  if (!match) {
    return "";
  }
  const keys = (list: string): string[] =>
    list === "none"
      ? []
      : list
          .split(",")
          .map((key) => key.trim())
          .filter(Boolean);
  const missing = keys(match[1] ?? "");
  const extra = keys(match[2] ?? "");
  return [
    ...(missing.length > 0 ? [`Add to items[]: ${missing.join(", ")}.`] : []),
    ...(extra.length > 0 ? [`Remove from items[] (not in this tree): ${extra.join(", ")}.`] : []),
  ].join(" ");
}

export const trashHandlers: GatewayRequestHandlers = {
  // --- Global, typed Trash (chat is the first supported entity type) ---

  "trash.move": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may move chats to Trash." });
      return;
    }
    try {
      const lifted = liftTrashTypeFromItems(params);
      requireSupportedTrashType(lifted);
      const loadGroup = loadAuthoritativeSessionGroup;
      const listedItems = readTrashChatTreeItems(lifted);
      let sessionKey = readTrashKey(lifted);
      if (!sessionKey && listedItems.length > 0 && typeof loadGroup === "function") {
        // Items-only: the root is the tree's own root, which the authoritative
        // group names for any member. It has to be LISTED, not inferred: a
        // caller who named only a child must not find the root gone as well.
        const first = listedItems[0];
        const rootKey = loadGroup({ sessionKey: first.key })?.rootKey ?? first.key;
        const rootListed = listedItems.some((item) => item.key.toLowerCase() === rootKey.toLowerCase());
        if (!rootListed) {
          respond(false, {
            error: "trash_chat_tree_incomplete",
            message:
              `Nothing was moved: items[] must name every chat in the linked tree, its root included. ` +
              `Add to items[]: ${rootKey}.`,
          });
          return;
        }
        sessionKey = rootKey;
      }
      if (!sessionKey) {
        // Byte-identical to session_index's missing-key answer (the parity
        // test pins it): callers already parse this one, and the items-only
        // form is documented on the tree refusal above, not here.
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      const treeItems = [...rootTrashSeed(lifted, sessionKey), ...listedItems];
      const move = trashChatMoveTreeResult(sessionKey, treeItems, (key) => {
        if (typeof loadGroup !== "function") {
          throw new Error("authoritative_session_group_unavailable");
        }
        return loadGroup({ sessionKey: key });
      });
      const items = move.items;
      const sessionKeys = items.map((item) => item.sessionKey);
      if (sessionKeys.length > 0) {
        // A chat in the Trash gives its label up, so a new chat can take it,
        // and its locks, so nobody waits behind a chat that will not run.
        // Each moved chat's manager left outside the Trash hears it was closed,
        // in a line, read before the labels are freed. Not awaited: the line
        // queues behind the manager's own run.
        void noticeSessionsClosed(sessionKeys);
        // And it ends as a stop ends it: a harness's turn and the processes it
        // started, its key files and its seat keys. A restore gives none of it
        // back; the next message starts or resumes the harness.
        await endWorkOfGoneChats(sessionKeys, "trashed");
        await freeTrashedChatLabels(sessionKeys);
        await releaseTrashedChatLocks(sessionKeys);
        await pauseSharesForTrashedChats(sessionKeys);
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
        // A chat whose transcript is already gone (a cron run's chat after its
        // job's chat purged the session they share, #870) is not put in Trash:
        // it is finalised instead, and the answer says how.
        ...(move.alreadyAbsentKeys.length > 0
          ? {
              message:
                "The chats in alreadyAbsentItems were not moved: their transcripts are already gone. " +
                "Finish their removal with sessions.delete " +
                '{key, sessionId, purgeTranscript: true, internalDeleteKind: "stale_absent"} for each of them, ' +
                "then trash.cleanupAbsent with those items and verifiedSessionKeys.",
            }
          : {}),
        alreadyAbsentKeys: move.alreadyAbsentKeys,
        alreadyAbsentItems: move.alreadyAbsentItems,
        items,
        sessionKeys: sessionKeys.length > 0 ? sessionKeys : move.alreadyAbsentKeys,
      });
    } catch (err: unknown) {
      respond(false, trashFailure(err, "Failed to move chat to Trash"));
    }
  },

  "trash.cleanupAbsent": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may finalize absent chat cleanup." });
      return;
    }
    try {
      requireSupportedTrashType(params);
      const sessionKey = readTrashKey(params);
      if (!sessionKey) {
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      const verifiedSessionKeys = (Array.isArray(params?.verifiedSessionKeys) ? params.verifiedSessionKeys : []).filter(
        (key: unknown): key is string => typeof key === "string",
      );
      const sessionKeys = trashChatFinalizeAlreadyAbsentTree(
        sessionKey,
        [...rootTrashSeed(params, sessionKey), ...readTrashChatTreeItems(params)],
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

  "trash.restore": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may restore chats from Trash." });
      return;
    }
    try {
      requireSupportedTrashType(params);
      const sessionKey = readTrashKey(params);
      if (!sessionKey) {
        respond(false, { error: "missing key", message: "key is required." });
        return;
      }
      const sessionKeys = trashChatRestoreTree(sessionKey);
      if (sessionKeys.length > 0) {
        // Its label back, or `<label>~<id>` when another chat took it meanwhile.
        await restoreTrashedChatLabels(sessionKeys);
        for (const restoredKey of sessionKeys) {
          const indexed = sessionIndexGet(restoredKey);
          await refreshAuthoritativeSessionTitleCache(restoredKey, indexed?.agentId);
          // UI cards (private-repo/1p/plans/ui-cards/): a restored chat's cards rebuild from
          // the restored transcript on the next read.
          markUiCardsSessionStale(restoredKey);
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

  "trash.purge": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may permanently purge chats." });
      return;
    }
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
        typeof loadGroup === "function" ? (key) => loadGroup({ sessionKey: key, includeTrashed: true }) : undefined,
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
        skip: typeof p.skip === "number" ? p.skip : typeof p.offset === "number" ? p.offset : undefined,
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
