import { DEFAULT_PROJECT_ID, getDb, sqlParams } from "./db.js";
import { deleteSessionProjectIds, setSessionProjectIds } from "./projects.js";

export const CHAT_TRASH_TYPE = "chat" as const;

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
};

export type TrashedChatListOptions = {
  projectId?: string;
  excludeAgentIds?: string[];
  excludeSessionKeyContains?: string[];
  allowSessionKeyContains?: string[];
  limit?: number;
  skip?: number;
  /** @deprecated Use `skip`. Kept for older gateway callers. */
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

type IndexedChatSnapshot = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  deletedAt: string | null;
};

function now(): string {
  return new Date().toISOString();
}

function deriveAgentId(sessionKey: string): string {
  const match = /^agent:([^:]+):/i.exec(sessionKey);
  return match?.[1]?.trim() || "main";
}

function normaliseTreeItems(rootKey: string, items: TrashChatTreeItem[]): TrashChatTreeItem[] {
  const byKey = new Map<string, TrashChatTreeItem>();
  for (const item of [{ key: rootKey }, ...items]) {
    const key = item.key.trim();
    if (!key) continue;
    const parentKey = typeof item.parentKey === "string" && item.parentKey.trim()
      ? item.parentKey.trim()
      : null;
    byKey.set(key, {
      key,
      parentKey,
      parentRelation: item.parentRelation === "spawnedBy" || item.parentRelation === "parentSessionKey"
        ? item.parentRelation
        : null,
      sessionId: item.sessionId?.trim() || undefined,
      agentId: item.agentId?.trim() || undefined,
      title: typeof item.title === "string" ? item.title : null,
    });
  }
  return [...byKey.values()];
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
    conditions.push(`session.agentId NOT IN (${excludedAgents.map(() => "?").join(",")})`);
    bindings.push(...excludedAgents);
  }

  const excluded = clean(opts?.excludeSessionKeyContains);
  if (excluded.length === 0) return;
  const allowed = clean(opts?.allowSessionKeyContains);
  const excludedSql = excluded.map(() => "trash.entityKey LIKE ? ESCAPE '\\'").join(" OR ");
  const allowedSql = allowed.map(() => "trash.entityKey LIKE ? ESCAPE '\\'").join(" OR ");
  conditions.push(
    allowedSql ? `(NOT (${excludedSql}) OR (${allowedSql}))` : `NOT (${excludedSql})`,
  );
  bindings.push(...excluded.map(likeFragment), ...allowed.map(likeFragment));
}

function chatWhere(opts?: Omit<TrashedChatListOptions, "limit" | "skip" | "offset">): {
  sql: string;
  bindings: unknown[];
} {
  const conditions: string[] = [];
  const bindings: unknown[] = [];
  appendChatFilters(conditions, bindings, opts);
  return {
    sql: `WHERE ${conditions.join(" AND ")}`,
    bindings,
  };
}

