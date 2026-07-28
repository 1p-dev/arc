import { getExistingFollowupQueue } from "./state.js";
import {
  QueuedFollowupCancelledError,
  type QueuedFollowupCancellationDisposition,
} from "./types.js";

export function cancelPendingFollowupRuns(params: {
  key: string;
  runIds: ReadonlySet<string>;
  disposition: QueuedFollowupCancellationDisposition;
}): string[] {
  const key = params.key.trim();
  const queue = getExistingFollowupQueue(key);
  if (!queue || params.runIds.size === 0) {
    return [];
  }

  const cancelled: string[] = [];
  for (let index = queue.items.length - 1; index >= 0; index -= 1) {
    const item = queue.items[index];
    const deferred = item?.deferredDispatch;
    const runId = deferred?.runId?.trim();
    if (!deferred || !runId || deferred.started || !params.runIds.has(runId)) {
      continue;
    }
    queue.items.splice(index, 1);
    cancelled.push(runId);
    deferred.settle(new QueuedFollowupCancelledError(runId, params.disposition));
  }

  if (cancelled.length === 0) {
    return [];
  }
  cancelled.reverse();
  queue.lastRun = queue.items.at(-1)?.run;
  return cancelled;
}
