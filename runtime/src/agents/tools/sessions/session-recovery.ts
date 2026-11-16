/**
 * Session-recovery tools (old tracker #74).
 *
 * !!! TEMPORARY (TEMPORARY-#74-RECOVERY-TOOLS) !!!
 *
 * These three tools (oc_sessions_repoint, oc_sessions_reload,
 * oc_sessions_cache_status) exist for one reason: the v0.2.15 update flow
 * needs the LLM to call the new runtime RPCs sessions.repoint, sessions.reload,
 * and sessions.cache_status, and the bundled Player One `runtime` tool's
 * GATEWAY_ACTIONS enum (in player-one/src/agents/tools/gateway-tool.ts) is a
 * fixed allowlist that doesn't include them. Driving the same RPCs from
 * a node script via the loopback WebSocket proved unreliable (connection
 * races, auth-challenge edge cases on a freshly-restarted runtime), so we
 * register them as proper plugin tools that share the well-tested
 * LoopbackGatewayClient.
 *
 * When to remove these tools:
 * - Once the v0.2.15 self-clean has propagated across all tenant installs
 *   AND the heal-chat-history skill is the only remaining caller, AND
 *   either:
 *     (a) we extend GATEWAY_ACTIONS in the g1 fork to include sessions.*
 *         mutators (cleanest long-term path), or
 *     (b) we add a `sessions.recovery.*` namespace on the plugin's own RPC
 *         surface and update the skill to call that instead.
 * - Either way, grep for `TEMPORARY-#74-RECOVERY-TOOLS` to find the three
 *   removal sites: this file, the register lines in plugin/index.ts, and
 *   the `export` markers in runtime/src/gateway/loopback/client.ts.
 *
 * Authentication: the plugin process is given PLAYER_ONE_GATEWAY_TOKEN at
 * boot. Using the same loopback pattern as the shared client keeps
 * the auth path identical and avoids reinventing the device-key dance.
 */

import { sessionIndexBulkUpsert } from "../../../chat-catalog/session-index.js";
import { resolveStorePath, SAFE_SESSION_ID_RE, SessionStore } from "../../../config/sessions.js";
import { withLoopbackGateway, type LoopbackGatewayClient } from "../../../gateway/loopback/client.js";
import { emitSessionIndexUpdated } from "../../../infra/domain-events/publishers.js";
import { loadSessionMeta, parseAgentIdFromKey, resolveSessionFile } from "../../../sessions/session-files.js";
import { isTypedSystemEntry } from "../../../sessions/system-entry-reader.js";
import { readTranscript } from "../../../sessions/transcript-read.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { getTrashItem } from "../../../trash/store.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

interface SessionsCacheStatusPayload {
  ok?: boolean;
  cache?: {
    size: number;
    maxSize: number;
    hits: number;
    misses: number;
    evictions: number;
    hitRate: number | null;
  };
}

interface SessionsRepointPayload {
  ok?: boolean;
  path?: string;
  key?: string;
  previousSessionId?: string;
  sessionId?: string;
  linksVerified?: boolean;
  entry?: Record<string, unknown>;
}

interface SessionsListRow {
  key?: string;
  sessionId?: string;
  kind?: string;
  label?: string;
  derivedTitle?: string;
  lastMessagePreview?: string;
  model?: string;
  updatedAt?: number | string | null;
}

interface SessionsListPayload {
  sessions?: SessionsListRow[];
}

interface AdoptedSessionIndexResult {
  messageCount: number;
  title?: string;
  kind?: string;
}

interface SessionsReloadPayload {
  ok?: boolean;
  clearedAt?: number;
  cache?: SessionsCacheStatusPayload["cache"];
}

/** Loopback rationale + lifecycle live in runtime/src/gateway/loopback/client.ts. */
const withGateway = <T>(fn: (client: LoopbackGatewayClient) => Promise<T>): Promise<T> => withLoopbackGateway(fn);

/**
 * Populate the runtime-owned chat catalogue immediately after a transcript is
 * adopted into the authoritative runtime store. The normal
 * session_start/message hooks do not run for an imported transcript, so
 * without this step the chat exists but remains invisible to catalogue
 * consumers. sessions.list supplies the
 * runtime's canonical classification/title fields; the transcript read gives
 * us the real message count required by the sidebar's minMessages=1 filter.
 */
async function indexAdoptedSession(
  c: LoopbackGatewayClient,
  key: string,
  sessionId: string,
): Promise<AdoptedSessionIndexResult> {
  const listed = await c.request<SessionsListPayload>("sessions.list", {
    search: key,
    limit: 10,
    includeDerivedTitles: true,
    includeLastMessage: true,
  });
  const row = listed?.sessions?.find((candidate) => candidate.key === key && candidate.sessionId === sessionId);
  if (!row) {
    throw new Error(`adopted session was not returned by sessions.list: ${key}`);
  }

  const meta = await loadSessionMeta(key);
  const transcriptPath = meta ? await resolveSessionFile(meta, key) : null;
  if (!transcriptPath) {
    throw new Error(`adopted transcript could not be resolved: ${key}`);
  }
  const transcript = await readTranscript(transcriptPath, {
    messagesOnly: true,
    // readTranscript still counts every matching line while collecting no
    // message bodies, so large imports do not duplicate the transcript in RAM.
    limit: 0,
  });

  const label = typeof row.label === "string" && row.label.trim() ? row.label.trim() : undefined;
  const derivedTitle =
    typeof row.derivedTitle === "string" && row.derivedTitle.trim() ? row.derivedTitle.trim() : undefined;
  const title = label ?? derivedTitle;
  const updatedAtRaw = row.updatedAt;
  const updatedAt =
    typeof updatedAtRaw === "number" || typeof updatedAtRaw === "string"
      ? new Date(updatedAtRaw).toISOString()
      : undefined;

  sessionIndexBulkUpsert([
    {
      sessionKey: key,
      sessionId,
      agentId: parseAgentIdFromKey(key),
      title,
      titleSource: label ? "user" : title ? "derived" : undefined,
      kind: typeof row.kind === "string" ? row.kind : undefined,
      model: typeof row.model === "string" ? row.model : undefined,
      updatedAt,
      firstText: derivedTitle,
      lastText: typeof row.lastMessagePreview === "string" ? row.lastMessagePreview : undefined,
      messageCount: transcript.total,
    },
  ]);
  emitSessionIndexUpdated(key, {
    action: "adopt",
    agentId: parseAgentIdFromKey(key),
    sessionId,
    messageCount: transcript.total,
  });
  return {
    messageCount: transcript.total,
    title,
    kind: typeof row.kind === "string" ? row.kind : undefined,
  };
}

