import { getChatCatalogDb } from "../chat-catalog/store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  CHAT_TRASH_TYPE,
  type ChatTrashSnapshotV1,
  type TrashEntityType,
  type TrashImportResult,
  type TrashItem,
  type TrashItemInput,
  type TrashListOptions,
  type TrashSnapshotByType,
} from "./types.js";

type TrashRow = {
  entityType: string;
  entityKey: string;
  parentKey: string | null;
  parentRelation: string | null;
  projectId: string;
  title: string | null;
  deletedAt: string;
  snapshotVersion: number;
  snapshotJson: string;
};

type SqlValue = string | number | null;

type NormalizedTrashItem<T extends TrashEntityType = TrashEntityType> = TrashItem<T> & {
  snapshotJson: string;
};

function requiredText(value: unknown, error: string): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) {
    throw new Error(error);
  }
  return normalized;
}

function nullableText(value: unknown, error: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(error);
  }
  return value;
}

function nullableIdentifier(value: unknown, error: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(error);
  }
  const normalized = value.trim();
  return normalized || null;
}

function uniqueIdentifiers(value: unknown, error: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(error);
  }
  const identifiers = value.map((item) => requiredText(item, error));
  return [...new Set(identifiers)];
}

function normalizeChatSnapshot(
  value: unknown,
  entityKey: string,
  parentKey: string | null,
  parentRelation: string | null,
): ChatTrashSnapshotV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("trash_chat_snapshot_invalid");
  }
  const input = value as Partial<ChatTrashSnapshotV1>;
  if (input.version !== 1) {
    throw new Error("trash_chat_snapshot_version_invalid");
  }
  const sessionKey = requiredText(input.sessionKey, "trash_chat_session_key_required");
  if (sessionKey !== entityKey) {
    throw new Error("trash_chat_session_key_mismatch");
  }
  const agentId = requiredText(input.agentId, "trash_chat_agent_id_required");
  const capturedAt = requiredText(input.capturedAt, "trash_chat_captured_at_required");
  const currentSessionId = requiredText(input.currentSessionId, "trash_chat_session_id_required");
  const generationIds = uniqueIdentifiers(input.generationIds, "trash_chat_generation_ids_invalid");
  if (!generationIds.includes(currentSessionId)) {
    throw new Error("trash_chat_current_generation_missing");
  }
  const proofParent = input.parent ?? null;
  if (proofParent !== null && typeof proofParent !== "object") {
    throw new Error("trash_chat_parent_invalid");
  }
  const proofParentKey = proofParent ? requiredText(proofParent.key, "trash_chat_parent_key_invalid") : null;
  const proofParentRelation = proofParent
    ? requiredText(proofParent.relation, "trash_chat_parent_relation_invalid")
    : null;
  if (proofParentKey !== parentKey) {
    throw new Error("trash_chat_parent_key_mismatch");
  }
  if (proofParentRelation !== parentRelation) {
    throw new Error("trash_chat_parent_relation_mismatch");
  }
  if (proofParentKey === sessionKey) {
    throw new Error("trash_chat_parent_key_invalid");
  }
  if (proofParentRelation && !["spawnedBy", "parentSessionKey"].includes(proofParentRelation)) {
    throw new Error("trash_chat_parent_relation_invalid");
  }
  if (
    !Array.isArray(input.generations) ||
    !Array.isArray(input.missing) ||
    !Array.isArray(input.probeErrors) ||
    !Array.isArray(input.issues) ||
    !["complete", "current_absent", "ambiguous", "probe_error"].includes(String(input.lineageStatus))
  ) {
    throw new Error("trash_chat_proof_invalid");
  }
  const serialized = JSON.stringify({
    ...input,
    version: 1,
    capturedAt,
    sessionKey,
    agentId,
    currentSessionId,
    parent: proofParent,
    generationIds,
  });
  return JSON.parse(serialized) as ChatTrashSnapshotV1;
}

function normalizeEntityType(value: unknown): TrashEntityType {
  if (value === CHAT_TRASH_TYPE) {
    return value;
  }
  throw new Error("trash_entity_type_unsupported");
}

function normalizeSnapshot<T extends TrashEntityType>(
  entityType: T,
  value: unknown,
  entityKey: string,
  parentKey: string | null,
  parentRelation: string | null,
): TrashSnapshotByType[T] {
  switch (entityType) {
    case CHAT_TRASH_TYPE:
      return normalizeChatSnapshot(value, entityKey, parentKey, parentRelation) as TrashSnapshotByType[T];
  }
}

function normalizeTrashItem<T extends TrashEntityType>(input: TrashItemInput<T>): NormalizedTrashItem<T> {
  const entityType = normalizeEntityType(input.entityType) as T;
  const entityKey = requiredText(input.entityKey, "trash_entity_key_required");
  const parentKey = nullableIdentifier(input.parentKey, "trash_parent_key_invalid");
  const parentRelation = nullableIdentifier(input.parentRelation, "trash_parent_relation_invalid");
  if ((parentKey === null) !== (parentRelation === null)) {
    throw new Error("trash_parent_relationship_invalid");
  }
  const snapshot = normalizeSnapshot(entityType, input.snapshot, entityKey, parentKey, parentRelation);
  const snapshotJson = JSON.stringify(snapshot);
  return {
    entityType,
    entityKey,
    parentKey,
    parentRelation,
    projectId: requiredText(input.projectId, "trash_project_id_required"),
    title: nullableText(input.title, "trash_title_invalid"),
    deletedAt: requiredText(input.deletedAt, "trash_deleted_at_required"),
    snapshot,
    snapshotJson,
  };
}

