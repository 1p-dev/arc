import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useGateway, useGatewayStatus } from "./hooks";
import type { GatewayClient } from "./client";
import { useOrchestrationEvents } from "./useOrchestrationEvents";

export type SessionIndexRow = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  title: string | null;
  isPinned: boolean;
  isArchived?: boolean;
  unread?: boolean;
  unreadAgentCount?: number;
  pinLabel: string | null;
  kind: string | null;
  model: string | null;
  messageCount: number;
  durationMs: number | null;
  firstText: string | null;
  lastText: string | null;
  firstTextAt: string | null;
  lastTextAt: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastTurnPromptTokens?: number;
  /** Completion tokens of the FINAL sub-call of that turn. Added to the prompt
   *  above to get current occupancy: the stored prompt predates the reply it
   *  produced, so without this the gauge sits a turn behind. Earlier tool-loop
   *  replies are already inside the prompt and must not be added again. */
  lastTurnOutputTokens?: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  projectId?: string;
  /** JSON describing the wide preview this session last had open. */
  currentPreview?: string | null;
  /**
   * The chat's own show, compact or hide for its messages between agents, from its session entry; absent while it
   * follows the operator's value for every chat (`hooks/useChatTeamChatDisplay.ts`).
   */
  teamChatDisplay?: string | null;
  /** A coding harness's own chat (one it started through MCP, or its `mcp` chat with an agent): every message shows. */
  harnessChat?: boolean;
  /** The coding harness the chat runs on, from its own record; absent on a chat on Arc and where none is recorded. */
  harness?: string;
};

/** A chat's start in this page: the place sent with its first message, and how many reads of its row went before. */
export type ChatStart = { runOn: string | null; readsBefore: number };

type SessionIndexEntryRecord = {
  value: SessionIndexRow | null;
  hasValue: boolean;
  fetchedAt: number;
  /** Requests sent, the newest of them that was answered, and whether the last one failed. */
  asked: number;
  answered: number;
  failed: boolean;
  /** The newest request that failed; 0 before the first. A new try leaves it as it is. */
  failedRequest: number;
  /** Set once the chat has started in this page. Kept here so it outlives the message box. */
  start: ChatStart | null;
  inflight: Promise<SessionIndexRow | null> | null;
  listeners: Set<() => void>;
};

const SESSION_INDEX_ENTRY_TTL_MS = 5_000;
const caches = new WeakMap<GatewayClient, Map<string, SessionIndexEntryRecord>>();

function cacheFor(gateway: GatewayClient): Map<string, SessionIndexEntryRecord> {
  let cache = caches.get(gateway);
  if (!cache) {
    cache = new Map();
    caches.set(gateway, cache);
  }
  return cache;
}

function recordFor(gateway: GatewayClient, sessionKey: string): SessionIndexEntryRecord {
  const cache = cacheFor(gateway);
  let record = cache.get(sessionKey);
  if (!record) {
    record = {
      value: null,
      hasValue: false,
      fetchedAt: 0,
      asked: 0,
      answered: 0,
      failed: false,
      failedRequest: 0,
      start: null,
      inflight: null,
      listeners: new Set(),
    };
    cache.set(sessionKey, record);
  }
  return record;
}

function notify(record: SessionIndexEntryRecord): void {
  for (const listener of record.listeners) listener();
}

/**
 * Synthetic UI scope keys (such as `inbox-entry:<id>`, or `inbox-entry:` while an entry is loading or read-only)
 * and keys with empty colon segments are not gateway sessions; never ask `session_index.get` for them.
 */
export function isIndexableSessionKey(sessionKey: string | null | undefined): sessionKey is string {
  if (typeof sessionKey !== "string") return false;
  const trimmed = sessionKey.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase().startsWith("inbox-entry:")) return false;
  return trimmed.split(":").every((segment) => segment.trim().length > 0);
}

export function getCachedSessionIndexEntry(
  gateway: GatewayClient,
  sessionKey: string,
): SessionIndexRow | null {
  if (!isIndexableSessionKey(sessionKey)) return null;
  return recordFor(gateway, sessionKey).value;
}

export async function loadSessionIndexEntry(
  gateway: GatewayClient,
  sessionKey: string,
  options: { force?: boolean } = {},
): Promise<SessionIndexRow | null> {
  if (!isIndexableSessionKey(sessionKey)) return null;
  const record = recordFor(gateway, sessionKey);
  if (gateway.status !== "connected") return record.value;

  if (record.inflight) {
    return record.inflight;
  }
  if (
    !options.force
    && record.hasValue
    && Date.now() - record.fetchedAt < SESSION_INDEX_ENTRY_TTL_MS
  ) {
    return record.value;
  }

  record.asked += 1;
  const request = record.asked;
  const pending = gateway.request("session_index.get", { sessionKey }).then(
    (response) => {
      record.inflight = null;
      if (response.ok && response.payload) {
        record.value = (
          response.payload as { session?: SessionIndexRow | null }
        ).session ?? null;
        record.hasValue = true;
        record.fetchedAt = Date.now();
        record.answered = request;
        record.failed = false;
      } else {
        record.failed = true;
        record.failedRequest = request;
      }
      notify(record);

      return record.value;
    },
    (error) => {
      record.inflight = null;
      record.failed = true;
      record.failedRequest = request;
      notify(record);
      throw error;
    },
  );
  record.inflight = pending;
  return pending;
}

