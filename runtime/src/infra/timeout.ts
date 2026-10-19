/**
 * The one deadline helper (code-shape: one implementation of each helper).
 *
 * Until 2026-10-18 the runtime carried about thirty local timeout helpers with
 * different signatures, error shapes and readings of `0`, and most of them only
 * stopped waiting while the work kept running. This module replaces them:
 *
 * - `withTimeout(work, opts)` hands the work a signal that combines the
 *   caller's own signal with the deadline, aborts it at the deadline with a
 *   `TimeoutError`, and races the work against that abort so the wait ends even
 *   when the work ignores its signal.
 * - `deadlineSignal(opts)` is the same timer for the one case where the signal
 *   has to outlive a call, such as a fetch whose body is read after the call
 *   returns; the caller clears it when it is done.
 *
 * The timer is a plain `setTimeout`, never `AbortSignal.timeout`, so tests on
 * `vi.useFakeTimers()` can drive it, and it is unref'd so a pending deadline
 * never holds the process open.
 *
 * Keep this module free of imports: infra/request-gate.ts builds on it, and the
 * boot profiler loads that before any runtime context exists.
 */

/**
 * The deadline's error. The name and the "timed out" in the message are kept on
 * purpose: the existing classifiers read them (failover's timeout hint and the
 * context search's strand failure read the name, the compaction and embedding
 * retries read the text), and they match the DOMException `AbortSignal.timeout`
 * produces.
 */
export class TimeoutError extends Error {
  override readonly name = "TimeoutError";

  constructor(
    readonly label: string,
    readonly timeoutMs: number,
  ) {
    super(`${label} timed out after ${timeoutMs}ms`);
  }

  /**
   * Whether `err` is a deadline from this module. It checks the shape, not the
   * class, because each plugin bundle carries its own copy of the class; the
   * platform's own TimeoutError DOMException does not match, as it carries no
   * label or budget.
   */
  static is(err: unknown): err is TimeoutError {
    if (typeof err !== "object" || err === null) {
      return false;
    }
    const candidate = err as { name?: unknown; label?: unknown; timeoutMs?: unknown };
    return (
      candidate.name === "TimeoutError" &&
      typeof candidate.label === "string" &&
      typeof candidate.timeoutMs === "number"
    );
  }
}

export type DeadlineOptions = {
  /**
   * The budget in milliseconds. A finite value is a deadline, clamped to at
   * least 1 ms so an expired budget fails at once and `0` never silently means
   * "off". Anything else (undefined, Infinity, NaN) is no deadline; the
   * caller's signal still applies. A caller whose `0` means "off" passes
   * undefined instead.
   */
  timeoutMs?: number;
  /** The caller's own cancel; its reason passes through unchanged. */
  signal?: AbortSignal;
  /** Names the work in the TimeoutError's message: "<label> timed out after Nms". */
  label?: string;
};

export type Deadline = {
  /** Aborts with the caller's reason, or with a TimeoutError at the deadline. */
  signal: AbortSignal;
  /** Clears the timer and the relay listener on the caller's signal. Safe to call twice. */
  clear: () => void;
};

const DEFAULT_LABEL = "operation";
/** setTimeout fires at once for anything above a signed 32-bit millisecond count. */
const MAX_TIMER_MS = 2_147_483_647;

/** The budget the timer is armed with, or undefined for no deadline. */
function resolveDeadlineMs(timeoutMs: number | undefined): number | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return undefined;
  }
  return Math.min(MAX_TIMER_MS, Math.max(1, Math.floor(timeoutMs)));
}

/**
 * Relay an abort without forwarding the Event argument as the reason. A bound
 * function, not a closure, so a long-lived signal holding the listener does not
 * keep the caller's scope alive (#7174). The child aborts with the platform's
 * default AbortError.
 */
function relayAbort(this: AbortController) {
  this.abort();
}

/** Returns a bound abort relay for use as an event listener. */
export function bindAbortRelay(controller: AbortController): () => void {
  return relayAbort.bind(controller);
}

type ReasonRelay = { controller: AbortController; source: AbortSignal };

/** Relay an abort and keep the source's reason, so a cancel stays a cancel. */
function relayAbortReason(this: ReasonRelay) {
  this.controller.abort(this.source.reason);
}

export function deadlineSignal(opts: DeadlineOptions = {}): Deadline {
  const controller = new AbortController();
  const parent = opts.signal;
  const ms = resolveDeadlineMs(opts.timeoutMs);
  if (parent?.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal, clear: () => {} };
  }
  const relay = parent ? relayAbortReason.bind({ controller, source: parent }) : undefined;
  if (parent && relay) {
    parent.addEventListener("abort", relay, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (ms !== undefined) {
    const reason = new TimeoutError(opts.label ?? DEFAULT_LABEL, ms);
    timer = setTimeout(controller.abort.bind(controller, reason), ms);
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    clear: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (parent && relay) {
        parent.removeEventListener("abort", relay);
      }
    },
  };
}

/** Settle with `pending`, or reject with the signal's reason once it aborts. */
function raceAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    // The work can cancel its caller synchronously before it returns, and an
    // abort event that has already fired never reaches a later listener.
    if (signal.aborted) {
      onAbort();
      pending.catch(() => {});
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    // A rejection after the abort settles nothing and is absorbed here.
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Run `work` under a deadline. It rejects with a TimeoutError at the deadline,
 * the same instance the work's signal aborts with (`signal.reason === error`),
 * and with the caller's `signal.reason` when the caller cancels, never a
 * TimeoutError. An already-aborted caller signal rejects before the work starts.
 */
export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  opts: DeadlineOptions = {},
): Promise<T> {
  const deadline = deadlineSignal(opts);
  try {
    deadline.signal.throwIfAborted();
    return await raceAbort(work(deadline.signal), deadline.signal);
  } finally {
    deadline.clear();
  }
}
