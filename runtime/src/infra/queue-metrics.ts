/**
 * Depth, wait and run time for the runtime's central queues, always on.
 *
 * Frank, 24 Nov 2026: the instance grinds to a halt under load "from the UI
 * perspective", and nothing could say which queue held what. Before this, the
 * only queue numbers were `lane wait exceeded` past a threshold and a debug
 * heartbeat whose `queued` counts steers, so every wait time had to be rebuilt
 * after the fact from stores and timestamps.
 *
 * Each queue reports three moments: an item joins (`queueEnqueued`), an item
 * starts with how long it waited (`queueStarted`), and an item finishes with how
 * long it ran (`queueFinished`). An item that leaves without starting (withdrawn,
 * cleared, cancelled) is `queueDropped`. Depth is the running difference, so it
 * costs nothing to read; it is clamped at zero, because a queue that persists
 * across a restart (session input) can start items enqueued before this process
 * counted them.
 *
 * Names are coarse on purpose: `lane:session`, not one series per session. The
 * map is capped at `MAX_QUEUE_SERIES`, and a name past the cap is charged to
 * `other`, so a caller that passes an unbounded name cannot grow memory.
 *
 * On a global singleton for the same reason as the loop-holder map: the shipped
 * bundle is code-split, and a module evaluated twice would give the recorders
 * one map and the reader another.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { WindowSampler, type WindowSummary } from "./window-sampler.js";

export const MAX_QUEUE_SERIES = 48;
export const OVERFLOW_SERIES_NAME = "other";

type QueueSeries = {
  depth: number;
  depthMax: number;
  enqueued: number;
  started: number;
  finished: number;
  dropped: number;
  wait: WindowSampler;
  run: WindowSampler;
};

export type QueueWindow = {
  name: string;
  /** Items waiting now. */
  depth: number;
  /** Deepest the queue was in the window. */
  depthMax: number;
  enqueued: number;
  started: number;
  finished: number;
  dropped: number;
  /** Enqueue to start, in ms. */
  waitMs: WindowSummary;
  /** Start to finish, in ms (wall time, across awaits). */
  runMs: WindowSummary;
};

type QueueMetricsState = {
  series: Map<string, QueueSeries>;
  /** Owners that know their real depth (a store's row count), read only when the windows are read. */
  depthProviders: Map<string, () => number>;
};

const state = resolveGlobalSingleton<QueueMetricsState>(Symbol.for("player-one.infra.queue-metrics"), () => ({
  series: new Map(),
  depthProviders: new Map(),
}));

function seriesFor(name: string): QueueSeries {
  const existing = state.series.get(name);
  if (existing) {
    return existing;
  }
  const key = state.series.size >= MAX_QUEUE_SERIES ? OVERFLOW_SERIES_NAME : name;
  const overflow = state.series.get(key);
  if (overflow) {
    return overflow;
  }
  const created: QueueSeries = {
    depth: 0,
    depthMax: 0,
    enqueued: 0,
    started: 0,
    finished: 0,
    dropped: 0,
    wait: new WindowSampler(),
    run: new WindowSampler(),
  };
  state.series.set(key, created);
  return created;
}

export function queueEnqueued(name: string, count = 1): void {
  const s = seriesFor(name);
  s.enqueued += count;
  s.depth += count;
  if (s.depth > s.depthMax) {
    s.depthMax = s.depth;
  }
}

export function queueStarted(name: string, waitMs: number): void {
  const s = seriesFor(name);
  s.started += 1;
  s.depth = s.depth > 0 ? s.depth - 1 : 0;
  s.wait.add(waitMs);
}

export function queueFinished(name: string, runMs: number): void {
  const s = seriesFor(name);
  s.finished += 1;
  s.run.add(runMs);
}

export function queueDropped(name: string, count = 1): void {
  const s = seriesFor(name);
  s.dropped += count;
  s.depth = s.depth > count ? s.depth - count : 0;
}

/**
 * Set the depth outright, for a queue whose owner already knows its size (a
 * store that counted its rows at boot). Raises the window's high-water too.
 */
export function queueDepthIs(name: string, depth: number): void {
  const s = seriesFor(name);
  s.depth = depth > 0 ? depth : 0;
  if (s.depth > s.depthMax) {
    s.depthMax = s.depth;
  }
}

/**
 * Let a queue's owner report its true depth, for a queue whose items outlive the
 * process or leave by paths that never pass `queueStarted` (session input: rows
 * in 1p.db). Called only when the windows are read, once a minute and per status
 * request, never per item. Returns the unregister function.
 */
export function registerQueueDepthProvider(name: string, provider: () => number): () => void {
  seriesFor(name);
  state.depthProviders.set(name, provider);
  return () => {
    if (state.depthProviders.get(name) === provider) {
      state.depthProviders.delete(name);
    }
  };
}

function refreshProvidedDepths(): void {
  for (const [name, provider] of state.depthProviders) {
    try {
      queueDepthIs(name, provider());
    } catch {
      // A store that cannot answer leaves the counted depth; a status read
      // must not fail because one owner did.
    }
  }
}

function windowOf(name: string, s: QueueSeries): QueueWindow {
  return {
    name,
    depth: s.depth,
    depthMax: s.depthMax,
    enqueued: s.enqueued,
    started: s.started,
    finished: s.finished,
    dropped: s.dropped,
    waitMs: s.wait.summary(),
    runMs: s.run.summary(),
  };
}

/** The current window of every queue, in name order (stable for a reader). */
export function readQueueWindows(): QueueWindow[] {
  refreshProvidedDepths();
  return [...state.series].map(([name, s]) => windowOf(name, s)).toSorted((a, b) => a.name.localeCompare(b.name));
}

/** The queue holding the most items right now, for the event-loop line. */
export function deepestQueue(): { name: string; depth: number } | null {
  let best: { name: string; depth: number } | null = null;
  for (const [name, s] of state.series) {
    if (s.depth > 0 && (!best || s.depth > best.depth)) {
      best = { name, depth: s.depth };
    }
  }
  return best;
}

/**
 * Close the window: return it and start the next. Depth carries over (items are
 * still waiting); the high-water restarts from the current depth.
 */
export function rollQueueWindows(): QueueWindow[] {
  const closed = readQueueWindows();
  for (const s of state.series.values()) {
    s.enqueued = 0;
    s.started = 0;
    s.finished = 0;
    s.dropped = 0;
    s.depthMax = s.depth;
    s.wait.reset();
    s.run.reset();
  }
  return closed;
}

export const __testing = {
  reset(): void {
    state.series.clear();
    state.depthProviders.clear();
  },
};
