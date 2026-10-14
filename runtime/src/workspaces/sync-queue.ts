// Global queue for rclone transfer jobs (bisync/sync). Only a bounded number
// of transfers run at once across ALL workspaces and callers (event sink,
// manual "sync now", attach-time initial syncs), so a burst of sync triggers
// cannot stack rclone jobs and blow up CPU/memory on the instance.
//
// Semantics:
// - Concurrency: WORKSPACE_SYNC_CONCURRENCY (default 1) tasks at once.
// - Coalescing: while a task for `key` is QUEUED, further requests for the
//   same key join it instead of queueing again (a mount only needs one
//   pending pass). A request arriving while `key` is RUNNING queues a fresh
//   follow-up pass — changes made during a sync still get picked up.
// - Priority: "manual" tasks (user clicked) go ahead of "scheduled" ones
//   (periodic poller), never ahead of other manual tasks.
// - Same-key exclusion: a queued task never starts while a task for the same
//   key is still running (concurrent bisyncs of one pair fight over locks).

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type SyncPriority = "manual" | "scheduled";

type Waiter = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

type QueueItem = {
  key: string;
  priority: SyncPriority;
  run: () => Promise<unknown>;
  waiters: Waiter[];
};

type SyncQueueState = {
  pending: QueueItem[];
  pendingByKey: Map<string, QueueItem>;
  runningKeys: Set<string>;
  runningCount: number;
};

/**
 * The queue is ONE per process, held on the global rather than in module scope.
 *
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-workspaces`,
 * which the plugin loader evaluates in its own graph, so the module object the
 * plugin binds is not the one the runtime's own importers bind. Module-scoped
 * arrays would give each graph its own queue: the instance-wide cap would
 * silently become one transfer per graph, and same-key exclusion would stop
 * excluding, which is precisely the pile-up of concurrent rclone passes over one
 * pair that this file exists to prevent. `sync-queue.plugin-graph-singleton.test.ts`
 * proves the two graphs share it, in both directions.
 */
const state = resolveGlobalSingleton<SyncQueueState>(Symbol.for("player-one.workspaces.sync-queue.state"), () => ({
  pending: [],
  pendingByKey: new Map<string, QueueItem>(),
  runningKeys: new Set<string>(),
  runningCount: 0,
}));

function syncConcurrency(): number {
  const raw = Number.parseInt(process.env.WORKSPACE_SYNC_CONCURRENCY ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function insertByPriority(item: QueueItem): void {
  if (item.priority === "manual") {
    const firstScheduled = state.pending.findIndex((entry) => entry.priority === "scheduled");
    if (firstScheduled >= 0) {
      state.pending.splice(firstScheduled, 0, item);
      return;
    }
  }
  state.pending.push(item);
}

function drain(): void {
  while (state.runningCount < syncConcurrency()) {
    const index = state.pending.findIndex((entry) => !state.runningKeys.has(entry.key));
    if (index < 0) {
      return;
    }
    const item = state.pending.splice(index, 1)[0];
    state.pendingByKey.delete(item.key);
    state.runningKeys.add(item.key);
    state.runningCount += 1;
    item
      .run()
      .then(
        (value) => item.waiters.forEach((waiter) => waiter.resolve(value)),
        (error) => item.waiters.forEach((waiter) => waiter.reject(error)),
      )
      .finally(() => {
        state.runningCount -= 1;
        state.runningKeys.delete(item.key);
        drain();
      });
  }
}

export function enqueueSync<T>(key: string, priority: SyncPriority, run: () => Promise<T>): Promise<T> {
  const existing = state.pendingByKey.get(key);
  if (existing) {
    if (priority === "manual" && existing.priority === "scheduled") {
      existing.priority = "manual";
      const index = state.pending.indexOf(existing);
      if (index >= 0) {
        state.pending.splice(index, 1);
        insertByPriority(existing);
      }
    }
    return new Promise<T>((resolve, reject) =>
      existing.waiters.push({ resolve: resolve as (value: unknown) => void, reject }),
    );
  }

  const item: QueueItem = { key, priority, run, waiters: [] };
  const promise = new Promise<T>((resolve, reject) =>
    item.waiters.push({ resolve: resolve as (value: unknown) => void, reject }),
  );
  state.pendingByKey.set(key, item);
  insertByPriority(item);
  drain();
  return promise;
}

export function syncQueueStats(): { running: number; queued: number } {
  return { running: state.runningCount, queued: state.pending.length };
}