function parseTrashRow<T extends TrashEntityType>(row: TrashRow): TrashItem<T> {
  const entityType = normalizeEntityType(row.entityType) as T;
  if (row.snapshotVersion !== 1) {
    throw new Error("trash_snapshot_version_unsupported");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.snapshotJson);
  } catch (error) {
    throw new Error(`trash_snapshot_invalid:${row.entityKey}`, { cause: error });
  }
  const snapshot = normalizeSnapshot(entityType, parsed, row.entityKey, row.parentKey, row.parentRelation);
  return {
    entityType,
    entityKey: row.entityKey,
    parentKey: row.parentKey,
    parentRelation: row.parentRelation,
    projectId: row.projectId,
    title: row.title,
    deletedAt: row.deletedAt,
    snapshot,
  };
}

function allTrashColumns(): string {
  return `entityType, entityKey, parentKey, parentRelation, projectId, title,
          deletedAt, snapshotVersion, snapshotJson`;
}

function assertMatchingExisting(existing: TrashRow, item: NormalizedTrashItem): void {
  const existingItem = parseTrashRow(existing);
  if (
    item.entityType === CHAT_TRASH_TYPE &&
    existingItem.entityType === CHAT_TRASH_TYPE &&
    existingItem.snapshot.currentSessionId !== item.snapshot.currentSessionId
  ) {
    throw new Error(`trash_generation_conflict:${item.entityKey}`);
  }
  if (
    existing.parentKey !== item.parentKey ||
    existing.parentRelation !== item.parentRelation ||
    existing.projectId !== item.projectId ||
    existing.title !== item.title ||
    existing.deletedAt !== item.deletedAt ||
    existing.snapshotVersion !== item.snapshot.version ||
    existing.snapshotJson !== item.snapshotJson
  ) {
    throw new Error(`trash_item_conflict:${item.entityType}:${item.entityKey}`);
  }
}

type TrashStoreRevisionState = {
  revision: number;
};

const trashRevisionState = resolveGlobalSingleton<TrashStoreRevisionState>(
  Symbol.for("player-one.trash.store-revision"),
  () => ({ revision: 0 }),
);

/** Monotonic in-process revision bumped on every `trash_index` insert or delete. */
export function trashStoreRevision(): number {
  return trashRevisionState.revision;
}

/**
 * Bump the monotonic `trash_index` revision after a committed direct-SQL
 * mutation outside `trash/store.ts` (for example restore, purge, or reaper
 * transactions that commit `trash_index` deletes alongside `session_index`).
 */
export function bumpTrashStoreRevision(): void {
  trashRevisionState.revision += 1;
}

function insertOne(item: NormalizedTrashItem): boolean {
  const db = getChatCatalogDb();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO trash_index
         (${allTrashColumns()})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      item.entityType,
      item.entityKey,
      item.parentKey,
      item.parentRelation,
      item.projectId,
      item.title,
      item.deletedAt,
      item.snapshot.version,
      item.snapshotJson,
    );
  if (Number(result.changes ?? 0) > 0) {
    bumpTrashStoreRevision();
    return true;
  }
  const existing = db
    .prepare(`SELECT ${allTrashColumns()} FROM trash_index WHERE entityType = ? AND entityKey = ?`)
    .get(item.entityType, item.entityKey) as TrashRow | undefined;
  if (!existing) {
    throw new Error("trash_insert_unverified");
  }
  assertMatchingExisting(existing, item);
  return false;
}

function normalizePagination(options: TrashListOptions): { limit: number; skip: number } {
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new Error("trash_list_limit_invalid");
  }
  if (options.skip !== undefined && (!Number.isSafeInteger(options.skip) || options.skip < 0)) {
    throw new Error("trash_list_skip_invalid");
  }
  return { limit: Math.min(options.limit ?? 100, 500), skip: options.skip ?? 0 };
}

function buildWhere(options: TrashListOptions): { sql: string; values: SqlValue[] } {
  const entityType = normalizeEntityType(options.entityType);
  const conditions = ["entityType = ?"];
  const values: SqlValue[] = [entityType];
  if (options.projectId !== undefined) {
    conditions.push("projectId = ?");
    values.push(requiredText(options.projectId, "trash_project_id_required"));
  }
  if (options.parentKey === null) {
    conditions.push("parentKey IS NULL");
  } else if (options.parentKey !== undefined) {
    conditions.push("parentKey = ?");
    values.push(requiredText(options.parentKey, "trash_parent_key_required"));
  }
  return { sql: ` WHERE ${conditions.join(" AND ")}`, values };
}

