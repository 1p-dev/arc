/**
 * The cards this page has read, one entry per `uiId`, shared by every mount of
 * the same card (DECISIONS 41: `ui.cards.get` is fetched once per card per
 * page load and read again only when the card moves). A mount subscribes to
 * its entry; reads never overlap: a read asked for while one is in flight runs
 * once it settles, and only if the settled record still needs it.
 *
 * What moves a card is the runtime's own word: `ui.cards.changed { uiId,
 * sessionKey, state, round, revision }` (runtime/src/gateway/server/ui-cards-events.ts),
 * sent to the connections that have the card's chat open. A card on this page
 * is read again when the event's numbers differ from the record drawn, once
 * per change, with no polling and no remount: an agent's `ui_update`, an
 * answer from another tab, a reopen and a dropped press all reach an open page
 * this way. A connection that dropped may have missed events, so after a
 * reconnect each card on the page is read once more; and when no card was on
 * the page to listen (the person was in another chat), each card is read once
 * when it is drawn again. A refused press asks for a read of its own (the
 * card was found to have moved).
 *
 * The RPC (seam S6, runtime/src/ui-cards/rpc.ts) answers `{ card }`, with
 * `card: null` for a card the runtime no longer knows: the mount then draws
 * nothing where the card would be.
 */
import type { CardRecord, CardState } from "../host/cardRecord";

export type CardLoad =
  | { status: "loading" }
  | { status: "ready"; record: CardRecord }
  | { status: "missing" }
  | { status: "error"; message: string };

type Requester = { request: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }> };

/** What the watcher needs of the gateway client: its events and its connection status. */
export type CardWatchGateway = Requester & {
  on: (event: string, handler: (payload: unknown) => void) => () => void;
  onStatus?: (handler: (status: string) => void) => () => void;
};

/** The event the runtime sends when a card moves (runtime/src/gateway/server/ui-cards-events.ts). */
export const UI_CARDS_CHANGED_EVENT = "ui.cards.changed";

/** The numbers that say whether a drawn card is current: the event carries them, and so does the record. */
export type CardNumbers = { state: CardState; round: number; revision: number };

type Entry = {
  load: CardLoad;
  /** The chat's session key the card was first read with; `ui.cards.get` rebuilds a lost row from it. */
  sessionKey: string | null;
  inflight: boolean;
  /** A read asked for outright while one was in flight (a refused press, a reconnect). */
  again: boolean;
  /** The latest move announced while a read was in flight: read once more if the settled record is not it. */
  announced: CardNumbers | null;
  /** Nobody listened for this card's moves for a while: the next mount reads it again. */
  stale: boolean;
  listeners: Set<() => void>;
};

const LOADING: CardLoad = { status: "loading" };
const entries = new Map<string, Entry>();

function entryFor(uiId: string): Entry {
  let entry = entries.get(uiId);
  if (!entry) {
    entry = { load: LOADING, sessionKey: null, inflight: false, again: false, announced: null, stale: false, listeners: new Set() };
    entries.set(uiId, entry);
  }
  return entry;
}

export function resetCardRecordsForTest(): void {
  entries.clear();
}

