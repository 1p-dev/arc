import type { GatewayClient } from "./client";
import type { ConnectionStatus, ResponseFrame } from "./types";

export const CHAT_OPEN_HISTORY_LIMIT = 175;
export const EARLY_CHAT_OPEN_TTL_MS = 5_000;
export const EARLY_CHAT_OPEN_MAX_BUFFERED_EVENTS = 32;
export const EARLY_CHAT_OPEN_MAX_BUFFERED_BYTES = 256 * 1024;

type ChatOpenGateway = Pick<
  GatewayClient,
  "features" | "on" | "onStatus" | "request" | "status"
>;

interface CoordinatorState {
  pending: EarlyChatOpenEntry | null;
  owners: Map<string, Set<symbol>>;
}

interface EarlyChatOpenEntry {
  gateway: ChatOpenGateway;
  sessionKey: string;
  startedAtMs: number;
  response: Promise<ResponseFrame>;
  bufferedEvents: unknown[];
  bufferedBytes: number;
  bufferGap: boolean;
  claimed: boolean;
  connectionAlive: boolean;
  releaseCleanup: (() => void) | null;
  settledAtMs: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  stopMessageListener: (() => void) | null;
  stopStatusListener: (() => void) | null;
}

export interface EarlyChatOpenClaim {
  sessionKey: string;
  startedAtMs: number;
  response: Promise<ResponseFrame>;
  bufferGap: boolean;
  requestRoundTripMs(): number | null;
  takeBufferedEvents(): unknown[];
  release(): void;
}

const coordinatorStates = new WeakMap<object, CoordinatorState>();

function stateFor(gateway: ChatOpenGateway): CoordinatorState {
  const key = gateway as object;
  const existing = coordinatorStates.get(key);
  if (existing) return existing;
  const created: CoordinatorState = {
    pending: null,
    owners: new Map(),
  };
  coordinatorStates.set(key, created);
  return created;
}

function estimateEventBytes(event: unknown): number {
  try {
    return JSON.stringify(event).length;
  } catch {
    return EARLY_CHAT_OPEN_MAX_BUFFERED_BYTES + 1;
  }
}

function clearEntryTimer(entry: EarlyChatOpenEntry): void {
  if (entry.timer === null) return;
  clearTimeout(entry.timer);
  entry.timer = null;
}

function stopEntryMessageListener(entry: EarlyChatOpenEntry): void {
  entry.stopMessageListener?.();
  entry.stopMessageListener = null;
}

function stopEntryStatusListener(entry: EarlyChatOpenEntry): void {
  entry.stopStatusListener?.();
  entry.stopStatusListener = null;
}

function addOwner(state: CoordinatorState, sessionKey: string): symbol {
  const owner = Symbol(sessionKey);
  const owners = state.owners.get(sessionKey) ?? new Set<symbol>();
  owners.add(owner);
  state.owners.set(sessionKey, owners);
  return owner;
}

function removeOwner(
  state: CoordinatorState,
  sessionKey: string,
  owner: symbol,
): void {
  const owners = state.owners.get(sessionKey);
  if (!owners) return;
  owners.delete(owner);
  if (owners.size === 0) state.owners.delete(sessionKey);
}

function hasOwner(state: CoordinatorState, sessionKey: string): boolean {
  return (state.owners.get(sessionKey)?.size ?? 0) > 0;
}

function hasNewerOwner(
  state: CoordinatorState,
  entry: EarlyChatOpenEntry,
): boolean {
  return (
    state.pending?.sessionKey === entry.sessionKey ||
    hasOwner(state, entry.sessionKey)
  );
}

function unsubscribeIfUnowned(
  state: CoordinatorState,
  entry: EarlyChatOpenEntry,
): void {
  if (
    !entry.connectionAlive ||
    entry.gateway.status !== "connected" ||
    hasNewerOwner(state, entry)
  ) {
    return;
  }
  void entry.gateway
    .request("sessions.messages.unsubscribe", { key: entry.sessionKey })
    .catch(() => {});
}

function abandonEntry(
  state: CoordinatorState,
  entry: EarlyChatOpenEntry,
  unsubscribe: boolean,
): void {
  if (state.pending !== entry || entry.claimed) return;
  state.pending = null;
  clearEntryTimer(entry);
  stopEntryMessageListener(entry);

  if (!unsubscribe || !entry.connectionAlive) {
    stopEntryStatusListener(entry);
    return;
  }

  const finish = () => {
    unsubscribeIfUnowned(state, entry);
    stopEntryStatusListener(entry);
  };
  void entry.response.then(finish, finish);
}

/**
 * Starts the destination chat's atomic open during the sidebar's feedback
 * frame. Only one unclaimed destination is retained per gateway.
 */