export function patchCachedSessionIndexEntry(
  gateway: GatewayClient,
  sessionKey: string,
  patch: Partial<SessionIndexRow>,
): void {
  const record = recordFor(gateway, sessionKey);
  if (!record.hasValue || !record.value) return;
  record.value = { ...record.value, ...patch };
  record.fetchedAt = Date.now();
  notify(record);
}

export function invalidateSessionIndexEntry(
  gateway: GatewayClient,
  sessionKey: string,
): void {
  recordFor(gateway, sessionKey).fetchedAt = 0;
}

export function clearSessionIndexReadCache(gateway: GatewayClient): void {
  caches.delete(gateway);
}

function subscribe(
  gateway: GatewayClient,
  sessionKey: string | null | undefined,
  listener: () => void,
): () => void {
  if (!sessionKey) return () => {};
  const record = recordFor(gateway, sessionKey);
  record.listeners.add(listener);
  return () => record.listeners.delete(listener);
}

/** Reads the row with a request sent from now on: one already on its way may be from before what is asked about. */
function readSessionIndexEntryAgain(gateway: GatewayClient, sessionKey: string): void {
  const record = recordFor(gateway, sessionKey);
  // An earlier failure says nothing about this read.
  record.failed = false;
  notify(record);
  const read = () => loadSessionIndexEntry(gateway, sessionKey, { force: true });
  void (record.inflight?.then(read, read) ?? read()).catch(() => {});
}

/**
 * The runtime accepted a new chat's first message, sent with `runOn` as its place (null for none picked). It has
 * recorded the chat's harness by then, so the row is read again; answers to earlier requests say nothing about it.
 */
export function noteChatStarted(gateway: GatewayClient, sessionKey: string, runOn: string | null): void {
  if (!isIndexableSessionKey(sessionKey)) return;
  const record = recordFor(gateway, sessionKey);
  record.start = { runOn, readsBefore: record.asked };
  readSessionIndexEntryAgain(gateway, sessionKey);
}

/**
 * How far a chat's row has been read, beside the row itself (`useSessionIndexEntry`, which does the reading and answers
 * null both for no row and for one not read yet). A key that has no row to read counts as answered.
 */
export function useSessionIndexRead(sessionKey: string | null | undefined): {
  /** The number of the newest request that was answered; 0 before the first. */
  answered: number;
  failed: boolean;
  /** The number of the newest request that failed; 0 before the first. Unlike `failed`, a new try doesn't clear it. */
  failedRequest: number;
  /** Null for a chat that didn't start in this page. */
  start: ChatStart | null;
  readAgain: () => void;
} {
  const gateway = useGateway();
  const key = isIndexableSessionKey(sessionKey) ? sessionKey : null;
  const subscribeToRead = useCallback((listener: () => void) => subscribe(gateway, key, listener), [gateway, key]);
  const answered = useSyncExternalStore(subscribeToRead, () => (key ? recordFor(gateway, key).answered : 1));
  const failed = useSyncExternalStore(subscribeToRead, () => (key ? recordFor(gateway, key).failed : false));
  const failedRequest = useSyncExternalStore(subscribeToRead, () => (key ? recordFor(gateway, key).failedRequest : 0));
  const start = useSyncExternalStore(subscribeToRead, () => (key ? recordFor(gateway, key).start : null));
  const readAgain = useCallback(() => {
    if (key) readSessionIndexEntryAgain(gateway, key);
  }, [gateway, key]);
  return { answered, failed, failedRequest, start, readAgain };
}

export function useSessionIndexEntry(
  sessionKey: string | null | undefined,
): SessionIndexRow | null {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const previousStatusRef = useRef(status);
  const indexableKey = isIndexableSessionKey(sessionKey) ? sessionKey : null;

  const subscribeToEntry = useCallback(
    (listener: () => void) => subscribe(gateway, indexableKey, listener),
    [gateway, indexableKey],
  );
  const getSnapshot = useCallback(
    () => (indexableKey ? getCachedSessionIndexEntry(gateway, indexableKey) : null),
    [gateway, indexableKey],
  );
  const entry = useSyncExternalStore(subscribeToEntry, getSnapshot, getSnapshot);

  useEffect(() => {
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = status;
    if (!indexableKey || status !== "connected") return;
    void loadSessionIndexEntry(gateway, indexableKey, {
      force: previousStatus !== "connected",
    }).catch(() => {});
  }, [gateway, indexableKey, status]);

  useOrchestrationEvents(useCallback((event) => {
    if (!indexableKey || event.entityId !== indexableKey) return;
    if (
      event.type !== "session_index.updated"
      && event.type !== "session_index.read"
    ) {
      return;
    }
    void loadSessionIndexEntry(gateway, indexableKey, { force: true }).catch(() => {});
  }, [gateway, indexableKey]));

  return entry;
}