export function subscribeCardRecord(uiId: string, listener: () => void): () => void {
  const entry = entryFor(uiId);
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

export function readCardLoad(uiId: string): CardLoad {
  return entries.get(uiId)?.load ?? LOADING;
}

/** The record out of a `ui.cards.get` payload: `{ card }`, or the record bare. */
export function readCardRecord(payload: unknown): CardRecord | null {
  const wrapped = payload as { card?: unknown } | null;
  const candidate = wrapped && typeof wrapped === "object" && "card" in wrapped ? wrapped.card : payload;
  const record = candidate as Partial<CardRecord> | null;
  if (!record || typeof record !== "object") return null;
  if (typeof record.uiId !== "string" || typeof record.sessionKey !== "string") return null;
  if (!record.spec || !Array.isArray(record.spec.components)) return null;
  return record as CardRecord;
}

/** Whether the drawn record differs from the move the runtime announced. */
export function differsFrom(record: CardNumbers, numbers: CardNumbers): boolean {
  return record.state !== numbers.state || record.round !== numbers.round || record.revision !== numbers.revision;
}

const STATES: ReadonlySet<string> = new Set<CardState>(["open", "pending", "answered", "closed"]);

/** The event's payload, or null for anything that is not one. */
export function readCardChange(payload: unknown): (CardNumbers & { uiId: string; sessionKey: string }) | null {
  const change = payload as Partial<CardNumbers & { uiId: unknown; sessionKey: unknown }> | null;
  if (!change || typeof change !== "object") return null;
  if (typeof change.uiId !== "string" || typeof change.sessionKey !== "string") return null;
  if (typeof change.state !== "string" || !STATES.has(change.state)) return null;
  if (!Number.isInteger(change.round) || !Number.isInteger(change.revision)) return null;
  return { uiId: change.uiId, sessionKey: change.sessionKey, state: change.state, round: change.round as number, revision: change.revision as number };
}

function publish(entry: Entry, load: CardLoad): void {
  entry.load = load;
  for (const listener of entry.listeners) listener();
}

async function read(gateway: Requester, uiId: string, sessionKey: string): Promise<void> {
  const entry = entryFor(uiId);
  entry.inflight = true;
  entry.sessionKey ??= sessionKey;
  // A card on the page stays as it was last read, with what is being typed into it, and is read again when next drawn
  // or once the connection is back.
  const fail = (message: string) => {
    if (entry.load.status === "ready") entry.stale = true;
    else publish(entry, { status: "error", message });
  };
  try {
    const res = await gateway.request("ui.cards.get", { uiId, sessionKey });
    if (!res.ok) {
      fail("This card could not be loaded.");
    } else if (res.payload && typeof res.payload === "object" && "card" in res.payload && (res.payload as { card: unknown }).card === null) {
      publish(entry, { status: "missing" });
    } else {
      const record = readCardRecord(res.payload);
      if (record) publish(entry, { status: "ready", record });
      else fail("This card's record could not be read.");
    }
  } catch {
    fail("This card could not be loaded.");
  } finally {
    entry.inflight = false;
    // One more read when one was asked for outright, or when a move announced during this read is not what it found.
    const announced = entry.announced;
    const behind = announced !== null && (entry.load.status !== "ready" || differsFrom(entry.load.record, announced));
    const again = entry.again || behind;
    entry.again = false;
    entry.announced = null;
    if (again) void read(gateway, uiId, sessionKey);
  }
}

/** Reads the card the first time a mount on this page asks for it, and once more after nobody listened; later mounts share that read. */
export function ensureCardRecord(gateway: Requester, uiId: string, sessionKey: string): void {
  const entry = entryFor(uiId);
  if (entry.inflight || (entry.load !== LOADING && !entry.stale)) return;
  entry.stale = false;
  void read(gateway, uiId, sessionKey);
}

/** Reads the card again now: the mount saw a transition of its own (a press refused because the card had moved). */
export function refreshCardRecord(gateway: Requester, uiId: string, sessionKey: string): void {
  const entry = entryFor(uiId);
  if (entry.inflight) {
    entry.again = true;
    return;
  }
  void read(gateway, uiId, sessionKey);
}

/**
 * A move the runtime announced. A card this page has never read is not its
 * business (its mount reads it on arrival); a card drawn at the announced
 * numbers is current; anything else is read once.
 */
export function noteCardChange(gateway: Requester, payload: unknown): void {
  const change = readCardChange(payload);
  if (!change) return;
  const entry = entries.get(change.uiId);
  if (!entry || (entry.load === LOADING && !entry.inflight)) return;
  const numbers: CardNumbers = { state: change.state, round: change.round, revision: change.revision };
  if (entry.inflight) {
    entry.announced = numbers;
    return;
  }
  if (entry.load.status === "ready" && !differsFrom(entry.load.record, numbers)) return;
  void read(gateway, change.uiId, entry.sessionKey ?? change.sessionKey);
}

/** After a reconnect: every card a mount on this page shows is read once, since the moves made meanwhile were not heard. */
function rereadShownCards(gateway: Requester): void {
  for (const [uiId, entry] of entries) {
    if (entry.listeners.size === 0 || entry.sessionKey === null) continue;
    refreshCardRecord(gateway, uiId, entry.sessionKey);
  }
}

/** The cards this page holds and shows nowhere were out of earshot: each is read again when next drawn. */
function markUnshownStale(): void {
  for (const entry of entries.values()) if (entry.load !== LOADING && entry.listeners.size === 0) entry.stale = true;
}

const watchers = new WeakMap<object, { mounts: number; stop: () => void }>();

/**
 * Listens for card moves on this gateway for as long as a mount needs it: one
 * listener per gateway however many cards the page shows, removed with the
 * last mount. A remount (a later turn redraws the thread) takes the listener
 * over in the same tick, so only a real absence stops it, and then the cards
 * held are marked to be read again.
 */
export function watchCardChanges(gateway: CardWatchGateway): () => void {
  let watcher = watchers.get(gateway);
  if (!watcher) {
    let lost = false;
    const offChange = gateway.on(UI_CARDS_CHANGED_EVENT, (payload) => noteCardChange(gateway, payload));
    const offStatus =
      gateway.onStatus?.((status) => {
        if (status !== "connected") {
          lost = true;
          return;
        }
        if (!lost) return;
        lost = false;
        rereadShownCards(gateway);
      }) ?? (() => {});
    watcher = {
      mounts: 0,
      stop: () => {
        offChange();
        offStatus();
      },
    };
    watchers.set(gateway, watcher);
  }
  const current = watcher;
  current.mounts += 1;
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    current.mounts -= 1;
    if (current.mounts > 0) return;
    setTimeout(() => {
      if (current.mounts > 0 || watchers.get(gateway) !== current) return;
      current.stop();
      watchers.delete(gateway);
      markUnshownStale();
    }, 0);
  };
}
