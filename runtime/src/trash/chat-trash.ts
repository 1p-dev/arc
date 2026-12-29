import { getChatCatalogDb } from "../chat-catalog/store.js";
import { loadConfig } from "../config/io.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { resolveMainSessionKey } from "../config/sessions/main-session.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  captureChatTrashProof,
  dropCapturedChatTrashHistoryIndexes,
  verifyCapturedChatTrashGenerationsAbsent,
  type CaptureChatTrashProofParams,
  type ChatTrashLineageStatus,
  type ChatTrashParentRelation,
  type ChatTrashProofSnapshotV1,
} from "../gateway/chat-trash-proof.js";
import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/store.js";
import { leadLinkOf } from "../sessions/session-lineage.js";
import { scheduleChatPictureSweep } from "../sidebar/chat-picture-files.js";
import { deleteNeverRunChatRows, isNeverRunChat } from "./never-run-chat.js";
import { REPORT_PRUNE_SEED_SQL } from "./report-prune.js";
import { bumpTrashStoreRevision, getTrashItem, putTrashItem } from "./store.js";
import type { TrashItemInput } from "./types.js";

const getDb = getChatCatalogDb;
let captureTrashProof = captureChatTrashProof;

/** Test-only proof seam. Production always uses the runtime filesystem probe. */
export function setTrashProofCaptureForTests(
  capture: ((params: CaptureChatTrashProofParams) => ChatTrashProofSnapshotV1) | null,
): void {
  if (!process.env.VITEST) {
    throw new Error("trash_proof_test_override_unavailable");
  }
  captureTrashProof = capture ?? captureChatTrashProof;
}

export const CHAT_TRASH_TYPE = "chat" as const;

/**
 * The chat Trash never takes: the main session (`agent:main:main` by default),
 * which `sessions.delete` protects too. One got in through `trash.move`, which
 * had no such guard, and then could be neither deleted (protected) nor restored
 * (the main chat had moved on to a newer generation, so the snapshot no longer
 * matched), and it blocked emptying Trash (local-ai #5).
 */
export function isProtectedChatKey(sessionKey: string): boolean {
  const key = sessionKey.trim().toLowerCase();
  return key.length > 0 && key === resolveMainSessionKey(loadConfig()).toLowerCase();
}

export type TrashIndexItem = {
  type: string;
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  projectId: string;
  title: string | null;
  deletedAt: string;
};

export type TrashedChatRow = TrashIndexItem & {
  type: typeof CHAT_TRASH_TYPE;
  sessionKey: string;
  sessionId: string;
  agentId: string;
  generationIds: string[];
  lineageStatus: ChatTrashLineageStatus;
};

export type TrashedChatListOptions = {
  projectId?: string;
  excludeAgentIds?: string[];
  excludeSessionKeyContains?: string[];
  allowSessionKeyContains?: string[];
  limit?: number;
  skip?: number;
  /** @deprecated Use `skip`. Kept for older runtime callers. */
  offset?: number;
};

export type TrashProjectCount = { projectId: string; count: number };

export type TrashChatTreeItem = {
  key: string;
  parentKey?: string | null;
  parentRelation?: "spawnedBy" | "parentSessionKey" | null;
  sessionId?: string;
  agentId?: string;
  title?: string | null;
};

export type AuthoritativeChatTrashGroupMember = {
  key: string;
  sessionId?: string;
  agentId: string;
  parentKey?: string;
  parentRelation?: "spawnedBy" | "parentSessionKey";
  childKeys: string[];
  role?: "root" | "child";
  depth?: number;
};

export type AuthoritativeChatTrashGroup = {
  rootKey?: string;
  activeKey: string;
  members: AuthoritativeChatTrashGroupMember[];
};

export type AuthoritativeChatTrashGroupLoader = (sessionKey: string) => AuthoritativeChatTrashGroup | null;

export type TrashChatPurgeResult = {
  purgedKeys: string[];
  deletedIndexKeys: string[];
  preservedIndexKeys: string[];
};

export type TrashChatMoveResult = {
  items: TrashedChatRow[];
  alreadyAbsentKeys: string[];
  alreadyAbsentItems: TrashChatAlreadyAbsentItem[];
};

export type TrashChatAlreadyAbsentItem = {
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionId: string;
  agentId: string;
  title: string | null;
  generationIds: string[];
};

type IndexedChatSnapshot = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
};

type TrashChatSqlRow = {
  type: typeof CHAT_TRASH_TYPE;
  key: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  deletedAt: string;
  generationIdsJson: string;
  lineageStatus: ChatTrashLineageStatus;
};

function now(): string {
  return new Date().toISOString();
}

function deriveAgentId(sessionKey: string): string {
  const match = /^agent:([^:]+):/i.exec(sessionKey);
  return match?.[1]?.trim() || "main";
}

function sessionStorePath(agentId: string): string {
  return resolveStorePath(loadConfig().session?.store, { agentId });
}

function runtimeChat(agentId: string, sessionKey: string): SessionEntry | undefined {
  return SessionStore.get(sessionStorePath(agentId), sessionKey);
}

function normaliseTreeItems(rootKey: string, items: TrashChatTreeItem[]): TrashChatTreeItem[] {
  const byKey = new Map<string, TrashChatTreeItem>();
  for (const item of [{ key: rootKey }, ...items]) {
    const key = item.key.trim();
    if (!key) {
      continue;
    }
    const parentKey = typeof item.parentKey === "string" && item.parentKey.trim() ? item.parentKey.trim() : null;
    byKey.set(key, {
      key,
      parentKey,
      parentRelation:
        item.parentRelation === "spawnedBy" || item.parentRelation === "parentSessionKey" ? item.parentRelation : null,
      sessionId: item.sessionId?.trim() || undefined,
      agentId: item.agentId?.trim() || undefined,
      title: typeof item.title === "string" ? item.title : null,
    });
  }
  return [...byKey.values()];
}

/**
 * A chat the tree names that nothing else knows: no catalogue row, no Trash
 * record and no runtime session. It is the dangling link a parent's
 * `childSessionKeys` keeps for a child that failed to start (roll 40: a Claude
 * child whose row never landed). There is nothing to move and nothing to
 * clean, so a tree move treats it as already absent. A probe that fails proves
 * nothing, so it is not absent.
 */
function hasNoRowAnywhere(key: string, agentId: string): boolean {
  if (indexedChat(key) || getTrashItem(CHAT_TRASH_TYPE, key)) {
    return false;
  }
  try {
    return runtimeChat(agentId, key) === undefined;
  } catch {
    return false;
  }
}

function authoritativeTrashSubtree(
  rootKey: string,
  group: AuthoritativeChatTrashGroup,
): Map<string, AuthoritativeChatTrashGroup["members"][number]> {
  if (group.activeKey.trim() !== rootKey) {
    throw new Error(`trash_chat_tree_active_key_changed:${rootKey}:${group.activeKey}`);
  }
  const groupByKey = new Map(group.members.map((member) => [member.key.trim(), member]));
  const subtree = new Map<string, AuthoritativeChatTrashGroup["members"][number]>();
  const queue = [rootKey];
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (subtree.has(key)) {
      continue;
    }
    const member = groupByKey.get(key);
    if (!member) {
      throw new Error(`trash_chat_tree_member_missing:${key}`);
    }
    subtree.set(key, member);
    for (const childKeyValue of member.childKeys) {
      const childKey = childKeyValue.trim();
      if (childKey && !subtree.has(childKey)) {
        queue.push(childKey);
      }
    }
  }
  return subtree;
}