export function beginEarlyChatOpen(
  gateway: ChatOpenGateway,
  sessionKey: string,
): (() => void) | null {
  if (
    gateway.status !== "connected" ||
    gateway.features?.methods.includes("sessions.messages.open") !== true
  ) {
    return null;
  }

  const state = stateFor(gateway);
  if (hasOwner(state, sessionKey)) return null;
  if (state.pending?.sessionKey === sessionKey) {
    const existing = state.pending;
    return () => abandonEntry(state, existing, true);
  }
  if (state.pending) abandonEntry(state, state.pending, true);

  const entry: EarlyChatOpenEntry = {
    gateway,
    sessionKey,
    startedAtMs: Date.now(),
    response: Promise.resolve(null as never),
    bufferedEvents: [],
    bufferedBytes: 0,
    bufferGap: false,
    claimed: false,
    connectionAlive: true,
    releaseCleanup: null,
    settledAtMs: null,
    timer: null,
    stopMessageListener: null,
    stopStatusListener: null,
  };
  state.pending = entry;

  entry.stopMessageListener = gateway.on("session.message", (raw: unknown) => {
    const event = raw as { sessionKey?: unknown };
    if (event.sessionKey !== sessionKey) return;
    const eventBytes = estimateEventBytes(raw);
    if (
      entry.bufferedEvents.length >= EARLY_CHAT_OPEN_MAX_BUFFERED_EVENTS ||
      entry.bufferedBytes + eventBytes > EARLY_CHAT_OPEN_MAX_BUFFERED_BYTES
    ) {
      entry.bufferGap = true;
      return;
    }
    entry.bufferedEvents.push(raw);
    entry.bufferedBytes += eventBytes;
  });
  entry.stopStatusListener = gateway.onStatus((status: ConnectionStatus) => {
    if (status === "connected") return;
    entry.connectionAlive = false;
    if (entry.claimed) {
      stopEntryStatusListener(entry);
      entry.releaseCleanup?.();
    } else if (state.pending === entry) {
      abandonEntry(state, entry, false);
    } else {
      stopEntryStatusListener(entry);
    }
  });

  let response: Promise<ResponseFrame>;
  try {
    response = gateway.request("sessions.messages.open", {
      key: sessionKey,
      limit: CHAT_OPEN_HISTORY_LIMIT,
    });
  } catch (error) {
    response = Promise.reject(error);
  }
  entry.response = response.then(
    (value) => {
      entry.settledAtMs = Date.now();
      return value;
    },
    (error: unknown) => {
      entry.settledAtMs = Date.now();
      throw error;
    },
  );
  // A failed request may settle before React mounts the destination hook. Keep
  // the original promise claimable without producing an unhandled rejection.
  void entry.response.catch(() => {});
  entry.timer = setTimeout(() => {
    abandonEntry(state, entry, true);
  }, EARLY_CHAT_OPEN_TTL_MS);

  return () => abandonEntry(state, entry, true);
}

/**
 * Transfers an early open to the mounted chat. The caller must install its
 * permanent session.message listener before claiming, then drain the buffer.
 */
export function claimEarlyChatOpen(
  gateway: ChatOpenGateway,
  sessionKey: string,
): EarlyChatOpenClaim | null {
  const state = stateFor(gateway);
  const entry = state.pending;
  if (
    !entry ||
    entry.sessionKey !== sessionKey ||
    gateway.status !== "connected"
  ) {
    return null;
  }

  state.pending = null;
  entry.claimed = true;
  clearEntryTimer(entry);
  stopEntryMessageListener(entry);

  const owner = addOwner(state, sessionKey);
  let bufferedEvents = entry.bufferedEvents;
  entry.bufferedEvents = [];
  entry.bufferedBytes = 0;
  let released = false;

  return {
    sessionKey,
    startedAtMs: entry.startedAtMs,
    response: entry.response,
    bufferGap: entry.bufferGap,
    requestRoundTripMs: () => (
      entry.settledAtMs === null
        ? null
        : Math.max(0, entry.settledAtMs - entry.startedAtMs)
    ),
    takeBufferedEvents: () => {
      const events = bufferedEvents;
      bufferedEvents = [];
      return events;
    },
    release: () => {
      if (released) return;
      released = true;
      let cleaned = false;
      const finish = () => {
        if (cleaned) return;
        cleaned = true;
        entry.releaseCleanup = null;
        removeOwner(state, sessionKey, owner);
        unsubscribeIfUnowned(state, entry);
        stopEntryStatusListener(entry);
      };
      entry.releaseCleanup = finish;
      if (!entry.connectionAlive) {
        finish();
        return;
      }
      void entry.response.then(finish, finish);
    },
  };
}

/**
 * Marks a mounted chat listener as an owner of its server subscription. Every
 * mount takes a token so stale open cleanup cannot unsubscribe a newer mount.
 */
export function acquireSessionMessageSubscriptionLease(
  gateway: ChatOpenGateway,
  sessionKey: string,
): () => void {
  const state = stateFor(gateway);
  const owner = addOwner(state, sessionKey);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    removeOwner(state, sessionKey, owner);
  };
}

/**
 * Releases the mounted chat's ordinary targeted subscription when no early
 * claim exists. A newer same-key pre-open remains the owner of the server set.
 */
export function releaseSessionMessageSubscription(
  gateway: ChatOpenGateway,
  sessionKey: string,
): void {
  const state = stateFor(gateway);
  if (
    state.pending?.sessionKey === sessionKey ||
    hasOwner(state, sessionKey) ||
    gateway.status !== "connected"
  ) {
    return;
  }
  void gateway
    .request("sessions.messages.unsubscribe", { key: sessionKey })
    .catch(() => {});
}
