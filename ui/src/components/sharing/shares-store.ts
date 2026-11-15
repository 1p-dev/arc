/**
 * The page's copy of each chat's shares and of the instance's join requests,
 * shared by every mount (the pill, the dialog, the faces row, the tab band,
 * the wake card, the bell).
 *
 * The runtime is the owner. A chat's entry is read with `shares.list
 * { sessionKey }` when it is first drawn; the requests entry with
 * `shares.requests.list {}`. `shares.changed { shareId?, sessionKey?, rev }`
 * (D30) re-reads the chat it names when that chat is drawn, every drawn chat
 * when it names none, and the requests entry whenever it is drawn. A reconnect
 * re-reads everything drawn, since events may have been missed. Event-driven
 * reads are throttled to one per entry per window with the trailing edge kept,
 * so a burst from a busy share costs two reads, not fifty.
 *
 * `rev` is per share (A16): an answer whose every share is older than the copy
 * already held is a late answer and is dropped. A failed or odd read keeps the
 * last copy. Shaped after `panels/panels-store.ts`.
 */

import { listShareRequests, listShares } from "@/gateway/sharesApi";
import { SHARES_CHANGED_EVENT } from "@/lib/sharing-vocabulary";
import { EMPTY_WAKE_STATE, type ShareChatWakeState } from "./share-sends-types";
import type { ShareRequestView, ShareView } from "./share-types";

export const SHARES_READ_WINDOW_MS = 1_500;

export type SharesStoreGateway = {
  request: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }>;
  on?: (event: string, handler: (payload: unknown) => void) => () => void;
  onStatus?: (handler: (status: string) => void) => () => void;
  status?: string;
};

export type ChatSharesSnapshot = {
  loaded: boolean;
  shares: ShareView[];
  wake: ShareChatWakeState;
  /** The chat's read-only copies, beside its shares and never among them. */
  readonlyCopies: ShareView[];
};
export type ShareRequestsSnapshot = { loaded: boolean; requests: ShareRequestView[] };

type Entry<S> = {
  snapshot: S;
  inflight: boolean;
  again: boolean;
  lastReadAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  listeners: Set<() => void>;
};

const EMPTY_CHAT: ChatSharesSnapshot = { loaded: false, shares: [], wake: EMPTY_WAKE_STATE, readonlyCopies: [] };
const EMPTY_REQUESTS: ShareRequestsSnapshot = { loaded: false, requests: [] };

const chats = new Map<string, Entry<ChatSharesSnapshot>>();
let requestsEntry: Entry<ShareRequestsSnapshot> | null = null;
/** The highest rev seen per share, across every entry. */
const heldRevs = new Map<string, number>();
const wiredGateways = new WeakSet<object>();

function newEntry<S>(snapshot: S): Entry<S> {
  return { snapshot, inflight: false, again: false, lastReadAt: -Infinity, timer: null, listeners: new Set() };
}

function chatEntry(sessionKey: string): Entry<ChatSharesSnapshot> {
  let entry = chats.get(sessionKey);
  if (!entry) {
    entry = newEntry(EMPTY_CHAT);
    chats.set(sessionKey, entry);
  }
  return entry;
}

function requests(): Entry<ShareRequestsSnapshot> {
  if (!requestsEntry) requestsEntry = newEntry(EMPTY_REQUESTS);
  return requestsEntry;
}

function publish<S>(entry: Entry<S>, snapshot: S): void {
  entry.snapshot = snapshot;
  for (const listener of entry.listeners) listener();
}

function connected(gateway: SharesStoreGateway): boolean {
  // A test double without a status is taken as connected; the real client says.
  return typeof gateway.status !== "string" || gateway.status === "connected";
}

/** Whether every share an answer names is older than the copy held: a late answer. */
function isStale(shares: readonly ShareView[]): boolean {
  if (shares.length === 0) return false;
  return shares.every((share) => {
    const held = heldRevs.get(share.shareId);
    return held !== undefined && share.rev < held;
  });
}

function holdRevs(shares: readonly ShareView[]): void {
  for (const share of shares) {
    const held = heldRevs.get(share.shareId);
    if (held === undefined || share.rev > held) heldRevs.set(share.shareId, share.rev);
  }
}