async function adoptSession(
  c: LoopbackGatewayClient,
  params: {
    key: string;
    sessionId: string;
    skipExistenceCheck?: boolean;
  },
): Promise<{
  payload: SessionsRepointPayload & { created?: boolean };
  indexed: AdoptedSessionIndexResult;
}> {
  const payload = await c.request<SessionsRepointPayload & { created?: boolean }>("sessions.repoint", {
    key: params.key,
    sessionId: params.sessionId,
    create: true,
    ...(params.skipExistenceCheck ? { skipExistenceCheck: true } : {}),
  });
  const canonicalKey = payload?.key ?? params.key;
  const canonicalSessionId = payload?.sessionId ?? params.sessionId;
  try {
    const indexed = await indexAdoptedSession(c, canonicalKey, canonicalSessionId);
    return { payload, indexed };
  } catch (error) {
    throw new Error(
      `session was adopted but 1p.db chat-catalogue import failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

// ---------------------------------------------------------------------------
// oc_sessions_repoint -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsRepointTool() {
  return {
    name: "oc_sessions_repoint",
    label: "Repoint Session",
    description:
      "Atomically repoint a chat session at a different (or the same) transcript file. Drops the redundant `sessionFile` field if set, clears the in-process binding cache, and broadcasts `sessions.changed` so the UI re-renders. Use to clean up legacy `sessionFile` drift (same sessionId is intentional and idempotent), or to restore a session after manually renaming an archive into place. The gateway refuses if the target JSONL is not on disk; pass `skipExistenceCheck: true` only when the rename literally just happened and the file system may race.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to repoint (e.g. 'agent:main:cron:abc-...').",
        },
        sessionId: {
          type: "string",
          description:
            "The target JSONL filename UUID (without the .jsonl extension). Pass the same value the entry already has to drop a stale sessionFile field as a side effect.",
        },
        skipExistenceCheck: {
          type: "boolean",
          description:
            "Skip the on-disk existence check for the target JSONL. Use only when an archive was just renamed and the FS may race the call.",
        },
      },
      required: ["key", "sessionId"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      const skipExistenceCheck = params.skipExistenceCheck === true;
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to repoint).");
      }
      if (!sessionId) {
        return err("missing_argument", "Pass `sessionId` (the target JSONL filename UUID).");
      }
      try {
        const payload = await withGateway((c) =>
          c.request<SessionsRepointPayload>("sessions.repoint", {
            key,
            sessionId,
            ...(skipExistenceCheck ? { skipExistenceCheck: true } : {}),
          }),
        );
        return ok({
          key: payload?.key ?? key,
          previousSessionId: payload?.previousSessionId,
          sessionId: payload?.sessionId ?? sessionId,
          sessionFileDropped: payload?.entry
            ? (payload.entry as { sessionFile?: unknown }).sessionFile === undefined
            : undefined,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_reload -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsReloadTool() {
  return {
    name: "oc_sessions_reload",
    label: "Reload Session Cache",
    description:
      "Clear the in-process binding cache that maps transcript paths to session keys. Use after a manual edit to the session store or when a chat appears to be reading the wrong transcript file. SIGUSR1 does not clear this cache; this tool is what does. Returns the post-clear cache shape so you can confirm size dropped to zero.",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const payload = await withGateway((c) => c.request<SessionsReloadPayload>("sessions.reload", {}));
        return ok({ clearedAt: payload?.clearedAt, cache: payload?.cache });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_batch -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

type SessionDeleteMode = "trash" | "permanent" | "force_permanent";

function sessionDeleteMode(value: unknown): SessionDeleteMode {
  return value === "permanent" || value === "force_permanent" ? value : "trash";
}

interface BatchOp {
  do: "repoint" | "adopt" | "delete";
  key: string;
  sessionId?: string;
  skipExistenceCheck?: boolean;
  mode?: SessionDeleteMode;
}

interface BatchOpResult {
  key: string;
  do: BatchOp["do"];
  ok: boolean;
  error?: string;
  sessionId?: string;
  previousSessionId?: string;
  created?: boolean;
  /** Delete ops: true when a matching chat was trashed or permanently removed. */
  deleted?: boolean;
  /** True when authoritative probes proved the exact chat tree was already gone. */
  alreadyAbsent?: boolean;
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

async function syncTrashTree(c: LoopbackGatewayClient, key: string) {
  const resolved = await resolveTrashTree(c, key);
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
  return {
    rootKey: resolved.rootKey,
    moved: moved?.moved === true,
    alreadyAbsent: moved?.alreadyAbsent === true,
    alreadyAbsentKeys,
    items: moved?.alreadyAbsent === true ? resolved.items : Array.isArray(moved?.items) ? moved.items : [],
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

async function runRestoreFromTrashOp(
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
    const restored = await c.request<SessionsRepointPayload>("sessions.repoint", {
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
 * Trash unless it deliberately passes `permanent`.
 */
async function runDeleteOp(
  c: LoopbackGatewayClient,
  key: string,
  mode: SessionDeleteMode,
): Promise<{
  canonicalKey: string;
  storeDeleted: boolean;
  indexDeleted: boolean;
  alreadyAbsent: boolean;
}> {
  const forceTrashGeneration = mode === "force_permanent";
  let tree = forceTrashGeneration ? await readExistingTrashTree(c, key) : await syncTrashTree(c, key);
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
    tree = forceTrashGeneration ? await readExistingTrashTree(c, tree.rootKey) : await syncTrashTree(c, tree.rootKey);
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

const BATCH_MAX_OPS = 100;

export function createSessionsBatchTool() {
  return {
    name: "oc_sessions_batch",
    label: "Session Recovery Batch",
    description: `Run up to ${BATCH_MAX_OPS} manually reviewed session-recovery operations on one gateway connection. Start catalogue-drift work with an oc_session_index_repair dry-run. Use typed Trash restore/delete for removed chats; never derive destructive operations from the retired divergence scanners. Each operation runs sequentially and failures do not stop the batch. Supported operations are "repoint" (swap an existing entry's sessionId), "adopt" (create an entry from an existing JSONL), and "delete" (move to Trash by default; set \`mode: "permanent"\` only for explicit irreversible deletion). A delete with a wrong or truncated key returns \`not_found\`. Use the dedicated rename and repoint flow for "restore_from_archive" operations.`,
    parameters: {
      type: "object",
      properties: {
        ops: {
          type: "array",
          maxItems: BATCH_MAX_OPS,
          items: {
            type: "object",
            properties: {
              do: { type: "string", enum: ["repoint", "adopt", "delete"] },
              key: { type: "string" },
              sessionId: { type: "string" },
              skipExistenceCheck: { type: "boolean" },
              mode: {
                type: "string",
                enum: ["trash", "permanent", "force_permanent"],
                description:
                  "Delete mode. Defaults to reversible Trash. force_permanent is only for a broken typed Trash record and preserves any different current generation at the same key.",
              },
            },
            required: ["do", "key"],
          },
          description: `Manually reviewed operations, up to ${BATCH_MAX_OPS} per call. Each op needs \`do\` and \`key\`; repoint/adopt also need \`sessionId\`.`,
        },
      },
      required: ["ops"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const ops = Array.isArray(params.ops) ? (params.ops as BatchOp[]) : [];
      if (ops.length === 0) {
        return err("missing_argument", "Pass `ops` (an array of operations).");
      }
      if (ops.length > BATCH_MAX_OPS) {
        return err("too_many_ops", `Batch size cap is ${BATCH_MAX_OPS}; split into chunks (got ${ops.length}).`);
      }
      try {
        const results = await withGateway(async (c) => {
          const out: BatchOpResult[] = [];
          for (const op of ops) {
            const key = typeof op.key === "string" ? op.key.trim() : "";
            if (!key) {
              out.push({ key: "", do: op.do, ok: false, error: "missing key" });
              continue;
            }
            try {
              if (op.do === "repoint" || op.do === "adopt") {
                const sessionId = typeof op.sessionId === "string" ? op.sessionId.trim() : "";
                if (!sessionId) {
                  out.push({
                    key,
                    do: op.do,
                    ok: false,
                    error: "missing sessionId",
                  });
                  continue;
                }
                const r =
                  op.do === "adopt"
                    ? (
                        await adoptSession(c, {
                          key,
                          sessionId,
                          skipExistenceCheck: op.skipExistenceCheck,
                        })
                      ).payload
                    : await c.request<SessionsRepointPayload & { created?: boolean }>("sessions.repoint", {
                        key,
                        sessionId,
                        ...(op.skipExistenceCheck ? { skipExistenceCheck: true } : {}),
                      });
                out.push({
                  key,
                  do: op.do,
                  ok: true,
                  sessionId: r?.sessionId,
                  previousSessionId: r?.previousSessionId,
                  created: r?.created === true,
                });
              } else if (op.do === "delete") {
                const { storeDeleted, indexDeleted, alreadyAbsent } = await runDeleteOp(
                  c,
                  key,
                  sessionDeleteMode(op.mode),
                );
                const matched = storeDeleted || indexDeleted;
                out.push({
                  key,
                  do: "delete",
                  ok: matched,
                  deleted: matched,
                  alreadyAbsent,
                  ...(matched ? {} : { error: "not_found: no session matched this key (nothing deleted)" }),
                });
              } else {
                out.push({
                  key,
                  do: op.do,
                  ok: false,
                  error: `unsupported op: ${textFromUnknown(op.do)}`,
                });
              }
            } catch (e) {
              out.push({
                key,
                do: op.do,
                ok: false,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }
          return out;
        });
        const okCount = results.filter((r) => r.ok).length;
        const failedCount = results.length - okCount;
        return ok({
          totals: { ok: okCount, failed: failedCount, total: results.length },
          results,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_recover_all -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------
// Single-call wrapper around oc_sessions_batch that owns the
// chunk-and-loop work the v0.2.15 procedure used to leave to the agent.
// Reason: when a doc says "split into chunks of 100 and call this tool
// repeatedly", agents tend to rewrite the loop as an exec'd node script
// to avoid filling chat with N tool-call rows. See engram entry
// `agents-rewrite-tools-that-loop-noisily`. This tool removes the
// temptation: one call, whole `actions[]` array, one aggregated result.

interface RecoverableAction {
  do: BatchOp["do"] | "restore_from_archive";
  key: string;
  sessionId?: string;
  skipExistenceCheck?: boolean;
  mode?: SessionDeleteMode;
  reason?: string;
}

const RECOVER_ALL_HARD_CAP = 5_000;

export function createSessionsRecoverAllTool() {
  return {
    name: "oc_sessions_recover_all",
    label: "Recover All Sessions (one call)",
    description: `Apply a manually reviewed legacy recovery action list in one call. For current catalogue drift, start with an oc_session_index_repair dry-run; for removed chats, use typed Trash restore/delete. Do not source actions from the retired divergence scanners. This tool splits work into ${BATCH_MAX_OPS}-op chunks on one gateway connection. Filters by \`phase\`: "auto" (default) handles repoint + adopt, "delete" uses reversible Trash deletion unless an action explicitly requests permanent mode, and "all" runs both. \`restore_from_archive\` actions are always skipped; use the dedicated tool for those.`,
    parameters: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          maxItems: RECOVER_ALL_HARD_CAP,
          items: {
            type: "object",
            properties: {
              do: {
                type: "string",
                enum: ["repoint", "adopt", "delete", "restore_from_archive"],
              },
              key: { type: "string" },
              sessionId: { type: "string" },
              skipExistenceCheck: { type: "boolean" },
              mode: {
                type: "string",
                enum: ["trash", "permanent", "force_permanent"],
              },
              reason: { type: "string" },
            },
            required: ["do", "key"],
          },
          description:
            "A manually reviewed legacy action list. Each entry has `do`, `key`, and (for repoint/adopt) `sessionId`; this tool selects operations by `phase`.",
        },
        phase: {
          type: "string",
          enum: ["auto", "delete", "all"],
          description:
            "Which class of ops to run. `auto` (default) = repoint + adopt only (safe reconnect work for steps 5-6 of the update procedure). `delete` = delete ops only (use after the operator answers in step 7). `all` = everything except restore_from_archive (rarely the right choice; phases exist so the delete batch is a separate, after-confirmation operation).",
        },
      },
      required: ["actions"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const actions = Array.isArray(params.actions) ? (params.actions as RecoverableAction[]) : [];
      const phaseRaw = typeof params.phase === "string" ? params.phase : "auto";
      const phase: "auto" | "delete" | "all" = phaseRaw === "delete" || phaseRaw === "all" ? phaseRaw : "auto";

      if (actions.length === 0) {
        return err("missing_argument", "Pass a manually reviewed `actions` array.");
      }
      if (actions.length > RECOVER_ALL_HARD_CAP) {
        return err(
          "too_many_actions",
          `Cap is ${RECOVER_ALL_HARD_CAP} actions per call; received ${actions.length}. Split by sessionKey prefix and call again.`,
        );
      }

      const allow = (op: RecoverableAction): boolean => {
        if (op.do === "restore_from_archive") {
          return false;
        }
        if (phase === "auto") {
          return op.do === "repoint" || op.do === "adopt";
        }
        if (phase === "delete") {
          return op.do === "delete";
        }
        return op.do === "repoint" || op.do === "adopt" || op.do === "delete";
      };

      const ops: BatchOp[] = actions.filter(allow).map((a) => ({
        do: a.do as BatchOp["do"],
        key: a.key,
        ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        ...(a.skipExistenceCheck ? { skipExistenceCheck: true } : {}),
        ...(a.mode ? { mode: a.mode } : {}),
      }));

      const skipped = actions.length - ops.length;

      if (ops.length === 0) {
        return ok({
          phase,
          totals: { ok: 0, failed: 0, total: 0, skipped },
          chunks: 0,
          results: [],
        });
      }

      try {
        const allResults = await withGateway(async (c) => {
          const out: BatchOpResult[] = [];
          for (let i = 0; i < ops.length; i += BATCH_MAX_OPS) {
            const chunk = ops.slice(i, i + BATCH_MAX_OPS);
            for (const op of chunk) {
              const key = typeof op.key === "string" ? op.key.trim() : "";
              if (!key) {
                out.push({ key: "", do: op.do, ok: false, error: "missing key" });
                continue;
              }
              try {
                if (op.do === "repoint" || op.do === "adopt") {
                  const sessionId = typeof op.sessionId === "string" ? op.sessionId.trim() : "";
                  if (!sessionId) {
                    out.push({
                      key,
                      do: op.do,
                      ok: false,
                      error: "missing sessionId",
                    });
                    continue;
                  }
                  const r =
                    op.do === "adopt"
                      ? (
                          await adoptSession(c, {
                            key,
                            sessionId,
                            skipExistenceCheck: op.skipExistenceCheck,
                          })
                        ).payload
                      : await c.request<SessionsRepointPayload & { created?: boolean }>("sessions.repoint", {
                          key,
                          sessionId,
                          ...(op.skipExistenceCheck ? { skipExistenceCheck: true } : {}),
                        });
                  out.push({
                    key,
                    do: op.do,
                    ok: true,
                    sessionId: r?.sessionId,
                    previousSessionId: r?.previousSessionId,
                    created: r?.created === true,
                  });
                } else if (op.do === "delete") {
                  const { storeDeleted, indexDeleted, alreadyAbsent } = await runDeleteOp(
                    c,
                    key,
                    sessionDeleteMode(op.mode),
                  );
                  const matched = storeDeleted || indexDeleted;
                  out.push({
                    key,
                    do: "delete",
                    ok: matched,
                    deleted: matched,
                    alreadyAbsent,
                    ...(matched ? {} : { error: "not_found: no session matched this key (nothing deleted)" }),
                  });
                }
              } catch (e) {
                out.push({
                  key,
                  do: op.do,
                  ok: false,
                  error: e instanceof Error ? e.message : String(e),
                });
              }
            }
          }
          return out;
        });

        const okCount = allResults.filter((r) => r.ok).length;
        const failedCount = allResults.length - okCount;
        const chunks = Math.ceil(ops.length / BATCH_MAX_OPS);
        return ok({
          phase,
          totals: {
            ok: okCount,
            failed: failedCount,
            total: allResults.length,
            skipped,
          },
          chunks,
          results: allResults,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_adopt -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsAdoptTool() {
  return {
    name: "oc_sessions_adopt",
    label: "Adopt Session (orphan recovery)",
    description:
      "Create or restore the session store entry for a sessionKey that has no live entry but has a usable JSONL on disk. Use this for the 'broken chat URL' case where a previous bad bulk edit clobbered the session store entry but the transcript file is still there. Also undeletes the entry if it had a stale deletedAt marker. The tool atomically: creates the entry (or clears deletedAt), drops any stale sessionFile, clears the in-process binding cache, and broadcasts sessions.changed so the UI re-renders. Refuses if the target JSONL is not on disk (pass skipExistenceCheck: true only when you've just renamed an archive into place).",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to adopt (e.g. 'agent:main:aa:<uuid>').",
        },
        sessionId: {
          type: "string",
          description:
            "The JSONL filename UUID (without the .jsonl extension) that this sessionKey should point at. Read the JSONL header to confirm content before calling.",
        },
        skipExistenceCheck: {
          type: "boolean",
          description:
            "Skip the on-disk existence check for the target JSONL. Use only when an archive was just renamed and the FS may race the call.",
        },
      },
      required: ["key", "sessionId"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      const skipExistenceCheck = params.skipExistenceCheck === true;
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to adopt).");
      }
      if (!sessionId) {
        return err("missing_argument", "Pass `sessionId` (the target JSONL filename UUID).");
      }
      try {
        const { payload, indexed } = await withGateway((c) =>
          adoptSession(c, {
            key,
            sessionId,
            skipExistenceCheck,
          }),
        );
        return ok({
          key: payload?.key ?? key,
          sessionId: payload?.sessionId ?? sessionId,
          created: payload?.created === true,
          previousSessionId: payload?.previousSessionId,
          indexed: true,
          messageCount: indexed.messageCount,
          title: indexed.title,
          kind: indexed.kind,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_restore_from_archive -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsRestoreFromArchiveTool() {
  return {
    name: "oc_sessions_restore_from_archive",
    label: "Restore Session From Archive",
    description:
      "Restore an untrashed chat whose JSONL was archived to `.reset.<ts>` or `.deleted.<ts>`. It proves the archive is a regular file, verifies the header ID, renames that generation into place and adopts it through `sessions.repoint`. If an immutable Trash proof exists, it refuses and directs the caller to `oc_sessions_restore_from_trash`, which restores the complete child tree. Probe errors, an occupied target and header mismatches fail without being treated as absence.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to reconnect.",
        },
        archive: {
          type: "string",
          description: "Absolute path to the archive JSONL (e.g. /home/.../<sid>.jsonl.reset.<ts>).",
        },
        sessionId: {
          type: "string",
          description:
            "The expected sessionId (the JSONL filename UUID without extension). Used both to verify the archive header.id and to derive the rename target.",
        },
      },
      required: ["key", "archive", "sessionId"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const archive = typeof params.archive === "string" ? params.archive.trim() : "";
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to reconnect).");
      }
      if (!archive) {
        return err("missing_argument", "Pass `archive` (path to the .reset/.deleted file).");
      }
      if (!sessionId) {
        return err("missing_argument", "Pass `sessionId` (the JSONL filename UUID).");
      }
      // The restored file is named `<sessionId>.jsonl` beside the archive, so
      // the id is a session id and never a path.
      if (!SAFE_SESSION_ID_RE.test(sessionId)) {
        return err("invalid_session_id", `sessionId must be a session id (the JSONL filename), not '${sessionId}'.`);
      }
      if (getTrashItem("chat", key)) {
        return err(
          "trash_restore_required",
          "This chat has an immutable Trash proof. Use `oc_sessions_restore_from_trash` so every linked child and parent relationship is restored before its Trash markers are cleared.",
        );
      }

      const fs = await import("node:fs");
      const path = await import("node:path");

      try {
        const archiveStat = fs.statSync(archive);
        if (!archiveStat.isFile()) {
          return err("archive_probe_failed", `Archive path is not a regular file: ${archive}`);
        }
      } catch (e) {
        const candidate = e as NodeJS.ErrnoException;
        if (candidate?.code === "ENOENT") {
          return err("archive_not_found", `archive does not exist: ${archive}`);
        }
        return err(
          "archive_probe_failed",
          `Could not verify the archive path: ${candidate instanceof Error ? candidate.message : String(e)}`,
        );
      }
      // Read header and verify the id matches the requested sessionId.
      let headerId = null;
      try {
        const fd = fs.openSync(archive, "r");
        try {
          const buf = Buffer.alloc(2048);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          const first = buf.subarray(0, n).toString("utf8").split("\n")[0];
          const parsed = JSON.parse(first);
          if (parsed?.type === "session" && typeof parsed?.id === "string") {
            headerId = parsed.id;
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch (e) {
        return err("archive_unreadable", e instanceof Error ? e.message : String(e));
      }
      if (headerId !== sessionId) {
        return err(
          "header_mismatch",
          `archive header.id (${headerId ?? "null"}) does not match requested sessionId (${sessionId})`,
        );
      }

      const derivedPath = path.join(path.dirname(archive), `${sessionId}.jsonl`);
      try {
        fs.statSync(derivedPath);
        return err(
          "derived_already_exists",
          `${derivedPath} already exists; refusing to clobber. Move it aside first.`,
        );
      } catch (e) {
        const candidate = e as NodeJS.ErrnoException;
        if (candidate?.code !== "ENOENT") {
          return err(
            "derived_probe_failed",
            `Could not verify the restore target: ${candidate instanceof Error ? candidate.message : String(e)}`,
          );
        }
      }

      try {
        fs.renameSync(archive, derivedPath);
      } catch (e) {
        return err("rename_failed", e instanceof Error ? e.message : String(e));
      }

      // Now adopt via sessions.repoint with create:true. If that runtime write
      // fails, roll back the rename so the operator can investigate. Once the
      // store write succeeds the file must stay in place, even if the separate
      // chat-catalogue import fails.
      let payload: SessionsRepointPayload & { created?: boolean };
      try {
        payload = await withGateway((c) =>
          c.request<SessionsRepointPayload & { created?: boolean }>("sessions.repoint", {
            key,
            sessionId,
            create: true,
          }),
        );
      } catch (e) {
        // Roll back the rename so we don't leave the FS in an unexpected
        // state (archive gone, session store unchanged).
        try {
          fs.renameSync(derivedPath, archive);
        } catch {
          // best effort; the rename-back failure is logged but doesn't
          // change the error we surface to the caller.
        }
        return err("adopt_failed", e instanceof Error ? e.message : String(e));
      }

      try {
        const canonicalKey = payload?.key ?? key;
        const indexed = await withGateway((c) => indexAdoptedSession(c, canonicalKey, payload?.sessionId ?? sessionId));
        return ok({
          key: canonicalKey,
          sessionId,
          created: payload?.created === true,
          previousSessionId: payload?.previousSessionId,
          renamedFrom: archive,
          renamedTo: derivedPath,
          indexed: true,
          messageCount: indexed.messageCount,
          title: indexed.title,
          kind: indexed.kind,
        });
      } catch (e) {
        return err(
          "chat_catalogue_error",
          `Session was restored and adopted, but the 1p.db chat catalogue could not be updated: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_delete -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsDeleteTool() {
  return {
    name: "oc_sessions_delete",
    label: "Trash or Permanently Delete Chat",
    description:
      'Move a chat and every linked child chat to the global Trash, or permanently delete the complete subtree\'s runtime entries, captured transcript generations, typed Trash records, parent links and chat-catalogue rows. `mode` defaults to `trash`, which is reversible and preserves live transcripts. Use `mode: "permanent"` only when the operator explicitly wants irreversible deletion. Use `mode: "force_permanent"` only when the operator explicitly asks to remove a broken typed Trash record that normal permanent deletion refused. It purges only the immutable trashed generations and preserves a different current generation at the same key. If the entire requested tree is authoritatively absent, the tool verifies `sessions.delete` for every exact runtime identity and returns `alreadyAbsent: true` without creating a Trash marker. Permission, database and filesystem uncertainty remain errors. Never edit `sessions.db`, `1p.db` or transcript files by hand.',
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The complete sessionKey to trash or permanently delete.",
        },
        mode: {
          type: "string",
          enum: ["trash", "permanent", "force_permanent"],
          description:
            "`trash` keeps the chat recoverable (default). `permanent` performs guarded irreversible deletion. `force_permanent` removes only the generations frozen in a broken Trash record and preserves any different current generation.",
        },
      },
      required: ["key"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const mode = sessionDeleteMode(params.mode);
      if (
        params.mode !== undefined &&
        params.mode !== "trash" &&
        params.mode !== "permanent" &&
        params.mode !== "force_permanent"
      ) {
        return err("invalid_argument", "`mode` must be `trash`, `permanent` or `force_permanent`.");
      }
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to delete).");
      }
      try {
        // A Trash move only changes the shared Trash and chat indexes. A
        // permanent delete also removes the runtime store/transcript first.
        const { canonicalKey, storeDeleted, indexDeleted, alreadyAbsent } = await withGateway((c) =>
          runDeleteOp(c, key, mode),
        );
        // If neither the store nor the index had a row, the key matched nothing
        // (commonly a truncated/wrong sessionKey). Surface it instead of
        // reporting a phantom success -- a no-op delete reading as "ok" once led
        // an operator to believe throwaway chats were cleared when nothing was.
        if (!storeDeleted && !indexDeleted) {
          return err(
            "not_found",
            `No session matched key "${key}"; nothing was deleted. Check for a truncated or wrong sessionKey.`,
          );
        }
        return ok({
          key: canonicalKey,
          mode,
          trashed: mode === "trash" && indexDeleted && !alreadyAbsent,
          permanentlyDeleted: mode !== "trash" && (storeDeleted || indexDeleted),
          forced: mode === "force_permanent",
          alreadyAbsent,
          storeDeleted,
          indexDeleted,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_restore_from_trash
// ---------------------------------------------------------------------------

export function createSessionsRestoreFromTrashTool() {
  return {
    name: "oc_sessions_restore_from_trash",
    label: "Restore Chat From Trash",
    description:
      "Restore a chat and every linked child chat from the global Trash. The tool uses the immutable Trash proof for each chat, restores the captured current transcript generation and parent link through the gateway, then removes the complete Trash subtree only after every member is verified. It refuses generation conflicts and incomplete child restoration.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The complete sessionKey of any chat in the trashed group.",
        },
      },
      required: ["key"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      if (!key) {
        return err("missing_argument", "Pass `key` (the trashed chat's sessionKey).");
      }
      try {
        const result = await withGateway((c) => runRestoreFromTrashOp(c, key));
        if (result.restoredSessionKeys.length === 0) {
          return err("not_found", `No Trash item matched key "${key}"; nothing was restored.`);
        }
        return ok({
          key: result.canonicalKey,
          restored: true,
          restoredCount: result.restoredSessionKeys.length,
          sessionKeys: result.restoredSessionKeys,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_cache_status -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsCacheStatusTool() {
  return {
    name: "oc_sessions_cache_status",
    label: "Session Cache Status",
    description:
      "Read-only inspection of the in-process binding cache. Returns size, maxSize, hits, misses, evictions, and hit rate. Use to spot a cache that's running hot (low hit rate = lots of churn) or filling up (evictions > 0 means we've hit the cap and started rolling).",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const payload = await withGateway((c) => c.request<SessionsCacheStatusPayload>("sessions.cache_status", {}));
        return ok({ cache: payload?.cache });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_find_reset_stubs -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------
// Detection for the "reset swap" fault that oc_session_index_repair does not cover.
//
// A directive-only turn (most commonly `/model`, also a reset, channel
// auto-rotation) can trigger a session RESET: the live transcript is renamed
// to `<oldId>.jsonl.reset.<ts>` and a fresh EMPTY stub is slotted in under the
// same sessionKey -- root entry is a gateway-injected ack ("Model set to ..."
// / "Model reset to default ..."), `parentId:null`, header `cwd:"/app"` (the
// runtime process dir, not the agent workspace). The four-surface scan reports
// GREEN because sessions.db + the 1p.db catalogue + the binding cache all agree on
// the stub -- they just agree on the wrong file. The chat opens blank and the
// real conversation sits untouched in the archive next to it.
//
// This tool pairs each blank stub with the `.reset`/`.deleted` archive made at
// the same instant and emits ready-to-apply `oc_sessions_restore_from_archive`
// proposals. Read-only: it never moves files or touches the index. Pass each
// proposal to oc_sessions_restore_from_archive to actually reconnect.

interface ResetStubProposal {
  do: "restore_from_archive";
  key: string;
  archive: string;
  sessionId: string;
  reason: string;
  kind: "stub-swap" | "missing-jsonl";
  stub?: { sessionId: string; bytes: number; cwd: string | null; createdAt: string | null };
  archiveInfo: { bytes: number; archivedAt: string | null };
}

// Real conversations dwarf this; only files under it are parsed to decide
// "is this a content-empty stub?". A blank model-flip stub is ~0.5-3 KB.
const STUB_MAX_BYTES = 16_384;
// A reset writes the archive, then creates the stub a beat later. The stub
// header timestamp lands within this window AFTER the archive's reset ts.
const RESET_MATCH_WINDOW_MS = 20_000;
const FIND_HARD_CAP = 2_000;

/** Turn `2026-06-08T12-20-53.328Z` (filename form) into a parseable ISO. */
function parseArchiveTs(raw: string): number | null {
  const iso = raw.replace(/T(\d{2})-(\d{2})-(\d{2})/, "T$1:$2:$3");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function createSessionsFindResetStubsTool() {
  return {
    name: "oc_sessions_find_reset_stubs",
    label: "Find Reset-Swapped Chats",
    description:
      "Find chats that open blank because a reset, usually a `/model` switch, archived the real transcript to `.reset.<ts>` and replaced it with an empty stub. The runtime store in `sessions.db`, the 1p.db catalogue and the binding cache can all agree on that stub, so ordinary divergence checks remain green. This read-only tool pairs each stub with the archive made at the same instant and returns `oc_sessions_restore_from_archive` proposals. It also finds runtime rows whose current JSONL is authoritatively absent but has a matching archive. A directory or file probe error is reported, never treated as absence.",
    parameters: {
      type: "object",
      properties: {
        agentId: {
          type: "string",
          description: "Agent whose sessions to scan (default 'main').",
        },
        sessionKeyPrefix: {
          type: "string",
          description:
            "Optional filter, e.g. 'agent:main:aa:' to scan only webchat sessions and skip cron/flowdown/subagent keys.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const agentId = typeof params.agentId === "string" && params.agentId.trim() ? params.agentId.trim() : "main";
      const keyPrefix = typeof params.sessionKeyPrefix === "string" ? params.sessionKeyPrefix.trim() : "";

      const fs = await import("node:fs");
      const path = await import("node:path");

      // The per-agent session entries now live in the shared SQLite store (the
      // sessions.json file was migrated away). Read this agent's entries from
      // the store; the archive + JSONL scanning below still works off the real
      // files in sessionsDir. The storePath only supplies the agent namespace,
      // and both come from the one resolver every reader of the store uses.
      const storePath = resolveStorePath(undefined, { agentId });
      const sessionsDir = path.dirname(storePath);
      const index: Record<string, { sessionId?: unknown }> = {};
      try {
        SessionStore.forEach(storePath, (row) => {
          index[row.sessionKey] = row.entry as { sessionId?: unknown };
        });
      } catch (e) {
        return err("session_store_unreadable", e instanceof Error ? e.message : String(e));
      }

      // Index the archives once: sid -> best (largest) archive, plus a flat
      // list for timestamp matching.
      const archiveRe = /^(.+)\.jsonl\.(reset|deleted)\.(.+)$/;
      interface Arch {
        path: string;
        sid: string;
        tsMs: number | null;
        bytes: number;
      }
      const archives: Arch[] = [];
      const archiveBySid = new Map<string, Arch>();
      let dirEntries: string[] = [];
      try {
        dirEntries = fs.readdirSync(sessionsDir);
      } catch (e) {
        return err("sessions_dir_unreadable", e instanceof Error ? e.message : String(e));
      }
      for (const name of dirEntries) {
        const m = archiveRe.exec(name);
        if (!m) {
          continue;
        }
        const full = path.join(sessionsDir, name);
        let bytes = 0;
        try {
          const archiveStat = fs.statSync(full);
          if (!archiveStat.isFile()) {
            return err("archive_probe_failed", `Archive path is not a regular file: ${full}`);
          }
          bytes = archiveStat.size;
        } catch (e) {
          return err(
            "archive_probe_failed",
            `Could not verify archive ${full}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        const a: Arch = { path: full, sid: m[1], tsMs: parseArchiveTs(m[3]), bytes };
        archives.push(a);
        const prev = archiveBySid.get(a.sid);
        if (!prev || a.bytes > prev.bytes) {
          archiveBySid.set(a.sid, a);
        }
      }

      const proposals: ResetStubProposal[] = [];
      let scanned = 0;
      let stubsSeen = 0;
      let capHit = false;

      for (const [key, entry] of Object.entries(index)) {
        if (keyPrefix && !key.startsWith(keyPrefix)) {
          continue;
        }
        const sessionId = typeof entry?.sessionId === "string" ? entry.sessionId : "";
        if (!sessionId) {
          continue;
        } // empty sessionId is Class 3 -- oc_session_index_repair's job
        scanned++;
        if (scanned > FIND_HARD_CAP) {
          capHit = true;
          break;
        }
        const livePath = path.join(sessionsDir, `${sessionId}.jsonl`);

        // --- Class 2a: live JSONL absent but an archive for THIS sessionId exists ---
        let liveBytes: number | null = null;
        try {
          const liveStat = fs.statSync(livePath);
          if (!liveStat.isFile()) {
            return err("transcript_probe_failed", `Transcript path is not a regular file: ${livePath}`);
          }
          liveBytes = liveStat.size;
        } catch (e) {
          const candidate = e as NodeJS.ErrnoException;
          if (candidate?.code !== "ENOENT") {
            return err(
              "transcript_probe_failed",
              `Could not verify transcript ${livePath}: ${candidate instanceof Error ? candidate.message : String(e)}`,
            );
          }
        }
        if (liveBytes === null) {
          const arch = archiveBySid.get(sessionId);
          if (arch) {
            proposals.push({
              do: "restore_from_archive",
              key,
              archive: arch.path,
              sessionId,
              kind: "missing-jsonl",
              reason: "sessions.db points at an absent current JSONL; a matching archive exists on disk",
              archiveInfo: {
                bytes: arch.bytes,
                archivedAt: arch.tsMs ? new Date(arch.tsMs).toISOString() : null,
              },
            });
          }
          continue;
        }

        // --- Class 5: live JSONL exists but is a content-empty reset stub ---
        const bytes = liveBytes;
        if (bytes > STUB_MAX_BYTES) {
          continue;
        } // real content -- not a stub

        // Parse the small file: is it directives-only?
        let realTurns = 0;
        let headerCwd: string | null = null;
        let headerTs: number | null = null;
        let sawHeader = false;
        try {
          const lines = fs.readFileSync(livePath, "utf8").split("\n");
          for (const line of lines) {
            const t = line.trim();
            if (!t) {
              continue;
            }
            let o: any;
            try {
              o = JSON.parse(t);
            } catch {
              continue;
            }
            if (o?.type === "session") {
              sawHeader = true;
              headerCwd = typeof o.cwd === "string" ? o.cwd : null;
              headerTs = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : null;
              continue;
            }
            const msg = o?.message;
            if (!msg || typeof msg !== "object") {
              continue;
            }
            // A typed system entry (a mode change, a Sidekick line, the
            // trailing context) is written into a fresh chat without anybody
            // speaking, so it is never a turn and never makes a stub real.
            if (isTypedSystemEntry(msg)) {
              continue;
            }
            if (msg.role === "user") {
              const c = msg.content;
              const txt = typeof c === "string" ? c : Array.isArray(c) && c[0]?.text ? String(c[0].text) : "";
              if (!txt.startsWith("/model") && !txt.includes("[[oc:")) {
                realTurns++;
              }
            } else if (msg.role === "assistant") {
              // A directive ack is gateway-injected; a real reply has a real model.
              if (msg.model && msg.model !== "gateway-injected") {
                realTurns++;
              }
            }
          }
        } catch (e) {
          return err(
            "transcript_read_failed",
            `Could not read transcript ${livePath}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        if (!sawHeader || realTurns > 0) {
          continue;
        } // has real conversation -- not a blank stub
        stubsSeen++;

        // Pair with the archive written at the reset instant (just before the
        // stub's creation). Prefer the largest such archive (the real chat).
        if (headerTs == null) {
          continue;
        }
        let best: Arch | null = null;
        for (const a of archives) {
          if (a.tsMs == null) {
            continue;
          }
          const delta = headerTs - a.tsMs; // stub created just after the reset archive
          if (delta < -2_000 || delta > RESET_MATCH_WINDOW_MS) {
            continue;
          }
          if (a.bytes <= bytes) {
            continue;
          } // archive must hold more than the stub
          if (!best || a.bytes > best.bytes) {
            best = a;
          }
        }
        if (!best) {
          continue;
        }

        proposals.push({
          do: "restore_from_archive",
          key,
          archive: best.path,
          sessionId: best.sid,
          kind: "stub-swap",
          reason:
            "live transcript is a blank reset stub (directives only); a larger archive was created at the same instant",
          stub: {
            sessionId,
            bytes,
            cwd: headerCwd,
            createdAt: headerTs ? new Date(headerTs).toISOString() : null,
          },
          archiveInfo: {
            bytes: best.bytes,
            archivedAt: best.tsMs ? new Date(best.tsMs).toISOString() : null,
          },
        });
      }

      return ok({
        agentId,
        sessionsDir,
        scanned,
        archivesOnDisk: archives.length,
        stubsSeen,
        proposalsCount: proposals.length,
        capHit,
        proposals,
        note:
          proposals.length > 0
            ? "Apply each proposal with oc_sessions_restore_from_archive({ key, archive, sessionId }). Read the archive header / a few turns first to confirm it's the right conversation."
            : "No reset-swapped chats found. If a chat still opens blank, start with an oc_session_index_repair dry-run, then use typed Trash restore/delete for any removed chat.",
      });
    },
  };
}