/**
 * Fill in the parent of every child the caller named by key alone from the
 * authoritative tree, so the trash rows keep the tree link (restore and purge
 * walk it) and the completeness check has nothing to dispute. A caller that
 * asserts a parent is still held to it. Before this, a chat that had spawned a
 * helper could not be trashed from the API at all: the parent alone was
 * `incomplete`, and the parent plus its children in the documented
 * `{key, sessionId}` shape was `parent_conflict` (0.3.221 delta read, three
 * chat trees left on the tenant). A probe that fails here is left for the
 * assertion below to report.
 */
function adoptAuthoritativeParents(
  rootKey: string,
  items: TrashChatTreeItem[],
  loadGroup: AuthoritativeChatTrashGroupLoader | undefined,
): void {
  const unparented = items.filter((item) => item.key !== rootKey && !item.parentKey && !item.parentRelation);
  if (!loadGroup || unparented.length === 0) {
    return;
  }
  let authoritative: Map<string, AuthoritativeChatTrashGroupMember>;
  try {
    const group = loadGroup(rootKey);
    if (!group) {
      return;
    }
    authoritative = authoritativeTrashSubtree(rootKey, group);
  } catch {
    return;
  }
  for (const item of unparented) {
    const member = authoritative.get(item.key);
    if (member?.parentKey && member.parentRelation) {
      item.parentKey = member.parentKey;
      item.parentRelation = member.parentRelation;
    }
  }
}

function assertAuthoritativeTrashTree(
  rootKey: string,
  items: TrashChatTreeItem[],
  loadGroup: AuthoritativeChatTrashGroupLoader | undefined,
  stage: "before_prepare" | "before_commit",
): void {
  if (!loadGroup) {
    throw new Error(`trash_chat_tree_probe_unavailable:${stage}`);
  }
  let group: AuthoritativeChatTrashGroup | null;
  try {
    group = loadGroup(rootKey);
  } catch (error) {
    throw new Error(`trash_chat_tree_probe_failed:${stage}:${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!group) {
    throw new Error(`trash_chat_tree_runtime_missing:${stage}:${rootKey}`);
  }
  const authoritative = authoritativeTrashSubtree(rootKey, group);
  // A chat already in the Trash left the live tree when it went there, and the
  // group leaves it out, so it is neither missing when left out nor extra when
  // named: its Trash record stays as it is.
  const submitted = new Map(
    items
      .filter((item) => authoritative.has(item.key) || !getTrashItem(CHAT_TRASH_TYPE, item.key))
      .map((item) => [item.key, item]),
  );
  // A member nothing knows (see hasNoRowAnywhere) is neither missing from a
  // caller that left it out nor held to a session id it never had. One the
  // caller named a session id for is still checked like any other.
  const isAbsentMember = (key: string): boolean => {
    const member = authoritative.get(key);
    return (
      key !== rootKey &&
      member !== undefined &&
      !member.sessionId?.trim() &&
      !submitted.get(key)?.sessionId &&
      hasNoRowAnywhere(key, member.agentId)
    );
  };
  // A member that never ran (`never-run-chat.ts`, #166) still has its row, so a
  // caller names it and the move removes the row; like the member nothing
  // knows, it is not held to a session id it never had.
  const isNeverRunMember = (key: string): boolean => {
    const member = authoritative.get(key);
    return (
      key !== rootKey &&
      member !== undefined &&
      !member.sessionId?.trim() &&
      !submitted.get(key)?.sessionId &&
      isNeverRunChat(key)
    );
  };
  const missing = [...authoritative.keys()].filter((key) => !submitted.has(key) && !isAbsentMember(key)).toSorted();
  const extra = [...submitted.keys()].filter((key) => !authoritative.has(key)).toSorted();
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `trash_chat_tree_incomplete:${stage}:missing=${missing.join(",") || "none"}:extra=${extra.join(",") || "none"}`,
    );
  }

  for (const [key, item] of submitted) {
    const member = authoritative.get(key)!;
    const sessionId = member.sessionId?.trim() || "";
    if (isAbsentMember(key) || isNeverRunMember(key)) {
      continue;
    }
    if (!sessionId) {
      throw new Error(`trash_chat_tree_session_id_missing:${stage}:${key}`);
    }
    if (item.sessionId && item.sessionId !== sessionId) {
      throw new Error(`trash_generation_conflict:${key}`);
    }
    if (item.agentId && item.agentId !== member.agentId) {
      throw new Error(`trash_chat_tree_agent_conflict:${key}`);
    }
    // Items that named no parent adopted the tree's own before this check
    // (adoptAuthoritativeParents), so what is compared here is what the
    // caller asserted.
    const submittedParent = item.parentKey && item.parentRelation ? `${item.parentRelation}:${item.parentKey}` : "";
    const authoritativeParent =
      member.parentKey && member.parentRelation ? `${member.parentRelation}:${member.parentKey}` : "";
    if (submittedParent !== authoritativeParent) {
      throw new Error(`trash_chat_tree_parent_conflict:${key}:expected=${authoritativeParent || "none"}`);
    }
  }
}

function assertNoAuthoritativeChildrenOutsideTrash(
  items: TrashedChatRow[],
  loadGroup: AuthoritativeChatTrashGroupLoader | undefined,
  stage: "before_purge" | "before_marker_commit",
): void {
  if (!loadGroup) {
    throw new Error(`trash_chat_purge_tree_probe_unavailable:${stage}`);
  }
  const recordedKeys = new Set(items.map((item) => item.sessionKey));
  for (const item of items) {
    let group: AuthoritativeChatTrashGroup | null;
    try {
      group = loadGroup(item.sessionKey);
    } catch (error) {
      throw new Error(
        `trash_chat_purge_tree_probe_failed:${stage}:${item.sessionKey}:${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!group) {
      continue;
    }
    const member = group.members.find((candidate) => candidate.key.trim() === item.sessionKey);
    if (!member) {
      throw new Error(`trash_chat_purge_tree_member_missing:${stage}:${item.sessionKey}`);
    }
    const unrecordedChildren = [
      ...new Set(member.childKeys.map((key) => key.trim()).filter((key) => key && !recordedKeys.has(key))),
    ].toSorted();
    if (unrecordedChildren.length > 0) {
      throw new Error(
        `trash_chat_purge_live_children_remaining:${stage}:${item.sessionKey}:${unrecordedChildren.join(",")}`,
      );
    }
  }
}

function clean(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))];
}

function likeFragment(fragment: string): string {
  return `%${fragment.replace(/%/g, "\\%").replace(/_/g, "\\_")}%`;
}