/** Move a chat subtree into shared Trash without touching live transcripts/store entries. */
export function trashChatMoveTree(
  rootKeyValue: string,
  treeItems: TrashChatTreeItem[] = [],
): TrashedChatRow[] {
  const rootKey = rootKeyValue.trim();
  if (!rootKey) return [];
  const db = getDb();
  const root = db.prepare(
    `SELECT sessionKey, sessionId, agentId, projectId, title, deletedAt
       FROM session_index
      WHERE sessionKey = ?`,
  ).get(...sqlParams(rootKey)) as IndexedChatSnapshot | undefined;
  const rootSeed = treeItems.find((item) => item.key.trim() === rootKey);
  if (!root && !rootSeed?.sessionId?.trim()) return [];

  const deletedAt = root?.deletedAt ?? now();
  const inheritedProjectId = root?.projectId || DEFAULT_PROJECT_ID;
  const items = normaliseTreeItems(rootKey, treeItems);
  const ensureSession = db.prepare(
    `INSERT INTO session_index
      (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt, deletedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionKey) DO UPDATE SET
       sessionId = CASE
         WHEN COALESCE(session_index.sessionId, '') = '' THEN excluded.sessionId
         ELSE session_index.sessionId
       END,
       agentId = COALESCE(NULLIF(session_index.agentId, ''), excluded.agentId),
       title = COALESCE(session_index.title, excluded.title),
       deletedAt = COALESCE(session_index.deletedAt, excluded.deletedAt)`,
  );
  const putTrash = db.prepare(
    `INSERT INTO trash_index
      (entityType, entityKey, parentKey, parentRelation, projectId, title, deletedAt)
     SELECT ?, sessionKey, ?, ?, projectId, title, ?
       FROM session_index
      WHERE sessionKey = ?
     ON CONFLICT(entityType, entityKey) DO UPDATE SET
       parentKey = COALESCE(excluded.parentKey, trash_index.parentKey),
       parentRelation = COALESCE(excluded.parentRelation, trash_index.parentRelation),
       projectId = excluded.projectId,
       title = excluded.title`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of items) {
      const timestamp = now();
      ensureSession.run(...sqlParams(
        item.key,
        item.sessionId ?? "",
        item.agentId ?? deriveAgentId(item.key),
        inheritedProjectId,
        item.title ?? null,
        timestamp,
        timestamp,
        deletedAt,
      ));
      putTrash.run(...sqlParams(
        CHAT_TRASH_TYPE,
        item.parentKey ?? null,
        item.parentRelation ?? null,
        deletedAt,
        item.key,
      ));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return trashChatSubtree(rootKey);
}

/** Move one indexed chat. Callers with gateway tree data should use trashChatMoveTree. */
export function trashChatMove(sessionKeyValue: string): boolean {
  return trashChatMoveTree(sessionKeyValue).length > 0;
}

export function trashChatSubtreeKeys(rootKeyValue: string): string[] {
  const rootKey = rootKeyValue.trim();
  if (!rootKey) return [];
  return (getDb().prepare(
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
  ).all(...sqlParams(CHAT_TRASH_TYPE, rootKey, CHAT_TRASH_TYPE)) as Array<{ entityKey: string }>)
    .map((row) => row.entityKey);
}

/** Restore a chat subtree to the active index. */
export function trashChatRestoreTree(sessionKeyValue: string): string[] {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) return [];
  const db = getDb();
  const keys = trashChatSubtreeKeys(sessionKey);
  if (keys.length === 0) return [];

  const projectRows = db.prepare(
    `SELECT entityKey, projectId
       FROM trash_index
      WHERE entityType = ? AND entityKey IN (${keys.map(() => "?").join(",")})`,
  ).all(...sqlParams(CHAT_TRASH_TYPE, ...keys)) as Array<{
    entityKey: string;
    projectId: string;
  }>;
  const projectGroups = new Map<string, string[]>();
  for (const row of projectRows) {
    const group = projectGroups.get(row.projectId) ?? [];
    group.push(row.entityKey);
    projectGroups.set(row.projectId, group);
  }
  for (const [projectId, projectKeys] of projectGroups) {
    setSessionProjectIds(projectKeys, projectId);
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const remove = db.prepare(
      "DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?",
    );
    const restore = db.prepare(
      "UPDATE session_index SET deletedAt = NULL WHERE sessionKey = ? AND deletedAt IS NOT NULL",
    );
    const restoredKeys: string[] = [];
    for (const key of keys) {
      const indexed = db.prepare(
        "SELECT 1 AS present FROM session_index WHERE sessionKey = ?",
      ).get(...sqlParams(key));
      if (!indexed) throw new Error(`trash_chat_index_missing:${key}`);
      remove.run(...sqlParams(CHAT_TRASH_TYPE, key));
      restore.run(...sqlParams(key));
      restoredKeys.push(key);
    }
    db.exec("COMMIT");
    return restoredKeys;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function trashChatRestore(sessionKeyValue: string): boolean {
  return trashChatRestoreTree(sessionKeyValue).length > 0;
}

/** Remove a Trash subtree and all corresponding rich chat index rows. */
export function trashChatPurgeTree(sessionKeyValue: string, agentId?: string): string[] {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) return [];
  const db = getDb();
  if (agentId != null) {
    const owned = db.prepare(
      "SELECT 1 AS present FROM session_index WHERE sessionKey = ? AND agentId = ?",
    ).get(...sqlParams(sessionKey, agentId));
    if (!owned) return [];
  }

  const trashedKeys = agentId == null ? trashChatSubtreeKeys(sessionKey) : [];
  const keys = trashedKeys.length > 0 ? trashedKeys : [sessionKey];
  const projectRows = db.prepare(
    `SELECT sessionKey, projectId
       FROM session_index
      WHERE sessionKey IN (${keys.map(() => "?").join(",")})`,
  ).all(...sqlParams(...keys)) as Array<{ sessionKey: string; projectId: string }>;
  deleteSessionProjectIds(keys);

  db.exec("BEGIN IMMEDIATE");
  try {
    const removeTrash = db.prepare(
      "DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?",
    );
    const removeIndex = agentId == null
      ? db.prepare("DELETE FROM session_index WHERE sessionKey = ?")
      : db.prepare("DELETE FROM session_index WHERE sessionKey = ? AND agentId = ?");
    const removeNudgeState = db.prepare("DELETE FROM session_nudge_state WHERE sessionKey = ?");
    const purgedKeys: string[] = [];
    for (const key of keys) {
      const removedTrash = removeTrash.run(...sqlParams(CHAT_TRASH_TYPE, key));
      const removedIndex = agentId == null
        ? removeIndex.run(...sqlParams(key))
        : removeIndex.run(...sqlParams(key, agentId));
      removeNudgeState.run(...sqlParams(key));
      if (Number(removedTrash.changes) > 0 || Number(removedIndex.changes) > 0) {
        purgedKeys.push(key);
      }
    }
    const findTrash = db.prepare(
      "SELECT 1 AS present FROM trash_index WHERE entityType = ? AND entityKey = ?",
    );
    const findIndex = agentId == null
      ? db.prepare("SELECT 1 AS present FROM session_index WHERE sessionKey = ?")
      : db.prepare("SELECT 1 AS present FROM session_index WHERE sessionKey = ? AND agentId = ?");
    const findNudgeState = db.prepare(
      "SELECT 1 AS present FROM session_nudge_state WHERE sessionKey = ?",
    );
    for (const key of keys) {
      const trashRemains = findTrash.get(...sqlParams(CHAT_TRASH_TYPE, key));
      const indexRemains = agentId == null
        ? findIndex.get(...sqlParams(key))
        : findIndex.get(...sqlParams(key, agentId));
      const nudgeStateRemains = findNudgeState.get(...sqlParams(key));
      if (trashRemains || indexRemains || nudgeStateRemains) {
        throw new Error(`trash_chat_purge_unverified:${key}`);
      }
    }
    db.exec("COMMIT");
    return purgedKeys;
  } catch (error) {
    db.exec("ROLLBACK");
    const projectGroups = new Map<string, string[]>();
    for (const row of projectRows) {
      const group = projectGroups.get(row.projectId) ?? [];
      group.push(row.sessionKey);
      projectGroups.set(row.projectId, group);
    }
    for (const [projectId, projectKeys] of projectGroups) {
      setSessionProjectIds(projectKeys, projectId);
    }
    throw error;
  }
}

export function trashChatPurge(sessionKeyValue: string, agentId?: string): boolean {
  return trashChatPurgeTree(sessionKeyValue, agentId).length > 0;
}

export function trashChatSubtree(rootKeyValue: string): TrashedChatRow[] {
  const rootKey = rootKeyValue.trim();
  if (!rootKey) return [];
  return getDb().prepare(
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
     SELECT trash.entityType AS type,
            trash.entityKey AS key,
            trash.parentKey AS parentKey,
            trash.parentRelation AS parentRelation,
            trash.entityKey AS sessionKey,
            session.sessionId AS sessionId,
            session.agentId AS agentId,
            trash.projectId AS projectId,
            trash.title AS title,
            trash.deletedAt AS deletedAt
       FROM tree
       JOIN trash_index AS trash
         ON trash.entityType = ? AND trash.entityKey = tree.entityKey
       JOIN session_index AS session ON session.sessionKey = trash.entityKey
      ORDER BY trash.deletedAt ASC, trash.entityKey ASC`,
  ).all(...sqlParams(
    CHAT_TRASH_TYPE,
    rootKey,
    CHAT_TRASH_TYPE,
    CHAT_TRASH_TYPE,
  )) as TrashedChatRow[];
}

export function trashChatList(opts?: TrashedChatListOptions): TrashedChatRow[] {
  const db = getDb();
  const { sql, bindings } = chatWhere(opts);
  const requestedLimit = opts?.limit;
  const requestedSkip = opts?.skip ?? opts?.offset;
  const limit = typeof requestedLimit === "number" && Number.isFinite(requestedLimit)
    ? Math.min(Math.max(1, Math.floor(requestedLimit)), 500)
    : 100;
  const skip = typeof requestedSkip === "number" && Number.isFinite(requestedSkip)
    ? Math.max(0, Math.floor(requestedSkip))
    : 0;
  return db.prepare(
    `SELECT trash.entityType AS type,
            trash.entityKey AS key,
            trash.parentKey AS parentKey,
            trash.parentRelation AS parentRelation,
            trash.entityKey AS sessionKey,
            session.sessionId AS sessionId,
            session.agentId AS agentId,
            trash.projectId AS projectId,
            trash.title AS title,
            trash.deletedAt AS deletedAt
       FROM trash_index AS trash
       JOIN session_index AS session ON session.sessionKey = trash.entityKey
       ${sql}
      ORDER BY trash.deletedAt DESC, trash.entityKey ASC
      LIMIT ? OFFSET ?`,
  ).all(...sqlParams(...bindings, limit, skip)) as TrashedChatRow[];
}

export function trashChatCount(
  opts?: Omit<TrashedChatListOptions, "limit" | "skip" | "offset">,
): number {
  const db = getDb();
  const { sql, bindings } = chatWhere(opts);
  const row = db.prepare(
    `SELECT COUNT(*) AS count
       FROM trash_index AS trash
       JOIN session_index AS session ON session.sessionKey = trash.entityKey
       ${sql}`,
  ).get(...sqlParams(...bindings)) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

export function trashChatProjectCounts(
  opts?: Omit<TrashedChatListOptions, "projectId" | "limit" | "skip" | "offset">,
): TrashProjectCount[] {
  const db = getDb();
  const { sql, bindings } = chatWhere(opts);
  const rows = db.prepare(
    `SELECT trash.projectId AS projectId, COUNT(*) AS count
       FROM trash_index AS trash
       JOIN session_index AS session ON session.sessionKey = trash.entityKey
       ${sql}
      GROUP BY trash.projectId
      ORDER BY count DESC, trash.projectId ASC`,
  ).all(...sqlParams(...bindings)) as Array<{ projectId: string; count: number }>;
  return rows.map((row) => ({ projectId: row.projectId, count: Number(row.count) }));
}
