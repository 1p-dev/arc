import { KeyedAsyncQueue } from "player-one/plugin-sdk/keyed-async-queue";
import { queueEnqueued, queueFinished, queueStarted } from "../../infra/queue-metrics.js";

/** Queue-metrics series (infra/queue-metrics.ts): every harness session's actor queue together. */
export const ACP_ACTOR_QUEUE_SERIES = "acp-actor";

export class SessionActorQueue {
  private readonly queue = new KeyedAsyncQueue();
  private readonly pendingBySession = new Map<string, number>();

  getTailMapForTesting(): Map<string, Promise<void>> {
    return this.queue.getTailMapForTesting();
  }

  getTotalPendingCount(): number {
    let total = 0;
    for (const count of this.pendingBySession.values()) {
      total += count;
    }
    return total;
  }

  getPendingCountForSession(actorKey: string): number {
    return this.pendingBySession.get(actorKey) ?? 0;
  }

  async run<T>(actorKey: string, op: () => Promise<T>): Promise<T> {
    // Counters only: when the op joined, started and settled. The op runs
    // exactly as before, in the same order.
    const enqueuedAt = Date.now();
    let startedAt = enqueuedAt;
    const measured = () => {
      startedAt = Date.now();
      queueStarted(ACP_ACTOR_QUEUE_SERIES, startedAt - enqueuedAt);
      return op();
    };
    return this.queue.enqueue(actorKey, measured, {
      onEnqueue: () => {
        queueEnqueued(ACP_ACTOR_QUEUE_SERIES);
        this.pendingBySession.set(actorKey, (this.pendingBySession.get(actorKey) ?? 0) + 1);
      },
      onSettle: () => {
        queueFinished(ACP_ACTOR_QUEUE_SERIES, Date.now() - startedAt);
        const pending = (this.pendingBySession.get(actorKey) ?? 1) - 1;
        if (pending <= 0) {
          this.pendingBySession.delete(actorKey);
        } else {
          this.pendingBySession.set(actorKey, pending);
        }
      },
    });
  }
}
