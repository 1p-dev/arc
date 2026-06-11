/**
 * In-memory, per-client usage counters for the OpenAI-compatible HTTP endpoint.
 *
 * External LLM clients (Fold's memory indexer, the claw CLI, the voice bot)
 * call `POST /v1/chat/completions`. We tag each call by client (see
 * `resolveClientUsageTag` in openai-http.ts -- from `X-Fold-Client` or the
 * `User-Agent`) and keep a rolling 24h count of calls + token usage per tag so
 * the UI can show, e.g., how much Fold's memory work is costing.
 *
 * Deliberately RAM-only and allocation-free on the hot path: recording a call
 * just bumps a few integers in a fixed ring of minute buckets. No disk, no
 * per-call I/O, no growth over time. The 24h window therefore only reaches back
 * as far as the gateway's uptime -- an acceptable trade for a glanceable
 * indicator, and exactly the persistence overhead we want to avoid.
 */
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const BUCKET_MS = 60_000;
/** 24h of one-minute buckets. */
const RING_SIZE = 24 * 60;
/** A client counts as "active now" if it called within this window. Sized a bit
 *  above the UI's fast poll cadence so the pulse doesn't flicker between the
 *  bursts of a single indexing run. */
const ACTIVE_WINDOW_MS = 15_000;
/** Cap on distinct clients tracked. Non-Fold callers are keyed by raw
 *  User-Agent, so this bounds memory if many distinct agents appear; the
 *  least-recently-active client is evicted when the cap is exceeded. */
const MAX_CLIENTS = 64;

type Bucket = { minute: number; calls: number; input: number; output: number };

type ClientState = {
  ring: Bucket[];
  lastActivityTs: number;
};

type StoreState = {
  byClient: Map<string, ClientState>;
};

const STATE_KEY = Symbol.for("easy.clientUsage.state");

function store(): StoreState {
  return resolveGlobalSingleton<StoreState>(STATE_KEY, () => ({ byClient: new Map() }));
}

function emptyRing(): Bucket[] {
  return Array.from({ length: RING_SIZE }, () => ({ minute: -1, calls: 0, input: 0, output: 0 }));
}

function evictLeastRecentlyActive(s: StoreState): void {
  let oldestTag: string | undefined;
  let oldestTs = Number.POSITIVE_INFINITY;
  for (const [tag, cs] of s.byClient) {
    if (cs.lastActivityTs < oldestTs) {
      oldestTs = cs.lastActivityTs;
      oldestTag = tag;
    }
  }
  if (oldestTag !== undefined) {
    s.byClient.delete(oldestTag);
  }
}

export function recordClientUsage(params: {
  clientTag: string;
  input: number;
  output: number;
  now?: number;
}): void {
  const tag = params.clientTag.trim();
  if (!tag) {
    return;
  }
  const now = params.now ?? Date.now();
  const s = store();
  let cs = s.byClient.get(tag);
  if (!cs) {
    if (s.byClient.size >= MAX_CLIENTS) {
      evictLeastRecentlyActive(s);
    }
    cs = { ring: emptyRing(), lastActivityTs: 0 };
    s.byClient.set(tag, cs);
  }
  const minute = Math.floor(now / BUCKET_MS);
  const bucket = cs.ring[minute % RING_SIZE];
  // The slot this minute maps to may still hold data from ~24h ago; reset it
  // the first time we touch it in a new minute.
  if (bucket.minute !== minute) {
    bucket.minute = minute;
    bucket.calls = 0;
    bucket.input = 0;
    bucket.output = 0;
  }
  bucket.calls += 1;
  bucket.input += Math.max(0, params.input || 0);
  bucket.output += Math.max(0, params.output || 0);
  cs.lastActivityTs = now;
}

export type ClientUsageWindow = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type ClientUsageStat = {
  tag: string;
  activeNow: boolean;
  lastActivityTs: number;
  /** Calls recorded in the current minute bucket -- a live "calls/min" gauge. */
  callsPerMin: number;
  hour: ClientUsageWindow;
  day: ClientUsageWindow;
};

function sumSince(cs: ClientState, sinceMinute: number): ClientUsageWindow {
  let calls = 0;
  let input = 0;
  let output = 0;
  for (const b of cs.ring) {
    if (b.minute >= sinceMinute) {
      calls += b.calls;
      input += b.input;
      output += b.output;
    }
  }
  return { calls, inputTokens: input, outputTokens: output, totalTokens: input + output };
}

export function getClientUsageStats(now: number = Date.now()): {
  updatedAt: number;
  clients: ClientUsageStat[];
} {
  const s = store();
  const minute = Math.floor(now / BUCKET_MS);
  const clients: ClientUsageStat[] = [];
  for (const [tag, cs] of s.byClient) {
    const current = cs.ring[minute % RING_SIZE];
    clients.push({
      tag,
      activeNow: now - cs.lastActivityTs <= ACTIVE_WINDOW_MS,
      lastActivityTs: cs.lastActivityTs,
      callsPerMin: current.minute === minute ? current.calls : 0,
      hour: sumSince(cs, minute - 59),
      day: sumSince(cs, minute - (RING_SIZE - 1)),
    });
  }
  return { updatedAt: now, clients };
}

/** Test-only reset. */
export function resetClientUsageForTest(): void {
  store().byClient.clear();
}