function appendChatFilters(
  conditions: string[],
  bindings: unknown[],
  opts?: Omit<TrashedChatListOptions, "limit" | "skip" | "offset">,
): void {
  conditions.push("trash.entityType = ?");
  bindings.push(CHAT_TRASH_TYPE);

  if (opts?.projectId) {
    conditions.push("trash.projectId = ?");
    bindings.push(opts.projectId);
  }

  const excludedAgents = clean(opts?.excludeAgentIds);
  if (excludedAgents.length > 0) {
    conditions.push(
      `json_extract(trash.snapshotJson, '$.agentId') NOT IN (${excludedAgents.map(() => "?").join(",")})`,
    );
    bindings.push(...excludedAgents);
  }

  const excluded = clean(opts?.excludeSessionKeyContains);
  if (excluded.length === 0) {
    return;
  }
  const allowed = clean(opts?.allowSessionKeyContains);
  const excludedSql = excluded.map(() => "trash.entityKey LIKE ? ESCAPE '\\'").join(" OR ");
  const allowedSql = allowed.map(() => "trash.entityKey LIKE ? ESCAPE '\\'").join(" OR ");
  conditions.push(allowedSql ? `(NOT (${excludedSql}) OR (${allowedSql}))` : `NOT (${excludedSql})`);
  bindings.push(...excluded.map(likeFragment), ...allowed.map(likeFragment));
}

function chatWhere(opts?: Omit<TrashedChatListOptions, "limit" | "skip" | "offset">): {
  sql: string;
  bindings: unknown[];
} {
  const conditions: string[] = [];
  const bindings: unknown[] = [];
  appendChatFilters(conditions, bindings, opts);
  return { sql: `WHERE ${conditions.join(" AND ")}`, bindings };
}

function indexedChat(sessionKey: string): IndexedChatSnapshot | null {
  const row = getDb()
    .prepare(
      `SELECT sessionKey, sessionId, agentId, projectId, title
       FROM session_index
      WHERE sessionKey = ?`,
    )
    .get(...sqlParams(sessionKey)) as IndexedChatSnapshot | undefined;
  return row ?? null;
}

/**
 * The generation live at this key right now, catalogue first and the runtime
 * store second, or "" when neither knows one. Both are consulted because a
 * chat can be adopted into the runtime store before the catalogue row catches
 * up, and either one naming a different generation than a stored Trash record
 * means that record no longer describes this chat.
 */
function liveChatGenerationId(item: TrashChatTreeItem): string {
  const indexed = indexedChat(item.key)?.sessionId?.trim();
  if (indexed) {
    return indexed;
  }
  const agentId = item.agentId?.trim() || deriveAgentId(item.key);
  try {
    return runtimeChat(agentId, item.key)?.sessionId?.trim() || "";
  } catch {
    return "";
  }
}

function projectIdForChat(sessionKey: string, fallback = DEFAULT_PROJECT_ID): string {
  const row = getDb()
    .prepare("SELECT project_id AS projectId FROM session_projects WHERE session_key = ?")
    .get(...sqlParams(sessionKey)) as { projectId: string } | undefined;
  return row?.projectId || fallback;
}

function validateMoveProof(snapshot: ChatTrashProofSnapshotV1): void {
  if (snapshot.lineageStatus === "probe_error") {
    throw new Error(`trash_chat_transcript_probe_failed:${snapshot.sessionKey}`);
  }
  if (snapshot.lineageStatus === "ambiguous") {
    throw new Error(`trash_chat_transcript_lineage_ambiguous:${snapshot.sessionKey}`);
  }
}

/**
 * The proof for a chat that has no generation at all.
 *
 * `session_index.sessionId` is `NOT NULL DEFAULT ''` and the catalogue names
 * the state: `bindChatSessionIdentity` answers "bound_blank" and
 * `preflightChatSessionIdentityTransition` answers "blank". A chat created and
 * never run -- `chat.send` or `sessions.create` with no turn behind it -- sits
 * there legitimately, and it has nothing on disk: no transcript, no
 * generation, nothing for `captureChatTrashProof` to walk (it refuses an empty
 * `currentSessionId` outright). So the honest proof is the empty one, and it
 * says `current_absent`, which routes the row down the already-absent path the
 * runtime uses for any chat whose transcripts are gone: `trash.move` reports
 * it, `trash.cleanupAbsent` re-verifies it is still unbound and removes the
 * stale catalogue row. Nothing is stored in `trash_index` on that path, which
 * matters here: a stored record with an empty `currentSessionId` would match
 * EVERY unbound row through the catalogue's generation join and hide chats
 * nobody trashed.
 */
