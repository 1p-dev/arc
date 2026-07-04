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

type SyncPriority = "manual" | "scheduled";

type Waiter = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

type QueueItem = {
  key: string;
  priority: SyncPriority;
  run: () => Promise<unknown>;
  waiters: Waiter[];
};

const pending: QueueItem[] = [];
const pendingByKey = new Map<string, QueueItem>();
const runningKeys = new Set<string>();
let runningCount = 0;

function syncConcurrency(): number {
  const raw = Number.parseInt(process.env.WORKSPACE_SYNC_CONCURRENCY ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function insertByPriority(item: QueueItem): void {
  if (item.priority === "manual") {
    const firstScheduled = pending.findIndex((entry) => entry.priority === "scheduled");
    if (firstScheduled >= 0) {
      pending.splice(firstScheduled, 0, item);
      return;
    }
  }
  pending.push(item);
}

function drain(): void {
  while (runningCount < syncConcurrency()) {
    const index = pending.findIndex((entry) => !runningKeys.has(entry.key));
    if (index < 0) return;
    const item = pending.splice(index, 1)[0];
    pendingByKey.delete(item.key);
    runningKeys.add(item.key);
    runningCount += 1;
    item
      .run()
      .then(
        (value) => item.waiters.forEach((waiter) => waiter.resolve(value)),
        (error) => item.waiters.forEach((waiter) => waiter.reject(error)),
      )
      .finally(() => {
        runningCount -= 1;
        runningKeys.delete(item.key);
        drain();
      });
  }
}

export function enqueueSync<T>(key: string, priority: SyncPriority, run: () => Promise<T>): Promise<T> {
  const existing = pendingByKey.get(key);
  if (existing) {
    if (priority === "manual" && existing.priority === "scheduled") {
      existing.priority = "manual";
      const index = pending.indexOf(existing);
      if (index >= 0) {
        pending.splice(index, 1);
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
  pendingByKey.set(key, item);
  insertByPriority(item);
  drain();
  return promise;
}

export function syncQueueStats(): { running: number; queued: number } {
  return { running: runningCount, queued: pending.length };
}
