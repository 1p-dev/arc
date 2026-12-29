import type { MsgContext } from "../../auto-reply/templating.js";
import type { DeliveryContext } from "../../utils/delivery-context.js";
import type {
  DamagedKeysReadResult,
  SessionBatchField,
  SessionBatchFields,
  SessionDbEntryReadResult,
  SessionDbListPage,
  SessionDbRow,
  SessionListOptions,
} from "./sessions-db.js";
import {
  countSessionEntries,
  deleteCorruptSessionStoreEntryExact,
  deleteSessionStoreEntryIfSessionId,
  deleteSessionStoreEntries,
  findDamagedSessionKeys,
  findSessionEntriesByParent,
  findSessionEntriesByParents,
  forEachSessionEntry,
  getManySessionEntries,
  getManySessionFields,
  getSessionEntry,
  getSessionEntryStrict,
  importSessionStoreTitleWithoutSource,
  isSessionLabelTaken,
  listSessionEntries,
  listSessionEntriesPage,
  listSessionKeys,
  mutateSessionStoreEntry,
  mutateSessionStoreEntryWithCommit,
  readSessionUpdatedAt,
  refreshSessionTitleCache,
  reconcileSessionStoreTitle,
  recordSessionMetaFromInbound,
  restoreSessionStoreEntryIfAbsent,
  setSessionStoreTitle,
  updateLastRoute,
  updateSessionStoreEntry,
  upsertSessionStoreEntry,
} from "./store.js";
import type { GroupKeyResolution, SessionEntry, SessionTitleSource } from "./types.js";

/**
 * The session-store provider: the single façade every caller goes through to
 * reach the runtime's authoritative session-metadata store (SQLite, see
 * `sessions-db.ts`). Phase 1 made the hot per-turn write O(1); this provider is
 * the Phase 2 access layer that makes the "load the whole map to touch one row"
 * anti-pattern impossible by construction, so the store scales to 100k+
 * sessions per agent without ever materialising them all in memory.
 *
 * Reads:  `get` (point query, O(1)), `getUpdatedAt`, `list`/`forEach`
 *         (paginated / streaming), `count`.
 * Writes: `update` (read-modify-write one row), `upsert` (replace one row),
 *         `delete` (drop keys), plus the higher-level inbound ops
 *         (`recordInboundMeta`, `updateLastRoute`).
 */
