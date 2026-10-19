/**
 * Shared FIFO concurrency gates for remote back-ends.
 *
 * A gate bounds how many callers run a section at once, PROCESS-WIDE: one gate
 * governs every invocation path that reaches the same backend -- parallel tool
 * calls in a single assistant turn, concurrent sessions and subagents, and the
 * loopback /tools/invoke path. This is the protection an in-call batcher cannot
 * give (pi-agent-core dispatches a turn's tool calls in parallel with no cap).
 *
 * States live in a globalThis registry so a bundle carrying a duplicate copy
 * of this module still shares ONE gate per key per process (same pattern as
 * the boot profiler's __playerOneBootLimiter).
 *
 * Semantics:
 * - Admission is FIFO. `admitWithinMs` bounds the queue wait: a caller not
 *   admitted in time rejects with GateSkippedError and its work NEVER STARTS
 *   (true load shedding, distinct from a timeout).
 * - `timeoutMs` starts counting AFTER admission. At the deadline the run's
 *   signal is aborted (infra/timeout.ts's TimeoutError is its reason) and
 *   run() rejects with a GateTimeoutError at once, even when the work ignores
 *   its signal -- queue wait no longer eats the execution deadline, and the
 *   abort actually releases the backend instead of leaking an abandoned
 *   request. The slot itself frees when the work ends, so a work that ignores
 *   its signal still counts against the width.
 *
 * Keep this module dependency-free (node builtins, and infra/timeout.ts, which
 * imports nothing). The boot profiler imports it, and must stay callable from
 * modules that run before any runtime context exists (skills sync, event init,
 * search documents).
 */

import { withTimeout } from "./timeout.js";

export class GateSkippedError extends Error {
  constructor(key: string, waitedMs: number) {
    super(`not admitted by gate "${key}" within ${waitedMs}ms`);
    this.name = "GateSkippedError";
  }
}

export class GateTimeoutError extends Error {
  constructor(key: string, ms: number) {
    super(`timed out (${ms}ms after admission by gate "${key}")`);
    this.name = "GateTimeoutError";
  }
}

export class GateQueueFullError extends Error {
  constructor(key: string, maxQueueDepth: number) {
    super(`gate "${key}" queue is full (${maxQueueDepth} waiting)`);
    this.name = "GateQueueFullError";
  }
}

type Waiter = { admit: () => void; cancelled: boolean };

type GateState = { active: number; max: number; queue: Waiter[] };

export type GateRunOptions = {
  /** Max ms to wait for admission; reject with GateSkippedError after. Omit to wait indefinitely. */
  admitWithinMs?: number;
  /** Maximum callers allowed to wait behind active work. Omit for an unbounded queue. */
  maxQueueDepth?: number;
  /** Abort the run's signal this many ms AFTER admission. Omit for no execution deadline. */
  timeoutMs?: number;
};

function gateRegistry(): Map<string, GateState> {
  const g = globalThis as Record<string, unknown>;
  let m = g.__playerOneRequestGates as Map<string, GateState> | undefined;
  if (!m) {
    m = new Map();
    g.__playerOneRequestGates = m;
  }
  return m;
}

export class Gate {
  constructor(
    private readonly key: string,
    private readonly state: GateState,
  ) {}

  private acquire(admitWithinMs?: number, maxQueueDepth?: number): Promise<void> {
    const st = this.state;
    if (st.active < st.max) {
      st.active++;
      return Promise.resolve();
    }
    if (
      maxQueueDepth !== undefined &&
      Number.isFinite(maxQueueDepth) &&
      maxQueueDepth >= 0 &&
      st.queue.length >= Math.floor(maxQueueDepth)
    ) {
      return Promise.reject(new GateQueueFullError(this.key, Math.floor(maxQueueDepth)));
    }
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: Waiter = {
        cancelled: false,
        admit: () => {
          if (timer) {
            clearTimeout(timer);
          }
          st.active++;
          resolve();
        },
      };
      if (admitWithinMs !== undefined && Number.isFinite(admitWithinMs) && admitWithinMs >= 0) {
        timer = setTimeout(() => {
          waiter.cancelled = true;
          // Remove eagerly: under sustained shedding, cancelled waiters would
          // otherwise pile up in the queue until a release() sweeps past them.
          const idx = st.queue.indexOf(waiter);
          if (idx !== -1) {
            st.queue.splice(idx, 1);
          }
          reject(new GateSkippedError(this.key, admitWithinMs));
        }, admitWithinMs);
        timer.unref?.();
      }
      st.queue.push(waiter);
    });
  }

  private release(): void {
    const st = this.state;
    st.active--;
    // Re-check the width: getGate refreshes max per call, so a shrunk width
    // must actually drain instead of back-filling every freed slot.
    if (st.active >= st.max) {
      return;
    }
    while (st.queue.length > 0) {
      const next = st.queue.shift()!;
      if (next.cancelled) {
        continue;
      }
      next.admit(); // increments active
      break;
    }
  }

  /**
   * Run `fn` under the gate. The AbortSignal fires `timeoutMs` after
   * admission (reason: GateTimeoutError) -- pass it into the underlying
   * HTTP request so an expired deadline cancels the request for real.
   */
  async run<T>(opts: GateRunOptions, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    await this.acquire(opts.admitWithinMs, opts.maxQueueDepth);
    // A timeoutMs of 0 or less has always meant no execution deadline here.
    const timeoutMs =
      opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : undefined;
    let work: Promise<T> | undefined;
    let deadline: AbortSignal | undefined;
    try {
      return await withTimeout(
        (signal) => {
          deadline = signal;
          work = fn(signal);
          return work;
        },
        { timeoutMs, label: `gate "${this.key}"` },
      );
    } catch (error) {
      // The context search classifies gate failures by name, so the deadline
      // keeps its own error rather than the shared TimeoutError.
      if (timeoutMs !== undefined && deadline?.aborted && error === deadline.reason) {
        throw new GateTimeoutError(this.key, timeoutMs);
      }
      throw error;
    } finally {
      const release = () => this.release();
      if (work) {
        void work.then(release, release);
      } else {
        release();
      }
    }
  }
}

/**
 * Get (or create) the process-wide gate for `key`. `max` <= 0 or non-finite
 * means unbounded. The width is refreshed on every call so an env-derived
 * value applies without a restart ordering concern; shrinking below the
 * in-flight count just pauses new admissions until it drains.
 */
export function getGate(key: string, max: number): Gate {
  const registry = gateRegistry();
  const normMax = Number.isFinite(max) && max > 0 ? max : Infinity;
  let state = registry.get(key);
  if (!state) {
    state = { active: 0, max: normMax, queue: [] };
    registry.set(key, state);
  } else {
    state.max = normMax;
  }
  return new Gate(key, state);
}

/** Remove a short-lived gate once every admitted and queued caller has left it. */
export function deleteGateIfIdle(key: string): boolean {
  const registry = gateRegistry();
  const state = registry.get(key);
  if (!state || state.active !== 0 || state.queue.length !== 0) {
    return false;
  }
  return registry.delete(key);
}

/**
 * Normalise an abort reason to an Error, preserving its name -- the
 * context_search settle loop classifies gate failures by `error.name`
 * (GateSkippedError / GateTimeoutError), so the reason must pass through
 * un-wrapped.
 */
export function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "aborted"));
}

/** Parse a concurrency width from an env var: unset/blank -> fallback, <= 0 -> unbounded. */
export function gateWidthFromEnv(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) {
      return n <= 0 ? Infinity : n;
    }
  }
  return fallback;
}
