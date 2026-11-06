import { EMPTY_PANELS, PANELS_CHANGED_EVENT, readPanelsState, type PanelsState } from "./types";

/**
 * The page's copy of each chat's tabs, one entry per session key, shared by
 * every mount (the chat, the band, the phone's Preview tab).
 *
 * The runtime is the owner (private-repo/1p/plans/panels/ B1): the page reads `panels.get`
 * when a chat is first drawn, and again whenever `panels.changed { sessionKey,
 * rev }` says the tabs moved past the copy it holds. That event reaches every
 * connection with the chat open, so a tab the agent opens, or one the person
 * closes on another device, shows here without a reload. After a reconnect
 * each watched chat is read once more, since events may have been missed.
 *
 * The person's own changes are applied to the copy at once (a switch or a
 * close should not wait for a round trip) and confirmed by the read the event
 * triggers.
 */

type Gateway = {
  request: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }>;
  on: (event: string, handler: (payload: unknown) => void) => () => void;
  onStatus?: (handler: (status: string) => void) => () => void;
};

type Entry = {
  state: PanelsState;
  loaded: boolean;
  inflight: boolean;
  again: boolean;
  listeners: Set<() => void>;
};

const entries = new Map<string, Entry>();
const wiredGateways = new WeakSet<object>();

function entryFor(sessionKey: string): Entry {
  let entry = entries.get(sessionKey);
  if (!entry) {
    entry = { state: EMPTY_PANELS, loaded: false, inflight: false, again: false, listeners: new Set() };
    entries.set(sessionKey, entry);
  }
  return entry;
}

function publish(entry: Entry, state: PanelsState): void {
  entry.state = state;
  for (const listener of entry.listeners) listener();
}

export function resetPanelsStoreForTest(): void {
  entries.clear();
}

export function readPanels(sessionKey: string): PanelsState {
  return entries.get(sessionKey)?.state ?? EMPTY_PANELS;
}

export function panelsLoaded(sessionKey: string): boolean {
  return entries.get(sessionKey)?.loaded ?? false;
}

export function subscribePanels(sessionKey: string, listener: () => void): () => void {
  const entry = entryFor(sessionKey);
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

export async function loadPanels(gateway: Gateway, sessionKey: string): Promise<void> {
  const entry = entryFor(sessionKey);
  if (entry.inflight) {
    entry.again = true;
    return;
  }
  entry.inflight = true;
  try {
    const res = await gateway.request("panels.get", { sessionKey });
    const state = res.ok ? readPanelsState(res.payload) : null;
    const firstRead = !entry.loaded;
    entry.loaded = true;
    if (state && (state.rev !== entry.state.rev || !sameTabs(state, entry.state))) publish(entry, state);
    // The first answer always reaches the page, tabs or none: the chat waits for it to paint at its final width.
    else if (firstRead) publish(entry, { ...entry.state });
  } catch {
    // A read that fails keeps the copy; the next event or reconnect reads
    // again. The chat stops waiting for it all the same.
    if (!entry.loaded) {
      entry.loaded = true;
      publish(entry, { ...entry.state });
    }
  } finally {
    entry.inflight = false;
    if (entry.again) {
      entry.again = false;
      void loadPanels(gateway, sessionKey);
    }
  }
}

function sameTabs(a: PanelsState, b: PanelsState): boolean {
  return a.activeTabId === b.activeTabId && JSON.stringify(a.tabs) === JSON.stringify(b.tabs);
}

/** Listen for `panels.changed` and reconnects on this gateway, once per gateway. */
export function watchPanels(gateway: Gateway): void {
  if (wiredGateways.has(gateway)) return;
  wiredGateways.add(gateway);
  gateway.on(PANELS_CHANGED_EVENT, (payload) => {
    const change = payload as { sessionKey?: unknown; rev?: unknown } | null;
    if (!change || typeof change.sessionKey !== "string") return;
    const entry = entries.get(change.sessionKey);
    // Only chats this page has drawn; a chat drawn later reads its own state then.
    if (!entry || entry.listeners.size === 0) return;
    if (typeof change.rev === "number" && change.rev === entry.state.rev && entry.loaded) return;
    void loadPanels(gateway, change.sessionKey);
  });
  gateway.onStatus?.((status) => {
    if (status !== "connected") return;
    for (const [sessionKey, entry] of entries) {
      if (entry.listeners.size > 0) void loadPanels(gateway, sessionKey);
    }
  });
}

/** Apply the person's change to the copy now; the event that follows confirms it. */
export function applyLocally(sessionKey: string, change: (state: PanelsState) => PanelsState): void {
  const entry = entryFor(sessionKey);
  publish(entry, change(entry.state));
}
