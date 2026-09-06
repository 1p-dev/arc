/**
 * Live-update plumbing for `instance.overview`.
 *
 * Two things live here, deliberately apart from the method itself so that the
 * triggers (the health refresh, the config reload) can import them without
 * pulling the payload builder's graph in with them:
 *
 * 1. The set of nodes that have called `instance.overview` on their current
 *    connection. Nodes are not operators: a broadcast does not reach them, and
 *    the gateway will not push an event at a companion that never asked for one.
 *    The set is keyed by nodeId and cleared on disconnect, next to the node's
 *    chat subscriptions, so "on its current connection" is literal -- a
 *    reconnecting companion must call the method again before it is pushed to.
 *
 * 2. The coalescing trigger. `notifyInstanceOverviewChanged` is safe to call
 *    from anywhere and as often as the caller likes: at most one event leaves
 *    the gateway per COALESCE_WINDOW_MS, and only when the payload actually
 *    differs from the one last sent. Callers therefore do not have to work out
 *    whether their change was material -- the fingerprint decides.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";

const COALESCE_WINDOW_MS = 2_000;

export type InstanceOverviewEmitter = () => Promise<void> | void;

const nodeWatchers = new Set<string>();

let emitter: InstanceOverviewEmitter | null = null;
let lastEmitAtMs = 0;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let emitInFlight = false;

const logInstanceOverviewEvents = createSubsystemLogger("gateway/instance-overview");
const warnedEmitFailures = new Set<string>();

/** Record that this node asked for the overview on its current connection. */
export function markInstanceOverviewNodeWatcher(nodeId: string): void {
  const normalized = nodeId.trim();
  if (normalized) {
    nodeWatchers.add(normalized);
  }
}

/** Drop a node's watch. Called from the same place its subscriptions are cleared. */
export function clearInstanceOverviewNodeWatcher(nodeId: string): void {
  nodeWatchers.delete(nodeId.trim());
}

export function listInstanceOverviewNodeWatchers(): string[] {
  return [...nodeWatchers];
}

/**
 * Install the function that actually builds and sends the event. The gateway
 * owns the sending (it holds `broadcast` and the node registry); this module
 * owns only when it may happen.
 */
export function setInstanceOverviewEmitter(fn: InstanceOverviewEmitter | null): void {
  emitter = fn;
}

function runEmitter(): void {
  if (!emitter || emitInFlight) {
    return;
  }
  lastEmitAtMs = Date.now();
  emitInFlight = true;
  // Nothing awaits this. An emitter that rejects has nowhere to report to and
  // becomes one unhandled rejection per trigger, and the trigger fires on every
  // health refresh and config reload. The installed emitter reports its own
  // build failures; this catch is the backstop, so that ANY emitter, however
  // installed, cannot turn a trigger into an unhandled rejection.
  void (async () => {
    try {
      await emitter?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!warnedEmitFailures.has(message)) {
        warnedEmitFailures.add(message);
        logInstanceOverviewEvents.warn(`instance overview emit failed: ${message}`);
      }
    } finally {
      emitInFlight = false;
    }
  })();
}

/**
 * Ask for an `instance.overview.changed` event. Leading edge: the first call
 * after a quiet window emits at once, so a companion sees a rename promptly;
 * anything inside the window is folded into one trailing emit at its end.
 */
export function notifyInstanceOverviewChanged(): void {
  if (!emitter) {
    return;
  }
  const elapsed = Date.now() - lastEmitAtMs;
  if (elapsed >= COALESCE_WINDOW_MS) {
    runEmitter();
    return;
  }
  if (pendingTimer) {
    return;
  }
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    runEmitter();
  }, COALESCE_WINDOW_MS - elapsed);
  pendingTimer.unref?.();
}

/** Test seam: clear watchers, the installed emitter and the coalescing clock. */
export function resetInstanceOverviewEventsForTest(): void {
  nodeWatchers.clear();
  emitter = null;
  lastEmitAtMs = 0;
  emitInFlight = false;
  warnedEmitFailures.clear();
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

export const INSTANCE_OVERVIEW_COALESCE_WINDOW_MS = COALESCE_WINDOW_MS;
