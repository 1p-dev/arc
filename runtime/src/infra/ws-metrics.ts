/**
 * What the gateway's websocket spends, per method, per broadcast event and per
 * connection, always on.
 *
 * `[ws] ⇄ res ✓ <method> <n>ms` gave one wall time per response and nothing to
 * add up, so "the UI is slow" could not be split into a slow handler, a slow
 * socket, a client that cannot keep up, or an event fanned out to everyone.
 * These are the four numbers that split it:
 *
 * - **handler**: request received to `respond` called, every request. Wall time,
 *   so it includes the handler's awaits (a store read, a lane wait).
 * - **send**: serializing the response and handing it to `ws`, every request.
 *   This is loop time and nothing else.
 * - **flush**: handing it to `ws` to its write callback, sampled one send in
 *   `FLUSH_SAMPLE_EVERY` per connection, because the callback is a closure per
 *   send and the hottest path takes none unsampled. A slow socket or a backed-up
 *   client shows here, and in `bufferedHigh`.
 * - **fan-out**: for each broadcast event type, the recipients per event and the
 *   cost per event (one serialization plus every recipient's send), with the
 *   sends dropped or closed for a slow consumer.
 *
 * Fixed memory: every map is capped, a name past its cap is charged to `other`,
 * and each sampler is a fixed ring (`infra/window-sampler.ts`).
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { OVERFLOW_SERIES_NAME } from "./queue-metrics.js";
import { WindowSampler, type WindowSummary } from "./window-sampler.js";

export const MAX_WS_METHOD_SERIES = 96;
export const MAX_WS_EVENT_SERIES = 64;
export const MAX_WS_TRACKED_CONNECTIONS = 512;
/** A request whose handler took this long gets a line of its own (`evt=ws-slow-call`). */
export const SLOW_WS_CALL_MS = 1_000;
/** At most this many slow-call lines per window; the rest are counted. */
export const MAX_SLOW_CALL_LINES_PER_WINDOW = 120;
/** One send in this many, per connection, carries a write callback. A power of two. */
export const FLUSH_SAMPLE_EVERY = 32;

type MethodSeries = {
  errors: number;
  handler: WindowSampler;
  send: WindowSampler;
  flush: WindowSampler;
};

type EventSeries = {
  dropped: number;
  slowClosed: number;
  recipients: WindowSampler;
  cost: WindowSampler;
};

/** One per connection, allocated once when it opens. */
export type WsConnectionStats = {
  connId: string;
  client: string;
  msgsOut: number;
  bytesOut: number;
  bufferedHigh: number;
  /** Sends since open, for the flush sample. */
  sends: number;
};

export type WsMethodWindow = {
  method: string;
  errors: number;
  handlerMs: WindowSummary;
  sendMs: WindowSummary;
  flushMs: WindowSummary;
};

export type WsEventWindow = {
  event: string;
  dropped: number;
  slowClosed: number;
  recipients: WindowSummary;
  costMs: WindowSummary;
};

export type WsConnectionWindow = Omit<WsConnectionStats, "sends">;

type WsMetricsState = {
  slowCallLines: number;
  slowCallsSuppressed: number;
  methods: Map<string, MethodSeries>;
  events: Map<string, EventSeries>;
  connections: Set<WsConnectionStats>;
};

const state = resolveGlobalSingleton<WsMetricsState>(Symbol.for("player-one.infra.ws-metrics"), () => ({
  slowCallLines: 0,
  slowCallsSuppressed: 0,
  methods: new Map(),
  events: new Map(),
  connections: new Set(),
}));

function capped<T>(map: Map<string, T>, name: string, max: number, create: () => T): T {
  const existing = map.get(name);
  if (existing) {
    return existing;
  }
  const key = map.size >= max ? OVERFLOW_SERIES_NAME : name;
  const found = map.get(key);
  if (found) {
    return found;
  }
  const created = create();
  map.set(key, created);
  return created;
}

function methodSeries(method: string): MethodSeries {
  return capped(state.methods, method, MAX_WS_METHOD_SERIES, () => ({
    errors: 0,
    handler: new WindowSampler(),
    send: new WindowSampler(),
    flush: new WindowSampler(),
  }));
}

function eventSeries(event: string): EventSeries {
  return capped(state.events, event, MAX_WS_EVENT_SERIES, () => ({
    dropped: 0,
    slowClosed: 0,
    recipients: new WindowSampler(),
    cost: new WindowSampler(),
  }));
}

/** Request received to `respond` called. */
export function recordWsHandler(method: string, handlerMs: number, ok: boolean): void {
  const s = methodSeries(method);
  s.handler.add(handlerMs);
  if (!ok) {
    s.errors += 1;
  }
}

/**
 * Whether a request this slow gets its own line. Per-call evidence for the
 * slow outliers (session_group.get took up to 16 s on mai, 24 Nov 2026), within
 * a per-window budget so a stall cannot flood the log: past it they are counted.
 */
