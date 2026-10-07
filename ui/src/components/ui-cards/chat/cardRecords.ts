/**
 * The cards this page has read, one entry per `uiId`, shared by every mount of
 * the same card (DECISIONS 41: `ui.cards.get` is fetched once per card per
 * page load and read again only when the card moves). A mount subscribes to
 * its entry; a transition it can see (a transcript row about the card, the
 * outcome of its own press) asks for one more read, and reads never overlap:
 * a request that arrives while one is in flight is run once it settles.
 *
 * The RPC (seam S6, runtime/src/ui-cards/rpc.ts) answers `{ card }`, with
 * `card: null` for a card the runtime no longer knows: the mount then draws
 * nothing where the card would be.
 */
import type { CardRecord } from "../host/cardRecord";

export type CardLoad =
  | { status: "loading" }
  | { status: "ready"; record: CardRecord }
  | { status: "missing" }
  | { status: "error"; message: string };

type Requester = { request: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }> };

type Entry = {
  load: CardLoad;
  /** The count of transcript rows about the card the last read was asked for; -1 before any read. */
  rows: number;
  inflight: boolean;
  /** A read asked for while one was in flight. */
  again: boolean;
  listeners: Set<() => void>;
};

const LOADING: CardLoad = { status: "loading" };
const entries = new Map<string, Entry>();

function entryFor(uiId: string): Entry {
  let entry = entries.get(uiId);
  if (!entry) {
    entry = { load: LOADING, rows: -1, inflight: false, again: false, listeners: new Set() };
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

function publish(entry: Entry, load: CardLoad): void {
  entry.load = load;
  for (const listener of entry.listeners) listener();
}

async function read(gateway: Requester, uiId: string, sessionKey: string): Promise<void> {
  const entry = entryFor(uiId);
  entry.inflight = true;
  try {
    const res = await gateway.request("ui.cards.get", { uiId, sessionKey });
    if (!res.ok) {
      publish(entry, { status: "error", message: "This card could not be loaded." });
    } else if (res.payload && typeof res.payload === "object" && "card" in res.payload && (res.payload as { card: unknown }).card === null) {
      publish(entry, { status: "missing" });
    } else {
      const record = readCardRecord(res.payload);
      publish(entry, record ? { status: "ready", record } : { status: "error", message: "This card's record could not be read." });
    }
  } catch {
    publish(entry, { status: "error", message: "This card could not be loaded." });
  } finally {
    entry.inflight = false;
    if (entry.again) {
      entry.again = false;
      void read(gateway, uiId, sessionKey);
    }
  }
}

/** Reads the card once, and again whenever `rows` (the transcript rows about it) has grown since the last read. */
export function ensureCardRecord(gateway: Requester, uiId: string, sessionKey: string, rows: number): void {
  const entry = entryFor(uiId);
  if (rows <= entry.rows) return;
  entry.rows = rows;
  if (entry.inflight) {
    entry.again = true;
    return;
  }
  void read(gateway, uiId, sessionKey);
}

/** Reads the card again now: the mount saw a transition of its own (a press accepted or refused). */
export function refreshCardRecord(gateway: Requester, uiId: string, sessionKey: string): void {
  const entry = entryFor(uiId);
  if (entry.inflight) {
    entry.again = true;
    return;
  }
  void read(gateway, uiId, sessionKey);
}