export function getTrashItem<T extends TrashEntityType>(
  entityTypeValue: T,
  entityKeyValue: string,
): TrashItem<T> | null {
  const entityType = normalizeEntityType(entityTypeValue);
  const entityKey = requiredText(entityKeyValue, "trash_entity_key_required");
  const row = getChatCatalogDb()
    .prepare(`SELECT ${allTrashColumns()} FROM trash_index WHERE entityType = ? AND entityKey = ?`)
    .get(entityType, entityKey) as TrashRow | undefined;
  return row ? parseTrashRow<T>(row) : null;
}

/** Insert an immutable item. Identical retries are idempotent; conflicts are explicit. */
export function putTrashItem<T extends TrashEntityType>(input: TrashItemInput<T>): boolean {
  return insertOne(normalizeTrashItem(input));
}

export function importTrashItems(inputs: readonly TrashItemInput[]): TrashImportResult {
  const byKey = new Map<string, NormalizedTrashItem>();
  for (const input of inputs) {
    const item = normalizeTrashItem(input);
    const mapKey = `${item.entityType}\u0000${item.entityKey}`;
    const existing = byKey.get(mapKey);
    if (existing) {
      assertMatchingExisting(
        {
          ...existing,
          snapshotVersion: existing.snapshot.version,
          snapshotJson: existing.snapshotJson,
        },
        item,
      );
    } else {
      byKey.set(mapKey, item);
    }
  }
  if (byKey.size === 0) {
    return { processed: 0, created: 0, unchanged: 0 };
  }

  const db = getChatCatalogDb();
  let created = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of byKey.values()) {
      if (insertOne(item)) {
        created += 1;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { processed: byKey.size, created, unchanged: byKey.size - created };
}

/** Stable newest-first page, with entityKey as the deterministic tie-breaker. */
export function listTrashItems<T extends TrashEntityType>(options: TrashListOptions<T>): TrashItem<T>[] {
  const { limit, skip } = normalizePagination(options);
  const where = buildWhere(options);
  const rows = getChatCatalogDb()
    .prepare(
      `SELECT ${allTrashColumns()} FROM trash_index${where.sql}
       ORDER BY deletedAt DESC, entityKey LIMIT ? OFFSET ?`,
    )
    .all(...where.values, limit, skip) as TrashRow[];
  return rows.map((row) => parseTrashRow<T>(row));
}

export function countTrashItems(options: Omit<TrashListOptions, "limit" | "skip">): number {
  const where = buildWhere(options);
  const row = getChatCatalogDb()
    .prepare(`SELECT COUNT(*) AS count FROM trash_index${where.sql}`)
    .get(...where.values) as { count: number };
  return row.count;
}

export function isChatGenerationTrashed(sessionKeyValue: string, sessionIdValue: string): boolean {
  const sessionKey = requiredText(sessionKeyValue, "trash_chat_session_key_required");
  const sessionId = requiredText(sessionIdValue, "trash_chat_session_id_required");
  return Boolean(
    getChatCatalogDb()
      .prepare(
        `SELECT 1 FROM trash_index
          WHERE entityType = ? AND entityKey = ? AND snapshotVersion = 1
            AND json_extract(snapshotJson, '$.currentSessionId') = ?`,
      )
      .get(CHAT_TRASH_TYPE, sessionKey, sessionId),
  );
}

/**
 * Batch lookup of trashed chat `currentSessionId` values for a bounded set of
 * session keys using the `trash_index` primary key `(entityType, entityKey)`.
 * Only keys present in `trash_index` (v1 chat snapshots) appear in the map.
 */
export function getTrashedChatCurrentSessionIds(sessionKeyValues: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const keys = [...new Set(sessionKeyValues.map((key) => key.trim()).filter(Boolean))];
  if (keys.length === 0) {
    return out;
  }
  const db = getChatCatalogDb();
  const chunkSize = 500;
  for (let offset = 0; offset < keys.length; offset += chunkSize) {
    const chunk = keys.slice(offset, offset + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT entityKey, json_extract(snapshotJson, '$.currentSessionId') AS currentSessionId
           FROM trash_index
          WHERE entityType = ? AND snapshotVersion = 1 AND entityKey IN (${placeholders})`,
      )
      .all(CHAT_TRASH_TYPE, ...chunk) as Array<{ entityKey: string; currentSessionId: string | null }>;
    for (const row of rows) {
      out.set(row.entityKey, typeof row.currentSessionId === "string" ? row.currentSessionId : "");
    }
  }
  return out;
}

export function deleteTrashItems(entityTypeValue: TrashEntityType, entityKeyValues: readonly string[]): number {
  const entityType = normalizeEntityType(entityTypeValue);
  const entityKeys = [...new Set(entityKeyValues.map((key) => key.trim()).filter(Boolean))];
  if (entityKeys.length === 0) {
    return 0;
  }
  const db = getChatCatalogDb();
  const remove = db.prepare("DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?");
  let removed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const entityKey of entityKeys) {
      removed += Number(remove.run(entityType, entityKey).changes ?? 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (removed > 0) {
    bumpTrashStoreRevision();
  }
  return removed;
}