function unboundChatProof(params: {
  sessionKey: string;
  agentId: string;
  parentKey: string | null;
  parentRelation: ChatTrashParentRelation | null;
}): ChatTrashProofSnapshotV1 {
  return {
    version: 1,
    capturedAt: new Date().toISOString(),
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    currentSessionId: "",
    parent:
      params.parentKey && params.parentRelation ? { key: params.parentKey, relation: params.parentRelation } : null,
    generationIds: [],
    generations: [],
    lineageStatus: "current_absent",
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

function trashInputForItem(params: {
  item: TrashChatTreeItem;
  indexed: IndexedChatSnapshot | null;
  inheritedProjectId: string;
  deletedAt: string;
}): TrashItemInput {
  const sessionId = params.item.sessionId ?? params.indexed?.sessionId ?? "";
  if (params.item.sessionId && params.indexed?.sessionId && params.item.sessionId !== params.indexed.sessionId) {
    throw new Error(`trash_generation_conflict:${params.item.key}`);
  }
  const agentId = params.item.agentId ?? params.indexed?.agentId ?? deriveAgentId(params.item.key);
  if (!sessionId) {
    // Nobody names a generation for this chat. If the runtime store does, or
    // cannot be asked, the catalogue has merely fallen behind a real chat and
    // this is not ours to remove -- keep the refusal that guarded the case.
    let live: SessionEntry | undefined;
    try {
      live = runtimeChat(agentId, params.item.key);
    } catch {
      throw new Error(`trash_chat_session_id_missing:${params.item.key}`);
    }
    if (live?.sessionId?.trim()) {
      throw new Error(`trash_chat_session_id_missing:${params.item.key}`);
    }
    return {
      entityType: CHAT_TRASH_TYPE,
      entityKey: params.item.key,
      parentKey: params.item.parentKey ?? null,
      parentRelation: params.item.parentRelation ?? null,
      projectId: projectIdForChat(params.item.key, params.indexed?.projectId || params.inheritedProjectId),
      title: params.indexed?.title ?? params.item.title ?? null,
      deletedAt: params.deletedAt,
      snapshot: unboundChatProof({
        sessionKey: params.item.key,
        agentId,
        parentKey: params.item.parentKey ?? null,
        parentRelation: params.item.parentRelation ?? null,
      }),
    };
  }
  const runtime = runtimeChat(agentId, params.item.key);
  const runtimeSessionId = runtime?.sessionId?.trim() || "";
  if (runtimeSessionId && runtimeSessionId !== sessionId) {
    throw new Error(`trash_generation_conflict:${params.item.key}`);
  }
  const projectId = projectIdForChat(params.item.key, params.indexed?.projectId || params.inheritedProjectId);
  const snapshot = captureTrashProof({
    sessionKey: params.item.key,
    agentId,
    currentSessionId: sessionId,
    storePath: sessionStorePath(agentId),
    sessionFile: runtime?.sessionFile,
    parentKey: params.item.parentKey ?? null,
    parentRelation: params.item.parentRelation ?? null,
  });
  validateMoveProof(snapshot);
  return {
    entityType: CHAT_TRASH_TYPE,
    entityKey: params.item.key,
    parentKey: params.item.parentKey ?? null,
    parentRelation: params.item.parentRelation ?? null,
    projectId,
    title: params.indexed?.title ?? params.item.title ?? null,
    deletedAt: params.deletedAt,
    snapshot,
  };
}

function ensureIndexedChat(input: TrashItemInput, fallbackTitle: string | null): void {
  const snapshot = input.snapshot;
  const timestamp = now();
  getDb()
    .prepare(
      `INSERT INTO session_index
      (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO NOTHING`,
    )
    .run(
      ...sqlParams(
        snapshot.sessionKey,
        snapshot.currentSessionId,
        snapshot.agentId,
        input.projectId,
        fallbackTitle,
        timestamp,
        timestamp,
      ),
    );
}

function clearAuthoritativelyAbsentChats(prepared: Array<{ input: TrashItemInput; existing: boolean }>): string[] {
  const assertStillAbsent = (): void => {
    for (const entry of prepared) {
      const snapshot = entry.input.snapshot;
      if (snapshot.lineageStatus !== "current_absent") {
        throw new Error(`trash_chat_absent_lineage_changed:${snapshot.sessionKey}`);
      }
      let runtime: SessionEntry | undefined;
      try {
        runtime = runtimeChat(snapshot.agentId, snapshot.sessionKey);
      } catch {
        throw new Error(`trash_chat_absent_runtime_probe_failed:${snapshot.sessionKey}`);
      }
      if (runtime) {
        throw new Error(`trash_chat_absent_runtime_remaining:${snapshot.sessionKey}`);
      }
      const absence = verifyCapturedChatTrashGenerationsAbsent(snapshot);
      if (!absence.capturedGenerationsAbsent) {
        const detail = absence.probeErrors.length > 0 ? "probe_error" : "transcript_returned";
        throw new Error(`trash_chat_absent_recheck_failed:${snapshot.sessionKey}:${detail}`);
      }
    }
  };

  assertStillAbsent();
  const keys = prepared.map((entry) => entry.input.entityKey);
  for (const entry of prepared) {
    const history = dropCapturedChatTrashHistoryIndexes(entry.input.snapshot);
    if (!history.ok) {
      throw new Error(`trash_chat_history_index_purge_failed:${entry.input.entityKey}`);
    }
  }
  purgeNudgeState(keys);

  const db = getDb();
  const removeIndex = db.prepare("DELETE FROM session_index WHERE sessionKey = ? AND sessionId = ?");
  const removeProject = db.prepare("DELETE FROM session_projects WHERE session_key = ?");
  const seedReportPrune = db.prepare(REPORT_PRUNE_SEED_SQL);
  db.exec("BEGIN IMMEDIATE");
  try {
    assertStillAbsent();
    for (const entry of prepared) {
      const snapshot = entry.input.snapshot;
      seedReportPrune.run(...sqlParams(snapshot.sessionKey, now(), snapshot.currentSessionId, snapshot.sessionKey));
    }
    for (const entry of prepared) {
      const snapshot = entry.input.snapshot;
      removeIndex.run(...sqlParams(snapshot.sessionKey, snapshot.currentSessionId));
      const current = indexedChat(snapshot.sessionKey);
      if (current?.sessionId === snapshot.currentSessionId) {
        throw new Error(`trash_chat_absent_index_cleanup_unverified:${snapshot.sessionKey}`);
      }
      if (!current) {
        removeProject.run(...sqlParams(snapshot.sessionKey));
      }
    }
    assertStillAbsent();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  scheduleChatPictureSweep();
  return keys;
}

function alreadyAbsentItem(entry: { input: TrashItemInput; title: string | null }): TrashChatAlreadyAbsentItem {
  const snapshot = entry.input.snapshot;
  return {
    key: entry.input.entityKey,
    parentKey: entry.input.parentKey,
    parentRelation:
      entry.input.parentRelation === "spawnedBy" || entry.input.parentRelation === "parentSessionKey"
        ? entry.input.parentRelation
        : null,
    sessionId: snapshot.currentSessionId,
    agentId: snapshot.agentId,
    title: entry.title,
    generationIds: [...snapshot.generationIds],
  };
}

/**
 * A row is only unbound if NOBODY names a generation for it.
 *
 * `trashInputForItem` has already asked the runtime session store. The
 * authoritative session group is the other authority `trash.move` trusts, and
 * it is where a catalogue row that has merely fallen behind a real chat shows
 * up -- the 0.3.198 shakedown's N8, which `oc_session_index_repair` exists to
 * mend. That case keeps its refusal; only a chat no authority knows a
 * generation for takes the unbound route.
 *
 * A group that cannot be loaded, or no loader at all, proves nothing, so it
 * refuses. A group of `null` is the ordinary answer for a chat with no runtime
 * session at all, which is exactly the unbound state.
 */
function assertNothingNamesAGenerationFor(
  rootKey: string,
  unboundKeys: string[],
  loadGroup: AuthoritativeChatTrashGroupLoader | undefined,
): void {
  if (unboundKeys.length === 0) {
    return;
  }
  if (!loadGroup) {
    throw new Error(`trash_chat_session_id_missing:${unboundKeys[0]}`);
  }
  let group: AuthoritativeChatTrashGroup | null;
  try {
    group = loadGroup(rootKey);
  } catch {
    throw new Error(`trash_chat_session_id_missing:${unboundKeys[0]}`);
  }
  if (!group) {
    return;
  }
  const byKey = new Map(group.members.map((member) => [member.key.trim(), member]));
  for (const key of unboundKeys) {
    if (byKey.get(key)?.sessionId?.trim()) {
      throw new Error(`trash_chat_session_id_missing:${key}`);
    }
  }
}

/** Move a complete, proven chat subtree into shared Trash without changing transcripts. */
export function trashChatMoveTreeResult(
  rootKeyValue: string,
  treeItems: TrashChatTreeItem[] = [],
  loadAuthoritativeGroup?: AuthoritativeChatTrashGroupLoader,
): TrashChatMoveResult {
  const rootKey = rootKeyValue.trim();
  if (!rootKey) {
    return { items: [], alreadyAbsentKeys: [], alreadyAbsentItems: [] };
  }
  const items = normaliseTreeItems(rootKey, treeItems);
  const protectedKey = [rootKey, ...items.map((item) => item.key)].find((key) => isProtectedChatKey(key));
  if (protectedKey) {
    throw new Error(`trash_chat_protected:${protectedKey}`);
  }
  const rootIndexed = indexedChat(rootKey);
  const rootExisting = getTrashItem(CHAT_TRASH_TYPE, rootKey);
  const rootSeed = items.find((item) => item.key === rootKey);
  if (!rootIndexed && !rootExisting && !rootSeed?.sessionId) {
    return { items: [], alreadyAbsentKeys: [], alreadyAbsentItems: [] };
  }
  adoptAuthoritativeParents(rootKey, items, loadAuthoritativeGroup);

  const deletedAt = rootExisting?.deletedAt ?? now();
  const inheritedProjectId =
    rootExisting?.projectId ?? projectIdForChat(rootKey, rootIndexed?.projectId || DEFAULT_PROJECT_ID);
  const prepared: Array<{
    input: TrashItemInput;
    title: string | null;
    existing: boolean;
    noRow?: boolean;
    neverRun?: boolean;
  }> = [];
  for (const item of items) {
    const existing = getTrashItem(CHAT_TRASH_TYPE, item.key);
    if (existing) {
      if (item.sessionId && item.sessionId !== existing.snapshot.currentSessionId) {
        throw new Error(`trash_generation_conflict:${item.key}`);
      }
      // The caller does not have to supply a generation, and `trash.move` does
      // not, so the stored record was reused on the caller's word alone. When a
      // DIFFERENT generation is live at this key the record describes something
      // else: the active catalogue hides a chat only while the snapshot's
      // generation matches the live one, so reusing it hid nothing while this
      // function answered "moved". A chat import reaches that state easily,
      // because it mints a fresh generation whenever the old transcript file is
      // still on disk, so Trash, import, Trash again left a chat that could not
      // be trashed and a record that could not be restored.
      //
      // Refusing rather than re-pointing the record: the proof is captured from
      // one generation and its reset predecessors, and an imported generation is
      // not a predecessor of the trashed one. Moving the snapshot onto it would
      // drop the older generation from the record while its transcript stayed on
      // disk, and the purge that later ran from the refreshed record would leave
      // that transcript orphaned for good.
      const capturedSessionId = existing.snapshot.currentSessionId.trim();
      const liveSessionId = liveChatGenerationId(item);
      if (liveSessionId && liveSessionId !== capturedSessionId) {
        throw new Error(`trash_generation_conflict:${item.key}`);
      }
      prepared.push({ input: existing, title: existing.title, existing: true });
      continue;
    }
    const indexed = indexedChat(item.key);
    const input = trashInputForItem({ item, indexed, inheritedProjectId, deletedAt });
    const unboundChild = item.key !== rootKey && !item.sessionId && input.snapshot.currentSessionId === "";
    prepared.push({
      input,
      title: indexed?.title ?? item.title ?? null,
      existing: false,
      noRow: unboundChild && !indexed,
      neverRun: unboundChild && indexed !== null && isNeverRunChat(item.key, getDb()),
    });
  }

  assertNothingNamesAGenerationFor(
    rootKey,
    prepared
      .filter((entry) => !entry.existing && entry.input.snapshot.currentSessionId === "")
      .map((entry) => entry.input.entityKey),
    loadAuthoritativeGroup,
  );

  let absent = prepared.filter((entry) => !entry.existing && entry.input.snapshot.lineageStatus === "current_absent");
  // A child with no row anywhere beside chats that do exist is already absent,
  // and the rest move. So is a child that never ran, whose row is all there is
  // of it (`never-run-chat.ts`, issue #166): its row goes with the move. Every
  // other absent chat keeps the refusal below.
  const neverRunKeys: string[] = [];
  if (absent.length > 0 && absent.length < prepared.length && absent.every((entry) => entry.noRow || entry.neverRun)) {
    for (const entry of absent) {
      prepared.splice(prepared.indexOf(entry), 1);
      if (entry.neverRun) {
        neverRunKeys.push(entry.input.entityKey);
      }
    }
    absent = [];
  }
  if (absent.length > 0) {
    if (absent.length !== prepared.length) {
      throw new Error("trash_chat_tree_partially_missing");
    }
    return {
      items: [],
      alreadyAbsentKeys: prepared.map((entry) => entry.input.entityKey),
      alreadyAbsentItems: prepared.map(alreadyAbsentItem),
    };
  }

  // A never-run row is removed only from the tree the group proves, so its
  // removal always takes the tree checks, even when every chat that moves is
  // already in the Trash.
  const hasNewItems = prepared.some((entry) => !entry.existing) || neverRunKeys.length > 0;
  if (hasNewItems) {
    assertAuthoritativeTrashTree(rootKey, items, loadAuthoritativeGroup, "before_prepare");
  }

  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (hasNewItems) {
      assertAuthoritativeTrashTree(rootKey, items, loadAuthoritativeGroup, "before_commit");
    }
    deleteNeverRunChatRows(db, neverRunKeys);
    for (const entry of prepared) {
      ensureIndexedChat(entry.input, entry.title);
      if (!entry.existing) {
        putTrashItem(entry.input);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { items: trashChatSubtree(rootKey), alreadyAbsentKeys: [], alreadyAbsentItems: [] };
}

/**
 * Remove stale catalogue metadata only after the runtime has verified the
 * complete absent tree. The filesystem and SessionStore authorities are
 * recaptured here, so a failed or raced runtime cleanup leaves the catalogue
 * intact for a later retry.
 */
export function trashChatFinalizeAlreadyAbsentTree(
  rootKeyValue: string,
  treeItems: TrashChatTreeItem[],
  verifiedSessionKeys: string[],
): string[] {
  const rootKey = rootKeyValue.trim();
  if (!rootKey) {
    throw new Error("trash_chat_root_key_required");
  }
  const items = normaliseTreeItems(rootKey, treeItems);
  const expectedKeys = new Set(items.map((item) => item.key));
  const verifiedKeys = new Set(verifiedSessionKeys.map((key) => key.trim()).filter(Boolean));
  if (
    expectedKeys.size === 0 ||
    expectedKeys.size !== verifiedKeys.size ||
    [...expectedKeys].some((key) => !verifiedKeys.has(key))
  ) {
    throw new Error("trash_chat_absent_verified_keys_mismatch");
  }

  const rootIndexed = indexedChat(rootKey);
  const rootSeed = items.find((item) => item.key === rootKey);
  if (!rootIndexed && !rootSeed?.sessionId) {
    throw new Error("trash_chat_absent_identity_missing");
  }
  const inheritedProjectId = projectIdForChat(rootKey, rootIndexed?.projectId || DEFAULT_PROJECT_ID);
  const prepared: Array<{
    input: TrashItemInput;
    title: string | null;
    existing: boolean;
  }> = [];
  for (const item of items) {
    if (getTrashItem(CHAT_TRASH_TYPE, item.key)) {
      throw new Error(`trash_chat_absent_marker_conflict:${item.key}`);
    }
    const indexed = indexedChat(item.key);
    const input = trashInputForItem({
      item,
      indexed,
      inheritedProjectId,
      deletedAt: now(),
    });
    if (input.snapshot.lineageStatus !== "current_absent") {
      throw new Error(`trash_chat_absent_transcript_returned:${item.key}`);
    }
    prepared.push({
      input,
      title: indexed?.title ?? item.title ?? null,
      existing: false,
    });
  }
  return clearAuthoritativelyAbsentChats(prepared);
}

export function trashChatMoveTree(
  rootKeyValue: string,
  treeItems: TrashChatTreeItem[] = [],
  loadAuthoritativeGroup?: AuthoritativeChatTrashGroupLoader,
): TrashedChatRow[] {
  return trashChatMoveTreeResult(rootKeyValue, treeItems, loadAuthoritativeGroup).items;
}

export function trashChatSubtreeKeys(rootKeyValue: string): string[] {
  const rootKey = rootKeyValue.trim();
  if (!rootKey) {
    return [];
  }
  return (
    getDb()
      .prepare(
        `WITH RECURSIVE tree(entityKey) AS (
       SELECT entityKey
         FROM trash_index
        WHERE entityType = ? AND entityKey = ?
       UNION
       SELECT child.entityKey
         FROM trash_index AS child
         JOIN tree ON child.parentKey = tree.entityKey
        WHERE child.entityType = ?
     )
     SELECT entityKey FROM tree`,
      )
      .all(...sqlParams(CHAT_TRASH_TYPE, rootKey, CHAT_TRASH_TYPE)) as Array<{ entityKey: string }>
  ).map((row) => row.entityKey);
}

function validProjectId(projectId: string): string {
  const exists = getDb()
    .prepare("SELECT 1 FROM projects WHERE id = ?")
    .get(...sqlParams(projectId));
  return exists ? projectId : DEFAULT_PROJECT_ID;
}

function assertChatReadyToRestore(item: TrashedChatRow): void {
  const storePath = sessionStorePath(item.agentId);
  const runtime = SessionStore.get(storePath, item.sessionKey);
  if (!runtime) {
    throw new Error(`trash_restore_runtime_missing:${item.sessionKey}`);
  }
  if (runtime.sessionId !== item.sessionId) {
    throw new Error(`trash_restore_runtime_generation_conflict:${item.sessionKey}`);
  }
  const runtimeParent = leadLinkOf(runtime);
  const expectedParent =
    item.parentKey && item.parentRelation ? { key: item.parentKey, relation: item.parentRelation } : null;
  if (JSON.stringify(runtimeParent) !== JSON.stringify(expectedParent)) {
    throw new Error(`trash_restore_parent_conflict:${item.sessionKey}`);
  }

  const proof = captureTrashProof({
    sessionKey: item.sessionKey,
    agentId: item.agentId,
    currentSessionId: item.sessionId,
    storePath,
    sessionFile: runtime.sessionFile,
    parentKey: item.parentKey,
    parentRelation: item.parentRelation,
  });
  validateMoveProof(proof);
  const current = proof.generations.find((generation) => generation.sessionId === item.sessionId);
  if (!current?.variants.some((variant) => variant.kind === "live")) {
    throw new Error(`trash_restore_live_transcript_missing:${item.sessionKey}`);
  }
}

/** Restore a chat subtree to the active catalogue without overwriting a newer generation. */
export function trashChatRestoreTree(sessionKeyValue: string): string[] {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return [];
  }
  const items = trashChatSubtree(sessionKey);
  if (items.length === 0) {
    return [];
  }

  for (const item of items) {
    // A protected chat that got into Trash before the move guard existed is
    // restored on the live chat's own terms: its generation moved on while it
    // sat there, and the live row is the authority. The catalogue row is
    // un-hidden as it is (the upsert below keeps an existing row's
    // generation) and the Trash record goes; nothing is repointed.
    if (isProtectedChatKey(item.sessionKey)) {
      continue;
    }
    const current = indexedChat(item.sessionKey);
    if (current?.sessionId && current.sessionId !== item.sessionId) {
      throw new Error(`trash_restore_generation_conflict:${item.sessionKey}`);
    }
    assertChatReadyToRestore(item);
  }

  const db = getDb();
  const ensure = db.prepare(
    `INSERT INTO session_index
      (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt, deletedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(sessionKey) DO UPDATE SET deletedAt = NULL`,
  );
  const setProject = db.prepare(
    `INSERT INTO session_projects (session_key, project_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       project_id = excluded.project_id,
       updated_at = excluded.updated_at`,
  );
  const remove = db.prepare("DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    const timestamp = now();
    for (const item of items) {
      const projectId = validProjectId(item.projectId);
      ensure.run(
        ...sqlParams(item.sessionKey, item.sessionId, item.agentId, projectId, item.title, timestamp, timestamp),
      );
      setProject.run(...sqlParams(item.sessionKey, projectId, timestamp));
      if (Number(remove.run(...sqlParams(CHAT_TRASH_TYPE, item.sessionKey)).changes ?? 0) !== 1) {
        throw new Error(`trash_chat_restore_unverified:${item.sessionKey}`);
      }
    }
    db.exec("COMMIT");
    bumpTrashStoreRevision();
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return items.map((item) => item.sessionKey);
}

export function trashChatRestore(sessionKeyValue: string): boolean {
  return trashChatRestoreTree(sessionKeyValue).length > 0;
}

function purgeNudgeState(sessionKeys: string[]): void {
  if (sessionKeys.length === 0) {
    return;
  }
  const db = getOrchestrationDb();
  const remove = db.prepare("DELETE FROM session_nudge_state WHERE sessionKey = ?");
  const find = db.prepare("SELECT 1 FROM session_nudge_state WHERE sessionKey = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const key of sessionKeys) {
      remove.run(...sqlParams(key));
    }
    for (const key of sessionKeys) {
      if (find.get(...sqlParams(key))) {
        throw new Error(`trash_chat_nudge_purge_unverified:${key}`);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function hardDeleteUntrashedChat(sessionKey: string, agentId: string): TrashChatPurgeResult {
  const db = getDb();
  const current = indexedChat(sessionKey);
  if (!current || current.agentId !== agentId) {
    return { purgedKeys: [], deletedIndexKeys: [], preservedIndexKeys: [] };
  }
  purgeNudgeState([sessionKey]);
  const seedReportPrune = db.prepare(REPORT_PRUNE_SEED_SQL);
  db.exec("BEGIN IMMEDIATE");
  try {
    seedReportPrune.run(...sqlParams(sessionKey, now(), current.sessionId, sessionKey));
    db.prepare("DELETE FROM session_projects WHERE session_key = ?").run(...sqlParams(sessionKey));
    const removed = db
      .prepare("DELETE FROM session_index WHERE sessionKey = ? AND sessionId = ? AND agentId = ?")
      .run(...sqlParams(sessionKey, current.sessionId, agentId));
    if (Number(removed.changes ?? 0) !== 1 || indexedChat(sessionKey)) {
      throw new Error(`trash_chat_index_purge_unverified:${sessionKey}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  scheduleChatPictureSweep();
  return { purgedKeys: [sessionKey], deletedIndexKeys: [sessionKey], preservedIndexKeys: [] };
}

/**
 * Remove a Trash subtree only after every captured transcript generation is
 * proven absent. Strict deletion refuses a different live generation; the
 * explicit recovery override preserves and reindexes it.
 */
export function trashChatPurgeTreeResult(
  sessionKeyValue: string,
  agentId?: string,
  loadAuthoritativeGroup?: AuthoritativeChatTrashGroupLoader,
  options?: { forceTrashGeneration?: boolean },
): TrashChatPurgeResult {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return { purgedKeys: [], deletedIndexKeys: [], preservedIndexKeys: [] };
  }
  const items = trashChatSubtree(sessionKey);
  if (items.length === 0) {
    return agentId
      ? hardDeleteUntrashedChat(sessionKey, agentId)
      : { purgedKeys: [], deletedIndexKeys: [], preservedIndexKeys: [] };
  }
  if (agentId && items.some((item) => item.agentId !== agentId)) {
    return { purgedKeys: [], deletedIndexKeys: [], preservedIndexKeys: [] };
  }

  const forceTrashGeneration = options?.forceTrashGeneration === true;
  if (loadAuthoritativeGroup && !forceTrashGeneration) {
    assertNoAuthoritativeChildrenOutsideTrash(items, loadAuthoritativeGroup, "before_purge");
  }

  const preservedRuntimeByKey = new Map<string, SessionEntry>();
  for (const item of items) {
    const stored = getTrashItem(CHAT_TRASH_TYPE, item.sessionKey);
    if (!stored) {
      throw new Error(`trash_chat_snapshot_missing:${item.sessionKey}`);
    }
    const absent = verifyCapturedChatTrashGenerationsAbsent(stored.snapshot);
    if (!absent.completeHistoryAbsent) {
      const detail =
        absent.probeErrors.length > 0
          ? "probe_error"
          : absent.remainingPaths.length > 0
            ? "transcript_remaining"
            : `lineage_${absent.lineageStatus}`;
      throw new Error(`trash_chat_purge_unverified:${item.sessionKey}:${detail}`);
    }
  }
  for (const item of items) {
    let runtime: SessionEntry | undefined;
    try {
      runtime = runtimeChat(item.agentId, item.sessionKey);
    } catch {
      throw new Error(`trash_chat_purge_runtime_probe_failed:${item.sessionKey}`);
    }
    if (!runtime) {
      continue;
    }
    const runtimeSessionId = runtime.sessionId?.trim() || "";
    if (runtimeSessionId === item.sessionId) {
      throw new Error(`trash_chat_purge_runtime_same_generation_remaining:${item.sessionKey}`);
    }
    if (runtimeSessionId) {
      if (!forceTrashGeneration) {
        throw new Error(`trash_chat_purge_runtime_newer_generation_conflict:${item.sessionKey}`);
      }
      preservedRuntimeByKey.set(item.sessionKey, runtime);
      continue;
    }
    throw new Error(`trash_chat_purge_runtime_generation_unverified:${item.sessionKey}`);
  }
  if (forceTrashGeneration) {
    for (const item of items) {
      let runtime: SessionEntry | undefined;
      try {
        runtime = runtimeChat(item.agentId, item.sessionKey);
      } catch {
        throw new Error(`trash_chat_purge_runtime_probe_failed:${item.sessionKey}`);
      }
      const previous = preservedRuntimeByKey.get(item.sessionKey);
      const runtimeSessionId = runtime?.sessionId?.trim() || "";
      if (runtimeSessionId === item.sessionId) {
        throw new Error(`trash_chat_purge_runtime_same_generation_remaining:${item.sessionKey}`);
      }
      if ((previous?.sessionId?.trim() || "") !== runtimeSessionId) {
        throw new Error(`trash_chat_purge_runtime_changed:${item.sessionKey}`);
      }
    }
  }
  for (const item of items) {
    const stored = getTrashItem(CHAT_TRASH_TYPE, item.sessionKey);
    if (!stored) {
      throw new Error(`trash_chat_snapshot_missing:${item.sessionKey}`);
    }
    const history = dropCapturedChatTrashHistoryIndexes(stored.snapshot);
    if (!history.ok) {
      throw new Error(`trash_chat_history_index_purge_failed:${item.sessionKey}`);
    }
  }

  const deletedIndexKeys: string[] = [];
  const preservedIndexKeys: string[] = [];
  for (const item of items) {
    const current = indexedChat(item.sessionKey);
    if (preservedRuntimeByKey.has(item.sessionKey)) {
      preservedIndexKeys.push(item.sessionKey);
    } else if (!current || !current.sessionId || current.sessionId === item.sessionId) {
      deletedIndexKeys.push(item.sessionKey);
    } else {
      preservedIndexKeys.push(item.sessionKey);
    }
  }
  purgeNudgeState(deletedIndexKeys);

  const db = getDb();
  const removeTrash = db.prepare("DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?");
  const removeIndex = db.prepare(
    "DELETE FROM session_index WHERE sessionKey = ? AND (sessionId = ? OR sessionId = '')",
  );
  const removeProject = db.prepare("DELETE FROM session_projects WHERE session_key = ?");
  const seedReportPrune = db.prepare(REPORT_PRUNE_SEED_SQL);
  const preserveRuntimeIndex = db.prepare(
    `INSERT INTO session_index
      (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt, deletedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(sessionKey) DO UPDATE SET
       sessionId = excluded.sessionId,
       agentId = excluded.agentId,
       projectId = excluded.projectId,
       title = COALESCE(session_index.title, excluded.title),
       updatedAt = CASE
         WHEN excluded.updatedAt > session_index.updatedAt THEN excluded.updatedAt
         ELSE session_index.updatedAt
       END,
       deletedAt = NULL`,
  );
  const preserveRuntimeProject = db.prepare(
    `INSERT INTO session_projects (session_key, project_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       project_id = excluded.project_id,
       updated_at = excluded.updated_at`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    if (loadAuthoritativeGroup && !forceTrashGeneration) {
      assertNoAuthoritativeChildrenOutsideTrash(items, loadAuthoritativeGroup, "before_marker_commit");
    }
    for (const item of items) {
      seedReportPrune.run(...sqlParams(item.sessionKey, now(), item.sessionId, item.sessionKey));
    }
    for (const item of items) {
      const preservedRuntime = preservedRuntimeByKey.get(item.sessionKey);
      if (preservedRuntime) {
        const timestamp = now();
        const runtimeTimestamp =
          typeof preservedRuntime.updatedAt === "number" && Number.isFinite(preservedRuntime.updatedAt)
            ? new Date(preservedRuntime.updatedAt).toISOString()
            : timestamp;
        const projectId = validProjectId(item.projectId);
        preserveRuntimeIndex.run(
          ...sqlParams(
            item.sessionKey,
            preservedRuntime.sessionId,
            item.agentId,
            projectId,
            item.title,
            runtimeTimestamp,
            runtimeTimestamp,
          ),
        );
        preserveRuntimeProject.run(...sqlParams(item.sessionKey, projectId, timestamp));
      }
      if (Number(removeTrash.run(...sqlParams(CHAT_TRASH_TYPE, item.sessionKey)).changes ?? 0) !== 1) {
        throw new Error(`trash_chat_marker_purge_unverified:${item.sessionKey}`);
      }
      if (deletedIndexKeys.includes(item.sessionKey)) {
        removeIndex.run(...sqlParams(item.sessionKey, item.sessionId));
        if (!indexedChat(item.sessionKey)) {
          removeProject.run(...sqlParams(item.sessionKey));
        }
      }
    }
    for (const item of items) {
      if (getTrashItem(CHAT_TRASH_TYPE, item.sessionKey)) {
        throw new Error(`trash_chat_marker_purge_unverified:${item.sessionKey}`);
      }
      if (deletedIndexKeys.includes(item.sessionKey) && indexedChat(item.sessionKey)) {
        throw new Error(`trash_chat_index_purge_unverified:${item.sessionKey}`);
      }
    }
    db.exec("COMMIT");
    bumpTrashStoreRevision();
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  scheduleChatPictureSweep();
  return {
    purgedKeys: items.map((item) => item.sessionKey),
    deletedIndexKeys,
    preservedIndexKeys,
  };
}

export function trashChatPurgeTree(
  sessionKeyValue: string,
  agentId?: string,
  loadAuthoritativeGroup?: AuthoritativeChatTrashGroupLoader,
): string[] {
  return trashChatPurgeTreeResult(sessionKeyValue, agentId, loadAuthoritativeGroup).purgedKeys;
}

export type TrashChatRuntimeReconcileResult =
  | "removed_absent"
  | "kept_recoverable"
  | "kept_unverified"
  | "missing_index";

/**
 * Reconcile an active catalogue row which is absent from the authoritative
 * runtime store. A healthy proof that the transcript is already absent removes
 * stale metadata. Existing transcript evidence is recoverable and is never
 * silently converted into Trash; probe uncertainty is left untouched.
 */
export function reconcileChatMissingFromRuntime(sessionKeyValue: string): TrashChatRuntimeReconcileResult {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return "missing_index";
  }
  const indexed = indexedChat(sessionKey);
  if (!indexed?.sessionId) {
    return "missing_index";
  }
  if (getTrashItem(CHAT_TRASH_TYPE, sessionKey)) {
    return "kept_recoverable";
  }

  const snapshot = captureTrashProof({
    sessionKey,
    agentId: indexed.agentId,
    currentSessionId: indexed.sessionId,
    storePath: sessionStorePath(indexed.agentId),
  });
  if (snapshot.lineageStatus === "complete") {
    return "kept_recoverable";
  }
  if (snapshot.lineageStatus !== "current_absent" || snapshot.probeErrors.length > 0 || snapshot.issues.length > 0) {
    return "kept_unverified";
  }

  const remainsAuthoritativelyAbsent = (): boolean => {
    let runtime: SessionEntry | undefined;
    try {
      runtime = runtimeChat(indexed.agentId, sessionKey);
    } catch {
      return false;
    }
    if (runtime || getTrashItem(CHAT_TRASH_TYPE, sessionKey)) {
      return false;
    }
    const absence = verifyCapturedChatTrashGenerationsAbsent(snapshot);
    return absence.capturedGenerationsAbsent && absence.probeErrors.length === 0;
  };
  if (!remainsAuthoritativelyAbsent()) {
    return "kept_unverified";
  }

  const history = dropCapturedChatTrashHistoryIndexes(snapshot);
  if (!history.ok) {
    return "kept_unverified";
  }
  purgeNudgeState([sessionKey]);

  const db = getDb();
  const seedReportPrune = db.prepare(REPORT_PRUNE_SEED_SQL);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!remainsAuthoritativelyAbsent()) {
      db.exec("ROLLBACK");
      return "kept_unverified";
    }
    seedReportPrune.run(...sqlParams(sessionKey, now(), indexed.sessionId, sessionKey));
    const removed = db
      .prepare(
        `DELETE FROM session_index
        WHERE sessionKey = ? AND sessionId = ?
          AND NOT EXISTS (
            SELECT 1 FROM trash_index
             WHERE entityType = ? AND entityKey = ?
          )`,
      )
      .run(...sqlParams(sessionKey, indexed.sessionId, CHAT_TRASH_TYPE, sessionKey));
    if (Number(removed.changes ?? 0) !== 1) {
      db.exec("ROLLBACK");
      return indexedChat(sessionKey) ? "kept_unverified" : "removed_absent";
    }
    db.prepare("DELETE FROM session_projects WHERE session_key = ?").run(...sqlParams(sessionKey));
    if (!remainsAuthoritativelyAbsent()) {
      db.exec("ROLLBACK");
      return "kept_unverified";
    }
    db.exec("COMMIT");
    return "removed_absent";
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function parseGenerationIds(value: string, sessionId: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      const ids = [...new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0))];
      if (ids.includes(sessionId)) {
        return ids;
      }
    }
  } catch {
    // The typed store will reject the row if a caller requests the full snapshot.
  }
  return [sessionId];
}

function rowToTrashedChat(row: TrashChatSqlRow): TrashedChatRow {
  return {
    type: CHAT_TRASH_TYPE,
    key: row.key,
    parentKey: row.parentKey,
    parentRelation: row.parentRelation,
    sessionKey: row.sessionKey,
    sessionId: row.sessionId,
    agentId: row.agentId,
    projectId: row.projectId,
    title: row.title,
    deletedAt: row.deletedAt,
    generationIds: parseGenerationIds(row.generationIdsJson, row.sessionId),
    lineageStatus: row.lineageStatus,
  };
}

function trashChatSelect(): string {
  return `SELECT trash.entityType AS type,
                 trash.entityKey AS key,
                 trash.parentKey AS parentKey,
                 trash.parentRelation AS parentRelation,
                 trash.entityKey AS sessionKey,
                 json_extract(trash.snapshotJson, '$.currentSessionId') AS sessionId,
                 json_extract(trash.snapshotJson, '$.agentId') AS agentId,
                 trash.projectId AS projectId,
                 trash.title AS title,
                 trash.deletedAt AS deletedAt,
                 json_extract(trash.snapshotJson, '$.generationIds') AS generationIdsJson,
                 json_extract(trash.snapshotJson, '$.lineageStatus') AS lineageStatus`;
}

export function trashChatSubtree(rootKeyValue: string): TrashedChatRow[] {
  const rootKey = rootKeyValue.trim();
  if (!rootKey) {
    return [];
  }
  const rows = getDb()
    .prepare(
      `WITH RECURSIVE tree(entityKey) AS (
       SELECT entityKey
         FROM trash_index
        WHERE entityType = ? AND entityKey = ?
       UNION
       SELECT child.entityKey
         FROM trash_index AS child
         JOIN tree ON child.parentKey = tree.entityKey
        WHERE child.entityType = ?
     )
     ${trashChatSelect()}
       FROM tree
       JOIN trash_index AS trash
         ON trash.entityType = ? AND trash.entityKey = tree.entityKey
      ORDER BY trash.deletedAt ASC, trash.entityKey ASC`,
    )
    .all(...sqlParams(CHAT_TRASH_TYPE, rootKey, CHAT_TRASH_TYPE, CHAT_TRASH_TYPE)) as TrashChatSqlRow[];
  return rows.map(rowToTrashedChat);
}

export function trashChatList(opts?: TrashedChatListOptions): TrashedChatRow[] {
  const { sql, bindings } = chatWhere(opts);
  const requestedLimit = opts?.limit;
  const requestedSkip = opts?.skip ?? opts?.offset;
  const limit =
    typeof requestedLimit === "number" && Number.isFinite(requestedLimit)
      ? Math.min(Math.max(1, Math.floor(requestedLimit)), 500)
      : 100;
  const skip =
    typeof requestedSkip === "number" && Number.isFinite(requestedSkip) ? Math.max(0, Math.floor(requestedSkip)) : 0;
  const rows = getDb()
    .prepare(
      `${trashChatSelect()}
       FROM trash_index AS trash
       ${sql}
      ORDER BY trash.deletedAt DESC, trash.entityKey ASC
      LIMIT ? OFFSET ?`,
    )
    .all(...sqlParams(...bindings, limit, skip)) as TrashChatSqlRow[];
  return rows.map(rowToTrashedChat);
}

export function trashChatCount(opts?: Omit<TrashedChatListOptions, "limit" | "skip" | "offset">): number {
  const { sql, bindings } = chatWhere(opts);
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS count FROM trash_index AS trash ${sql}`)
    .get(...sqlParams(...bindings)) as { count: number } | undefined;
  return row?.count ?? 0;
}

export function trashChatProjectCounts(
  opts?: Omit<TrashedChatListOptions, "projectId" | "limit" | "skip" | "offset">,
): TrashProjectCount[] {
  const { sql, bindings } = chatWhere(opts);
  const rows = getDb()
    .prepare(
      `SELECT trash.projectId AS projectId, COUNT(*) AS count
       FROM trash_index AS trash
       ${sql}
      GROUP BY trash.projectId
      ORDER BY count DESC, trash.projectId ASC`,
    )
    .all(...sqlParams(...bindings)) as Array<{ projectId: string; count: number }>;
  return rows.map((row) => ({ projectId: row.projectId, count: row.count }));
}
