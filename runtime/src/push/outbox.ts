import { GateQueueFullError, GateTimeoutError, getGate } from "../infra/request-gate.js";

/**
 * The small queue every phone notification leaves through.
 *
 * NOTHING ON THE CHAT PATH WAITS FOR THIS. `submit` returns at once and can
 * not throw: the work runs later, two at a time, behind a short queue, and
 * each piece is cut off at its deadline. When Apple or Google is slow the
 * queue fills and new work is dropped, which is the right loss: a
 * notification that arrives minutes late, or a reply held up for one, is worse
 * than a notification that never comes.
 *
 * It is the shared request gate (`infra/request-gate.ts`) with a width, a
 * queue depth and a deadline, not a second queue implementation.
 */

export const PUSH_OUTBOX_WIDTH = 2;
export const PUSH_OUTBOX_MAX_QUEUED = 100;
export const PUSH_OUTBOX_TIMEOUT_MS = 15_000;

export type PushOutboxCounters = {
  /** Work that ran to its end, whatever it sent. */
  done: number;
  /** Work that threw. */
  failed: number;
  /** Work cut off at the deadline. */
  timedOut: number;
  /** Work never started because the queue was full. */
  dropped: number;
};

export type PushOutboxLogger = {
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

export type PushOutbox = {
  /** Queue `work` under `label` (a word for the log, never content). Returns at once; never throws. */
  submit: (label: string, work: (signal: AbortSignal) => Promise<void>) => void;
  counters: () => PushOutboxCounters;
  /** Resolves when everything submitted so far has ended. For tests and for a caller that asked to wait. */
  settled: () => Promise<void>;
};

export function createPushOutbox(deps: {
  log: PushOutboxLogger;
  /** The gate's process-wide name; a test passes its own so runs do not share a queue. */
  gateKey?: string;
  width?: number;
  maxQueued?: number;
  timeoutMs?: number;
}): PushOutbox {
  const gateKey = deps.gateKey ?? "push-outbox";
  const width = deps.width ?? PUSH_OUTBOX_WIDTH;
  const maxQueued = deps.maxQueued ?? PUSH_OUTBOX_MAX_QUEUED;
  const timeoutMs = deps.timeoutMs ?? PUSH_OUTBOX_TIMEOUT_MS;
  const counters: PushOutboxCounters = { done: 0, failed: 0, timedOut: 0, dropped: 0 };
  const inFlight = new Set<Promise<void>>();

  const note = (label: string, err: unknown) => {
    if (err instanceof GateQueueFullError) {
      counters.dropped += 1;
      deps.log.warn("phone notification dropped: the queue is full", {
        evt: "push-dropped",
        work: label,
        dropped: counters.dropped,
      });
      return;
    }
    if (err instanceof GateTimeoutError) {
      counters.timedOut += 1;
      deps.log.warn("phone notification cut off at its deadline", {
        evt: "push-timed-out",
        work: label,
        timeoutMs,
        timedOut: counters.timedOut,
      });
      return;
    }
    counters.failed += 1;
    deps.log.warn("phone notification failed", {
      evt: "push-failed",
      work: label,
      failed: counters.failed,
      error: err instanceof Error ? err.message : String(err),
    });
  };

  return {
    submit: (label, work) => {
      const run = getGate(gateKey, width)
        .run({ maxQueueDepth: maxQueued, timeoutMs }, work)
        .then(
          () => {
            counters.done += 1;
          },
          (err: unknown) => note(label, err),
        )
        .finally(() => inFlight.delete(run));
      inFlight.add(run);
    },
    counters: () => ({ ...counters }),
    settled: async () => {
      while (inFlight.size > 0) {
        await Promise.all(inFlight);
      }
    },
  };
}