async function runRead<S>(entry: Entry<S>, read: () => Promise<void>, again: () => void): Promise<void> {
  if (entry.inflight) {
    entry.again = true;
    return;
  }
  entry.inflight = true;
  entry.lastReadAt = Date.now();
  try {
    await read();
  } finally {
    entry.inflight = false;
    if (entry.again) {
      entry.again = false;
      again();
    }
  }
}

/** Read one chat's shares now. */
export async function loadChatShares(gateway: SharesStoreGateway, sessionKey: string): Promise<void> {
  if (!sessionKey || !connected(gateway)) return;
  const entry = chatEntry(sessionKey);
  await runRead(
    entry,
    async () => {
      try {
        const answer = await listShares(gateway, { sessionKey });
        if (isStale([...answer.shares, ...answer.readonlyCopies])) return;
        holdRevs([...answer.shares, ...answer.readonlyCopies]);
        publish(entry, { loaded: true, shares: answer.shares, wake: answer.wake, readonlyCopies: answer.readonlyCopies });
      } catch {
        // A failed read keeps the copy; the next event or reconnect reads again.
        if (!entry.snapshot.loaded) publish(entry, { ...entry.snapshot, loaded: true });
      }
    },
    () => void loadChatShares(gateway, sessionKey),
  );
}

/** Read the instance's join requests now. */
export async function loadShareRequests(gateway: SharesStoreGateway): Promise<void> {
  if (!connected(gateway)) return;
  const entry = requests();
  await runRead(
    entry,
    async () => {
      try {
        publish(entry, { loaded: true, requests: await listShareRequests(gateway, {}) });
      } catch {
        if (!entry.snapshot.loaded) publish(entry, { ...entry.snapshot, loaded: true });
      }
    },
    () => void loadShareRequests(gateway),
  );
}

/** One read per window per entry, the trailing edge kept. */
function throttled<S>(entry: Entry<S>, read: () => void): void {
  if (entry.timer) return;
  const wait = entry.lastReadAt + SHARES_READ_WINDOW_MS - Date.now();
  if (wait <= 0) {
    read();
    return;
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    read();
  }, wait);
}

function drawn<S>(entry: Entry<S> | null | undefined): entry is Entry<S> {
  return !!entry && entry.listeners.size > 0;
}

/** Listen for `shares.changed` and reconnects on this gateway, once per gateway. */
export function watchShares(gateway: SharesStoreGateway): void {
  if (wiredGateways.has(gateway)) return;
  wiredGateways.add(gateway);
  if (typeof gateway.on === "function") {
    gateway.on(SHARES_CHANGED_EVENT, (payload) => {
      const change = payload && typeof payload === "object" ? (payload as { sessionKey?: unknown }) : {};
      const named = change.sessionKey;
      if (named !== undefined && named !== null && typeof named !== "string") return;
      for (const [sessionKey, entry] of chats) {
        if (!drawn(entry) || (typeof named === "string" && named !== sessionKey)) continue;
        throttled(entry, () => void loadChatShares(gateway, sessionKey));
      }
      if (drawn(requestsEntry)) throttled(requestsEntry, () => void loadShareRequests(gateway));
    });
  }
  gateway.onStatus?.((status) => {
    if (status !== "connected") return;
    for (const [sessionKey, entry] of chats) if (drawn(entry)) void loadChatShares(gateway, sessionKey);
    if (drawn(requestsEntry)) void loadShareRequests(gateway);
  });
}

export function readChatShares(sessionKey: string): ChatSharesSnapshot {
  return chats.get(sessionKey)?.snapshot ?? EMPTY_CHAT;
}

export function subscribeChatShares(sessionKey: string, listener: () => void): () => void {
  const entry = chatEntry(sessionKey);
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

export function readShareRequests(): ShareRequestsSnapshot {
  return requestsEntry?.snapshot ?? EMPTY_REQUESTS;
}

export function subscribeShareRequests(listener: () => void): () => void {
  const entry = requests();
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

export function resetSharesStoreForTest(): void {
  for (const entry of chats.values()) if (entry.timer) clearTimeout(entry.timer);
  if (requestsEntry?.timer) clearTimeout(requestsEntry.timer);
  chats.clear();
  requestsEntry = null;
  heldRevs.clear();
}