export const SessionStore = {
  /** Point-query one entry by key (O(1)). */
  get(storePath: string, sessionKey: string): SessionEntry | undefined {
    return getSessionEntry(storePath, sessionKey);
  },

  /** Strict point-read: failed/unreadable authority is never reported as missing. */
  getStrict(storePath: string, sessionKey: string): SessionDbEntryReadResult {
    return getSessionEntryStrict(storePath, sessionKey);
  },

  /** Strict case-insensitive check for damaged rows across a bounded set of candidate keys. */
  findDamagedKeys(storePath: string, sessionKeys: readonly string[]): DamagedKeysReadResult {
    return findDamagedSessionKeys(storePath, sessionKeys);
  },

  /**
   * Point-query a SMALL fixed set of keys in one round-trip (O(k)). For callers
   * that probe a bounded candidate set of key spellings instead of scanning the
   * whole map. Returns a Map keyed by the requested key; only existing keys appear.
   */
  getMany(storePath: string, sessionKeys: readonly string[]): Map<string, SessionEntry> {
    return getManySessionEntries(storePath, sessionKeys);
  },

  /** Read selected JSON fields for a bounded set of `(storePath, sessionKey)` pairs in one SQLite query. */
  getManyFields(
    targets: ReadonlyArray<{ storePath: string; sessionKey: string }>,
    fields: readonly SessionBatchField[],
  ): Map<string, SessionBatchFields> {
    return getManySessionFields(targets, fields);
  },

  /** Indexed reverse lookup of persisted child sessions across agent stores. */
  findChildren(targets: readonly { agentId: string; storePath: string }[], parentSessionKey: string) {
    return findSessionEntriesByParent(targets, parentSessionKey);
  },

  /** Batched indexed reverse lookup of persisted child sessions for many parents across agent stores. */
  findChildrenBatch(targets: readonly { agentId: string; storePath: string }[], parentSessionKeys: readonly string[]) {
    return findSessionEntriesByParents(targets, parentSessionKeys);
  },

  /**
   * Whether any OTHER entry already holds `label` (no whole-map materialise). Call
   * from inside a write-locked section so the check is race-free against a
   * concurrent claim of the same label.
   */
  isLabelTaken(storePath: string, label: string, exceptKey?: string): boolean {
    return isSessionLabelTaken(storePath, label, exceptKey);
  },

  /** Read just `updatedAt` for one key (indexed column, no full deserialise). */
  getUpdatedAt(storePath: string, sessionKey: string): number | undefined {
    return readSessionUpdatedAt({ storePath, sessionKey });
  },

  /** Set the saved title under positive-provenance guards (internal default: system). */
  setTitle(
    storePath: string,
    sessionKey: string,
    title: string | null,
    source: SessionTitleSource = "system",
    options?: { publish?: boolean },
  ): ReturnType<typeof setSessionStoreTitle> {
    return setSessionStoreTitle({
      storePath,
      sessionKey,
      title,
      source,
      publish: options?.publish,
    });
  },

  /** A restored chat's title whose archive recorded no source: kept with none, so protected (#825). */
  importTitleWithoutSource(storePath: string, sessionKey: string, title: string) {
    return importSessionStoreTitleWithoutSource(storePath, sessionKey, title);
  },

  /** Import a pristine cache-only title once the authoritative row exists. */
  reconcileTitle(storePath: string, sessionKey: string): ReturnType<typeof reconcileSessionStoreTitle> {
    return reconcileSessionStoreTitle(storePath, sessionKey);
  },

  /** Restore the authority projection after a disposable cache-row restore. */
  refreshTitleCache(storePath: string, sessionKey: string): Promise<boolean> {
    return refreshSessionTitleCache(storePath, sessionKey);
  },

  /** Read-modify-write one entry; returns the merged entry, or null if absent. */
  update(
    storePath: string,
    sessionKey: string,
    update: (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>,
  ): Promise<SessionEntry | null> {
    return updateSessionStoreEntry({ storePath, sessionKey, update });
  },

  /** Create or replace one entry with a complete next value (O(1)). */
  upsert(storePath: string, sessionKey: string, entry: SessionEntry): Promise<SessionEntry> {
    return upsertSessionStoreEntry({ storePath, sessionKey, entry });
  },

  /**
   * Write one entry whole, keeping nothing of a row already at the key: what a
   * restore that replaces a chat does. `upsert` keeps the live row's load state
   * and place over a snapshot's (merge-load-state.ts); this is the declared
   * replacement that does not.
   */
  replace(storePath: string, sessionKey: string, entry: SessionEntry): Promise<SessionEntry> {
    return upsertSessionStoreEntry({ storePath, sessionKey, entry, preserveLoadState: false });
  },

  /**
   * Locked create-or-update by full value: the mutator gets the current entry
   * (or undefined) and returns the next entry, or undefined for no change.
   * `options.preserveLoadState = false` is for explicit reset or reparent only.
   */
  mutate(
    storePath: string,
    sessionKey: string,
    mutate: (existing: SessionEntry | undefined) => SessionEntry | undefined,
    options?: {
      /** Explicit reset or reparent only. */
      preserveLoadState?: boolean;
    },
  ): Promise<SessionEntry | null> {
    return mutateSessionStoreEntry({
      storePath,
      sessionKey,
      mutate,
      ...(options?.preserveLoadState !== undefined ? { preserveLoadState: options.preserveLoadState } : {}),
    });
  },

  /**
   * Put back an entry deleted a moment ago, its title columns included, unless
   * the key has an entry again.
   */
  restoreIfAbsent(storePath: string, sessionKey: string, entry: SessionEntry): Promise<SessionEntry | null> {
    return restoreSessionStoreEntryIfAbsent({ storePath, sessionKey, entry });
  },

  /** Point-write one entry and synchronously commit or restore it under one lock. */
  mutateWithCommit(params: {
    storePath: string;
    sessionKey: string;
    mutate: (existing: SessionEntry | undefined) => SessionEntry | undefined;
    commit: (current: SessionEntry | null, previous: SessionEntry | undefined) => void;
  }): Promise<SessionEntry | null> {
    return mutateSessionStoreEntryWithCommit(params);
  },

  /** Delete one or more entries by key. Refuses damaged rows unless `options.allowDamaged` is true. */
  delete(storePath: string, sessionKeys: readonly string[], options?: { allowDamaged?: boolean }): Promise<number> {
    return deleteSessionStoreEntries({
      storePath,
      sessionKeys,
      ...(options?.allowDamaged ? { allowDamaged: true } : {}),
    });
  },

  /** Delete one entry only while it still belongs to the expected generation. */
  deleteIfSessionId(
    storePath: string,
    sessionKey: string,
    sessionId: string,
    expectation?: {
      expectedUpdatedAt?: number;
      expectedSessionFile?: string | null;
      keepUserTitle?: boolean;
    },
  ): ReturnType<typeof deleteSessionStoreEntryIfSessionId> {
    return deleteSessionStoreEntryIfSessionId({
      storePath,
      sessionKey,
      sessionId,
      ...expectation,
    });
  },

  /** Exact-CAS deletion of one unreadable row identified by a strict read/page. */
  deleteCorrupt(
    storePath: string,
    sessionKey: string,
    expectation: { updatedAt: number; identity: string; keepUserTitle?: boolean },
  ): ReturnType<typeof deleteCorruptSessionStoreEntryExact> {
    return deleteCorruptSessionStoreEntryExact({
      storePath,
      sessionKey,
      ...expectation,
    });
  },

  /** One page of entries (key + entry), newest-first by default. */
  list(storePath: string, opts: SessionListOptions = {}): SessionDbRow[] {
    return listSessionEntries(storePath, opts);
  },

  /** One page plus the raw row count consumed, including skipped corrupt rows. */
  listPage(storePath: string, opts: SessionListOptions = {}): SessionDbListPage {
    return listSessionEntriesPage(storePath, opts);
  },

  /** Stream every entry in bounded pages; return `false` from `fn` to stop. */
  forEach(
    storePath: string,
    fn: (row: SessionDbRow) => void | boolean,
    opts: { batchSize?: number; order?: SessionListOptions["order"] } = {},
  ): void {
    forEachSessionEntry(storePath, fn, opts);
  },

  /** Count entries for an agent without materialising any. */
  count(storePath: string): number {
    return countSessionEntries(storePath);
  },

  /** All session keys for an agent, without deserialising any entry blob. */
  keys(storePath: string): string[] {
    return listSessionKeys(storePath);
  },

  /** Record/refresh delivery + identity metadata from an inbound message. */
  recordInboundMeta(params: {
    storePath: string;
    sessionKey: string;
    ctx: MsgContext;
    groupResolution?: GroupKeyResolution | null;
    createIfMissing?: boolean;
  }): Promise<SessionEntry | null> {
    return recordSessionMetaFromInbound(params);
  },

  /** Update the last-known delivery route for a session. */
  updateLastRoute(params: {
    storePath: string;
    sessionKey: string;
    channel?: SessionEntry["lastChannel"];
    to?: string;
    accountId?: string;
    threadId?: string | number;
    deliveryContext?: DeliveryContext;
    ctx?: MsgContext;
    groupResolution?: GroupKeyResolution | null;
  }): Promise<SessionEntry | null> {
    return updateLastRoute(params);
  },
} as const;

export type SessionStoreProvider = typeof SessionStore;