export function shouldLogSlowWsCall(handlerMs: number): boolean {
  if (handlerMs < SLOW_WS_CALL_MS) {
    return false;
  }
  if (state.slowCallLines >= MAX_SLOW_CALL_LINES_PER_WINDOW) {
    state.slowCallsSuppressed += 1;
    return false;
  }
  state.slowCallLines += 1;
  return true;
}

/**
 * A client's request id as it may appear in a log line: printable ASCII with no
 * spaces, at most 64 characters. The id is the client's own text, and a newline
 * in it would let the client forge a log line.
 */
export function logSafeRequestId(id: unknown): string {
  return String(id)
    .slice(0, 64)
    .replace(/[^\x21-\x7e]/g, "?");
}

export function recordWsSend(method: string, sendMs: number): void {
  methodSeries(method).send.add(sendMs);
}

export function recordWsFlush(method: string, flushMs: number): void {
  methodSeries(method).flush.add(flushMs);
}

export function recordWsFanout(
  event: string,
  recipients: number,
  costMs: number,
  dropped: number,
  slowClosed: number,
): void {
  const s = eventSeries(event);
  s.recipients.add(recipients);
  s.cost.add(costMs);
  s.dropped += dropped;
  s.slowClosed += slowClosed;
}

/**
 * Start tracking a connection. Returns null past the cap, and every recorder
 * takes null as "not tracked", so a flood of connections costs nothing here.
 */
export function openWsConnectionStats(connId: string, client: string): WsConnectionStats | null {
  if (state.connections.size >= MAX_WS_TRACKED_CONNECTIONS) {
    return null;
  }
  const stats: WsConnectionStats = { connId, client, msgsOut: 0, bytesOut: 0, bufferedHigh: 0, sends: 0 };
  state.connections.add(stats);
  return stats;
}

export function closeWsConnectionStats(stats: WsConnectionStats | null | undefined): void {
  if (stats) {
    state.connections.delete(stats);
  }
}

/**
 * Count one frame out, read the socket's backlog after it, and say whether this
 * send is the one in `FLUSH_SAMPLE_EVERY` that should time its flush.
 */
export function countWsFrameOut(
  stats: WsConnectionStats | null | undefined,
  frameLength: number,
  bufferedAmount: number,
): boolean {
  if (!stats) {
    return false;
  }
  stats.msgsOut += 1;
  stats.bytesOut += frameLength;
  if (bufferedAmount > stats.bufferedHigh) {
    stats.bufferedHigh = bufferedAmount;
  }
  stats.sends += 1;
  return (stats.sends & (FLUSH_SAMPLE_EVERY - 1)) === 0;
}

export type WsWindows = {
  methods: WsMethodWindow[];
  events: WsEventWindow[];
  /** The connections with the deepest backlog first, at most ten. */
  connections: WsConnectionWindow[];
  connectionCount: number;
  /** Slow calls past the line budget, not logged one by one. */
  slowCallsSuppressed: number;
};

/** The current window, every list in a stable order (by name; connections by backlog). */
export function readWsWindows(): WsWindows {
  const methods = [...state.methods]
    .map(([method, s]) => ({
      method,
      errors: s.errors,
      handlerMs: s.handler.summary(),
      sendMs: s.send.summary(),
      flushMs: s.flush.summary(),
    }))
    .toSorted((a, b) => a.method.localeCompare(b.method));
  const events = [...state.events]
    .map(([event, s]) => ({
      event,
      dropped: s.dropped,
      slowClosed: s.slowClosed,
      recipients: s.recipients.summary(),
      costMs: s.cost.summary(),
    }))
    .toSorted((a, b) => a.event.localeCompare(b.event));
  const connections = [...state.connections]
    .toSorted((a, b) => b.bufferedHigh - a.bufferedHigh || b.bytesOut - a.bytesOut)
    .slice(0, 10)
    .map(({ connId, client, msgsOut, bytesOut, bufferedHigh }) => ({
      connId,
      client,
      msgsOut,
      bytesOut,
      bufferedHigh,
    }));
  return {
    methods,
    events,
    connections,
    connectionCount: state.connections.size,
    slowCallsSuppressed: state.slowCallsSuppressed,
  };
}

/** Close the window and start the next. Connections stay tracked; their counts restart. */
export function rollWsWindows(): WsWindows {
  const closed = readWsWindows();
  state.slowCallLines = 0;
  state.slowCallsSuppressed = 0;
  for (const s of state.methods.values()) {
    s.errors = 0;
    s.handler.reset();
    s.send.reset();
    s.flush.reset();
  }
  for (const s of state.events.values()) {
    s.dropped = 0;
    s.slowClosed = 0;
    s.recipients.reset();
    s.cost.reset();
  }
  for (const c of state.connections) {
    c.msgsOut = 0;
    c.bytesOut = 0;
    c.bufferedHigh = 0;
  }
  return closed;
}

export const __testing = {
  reset(): void {
    state.methods.clear();
    state.events.clear();
    state.connections.clear();
    state.slowCallLines = 0;
    state.slowCallsSuppressed = 0;
  },
};
