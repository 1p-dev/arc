/**
 * The in-flight worker tracker (chunk 19 pin, written before the module moves).
 *
 * A coordinator dispatches a task with `task_spawn_worker` and ends its turn
 * while the worker runs. Every run-end reads as "subagent task completed" to
 * the announce flow, so the operator got a false "Task completed" bubble the
 * moment the worker went active, tens of seconds before any work was done
 * (2026-06-08). This tracker is the signal that suppresses it.
 *
 * Its design is the substance and none of it had a test:
 *   - LIVE, not a stored count and not consume-on-read: a coordinator can have
 *     several workers out, and the announce stays suppressed until ALL of them
 *     clear.
 *   - IN-MEMORY and FAIL-OPEN. A restart clears it, so the worst case is a
 *     false announce -- today's behaviour -- and it can never wedge a real
 *     completion. That is the opposite of the persisted descendant count,
 *     which fails closed and drops real completions.
 *   - TTL-pruned on read, so a worker killed without a terminal call cannot
 *     mute its coordinator for the life of the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearWorkerInFlight,
  hasInFlightWorker,
  markWorkerInFlight,
} from "../../plugin/src/tools/worker-inflight-tracker.js";

const COORD = "agent:coordinator:job-1:run-1";
const OTHER_COORD = "agent:coordinator:job-2:run-1";
const WORKER_A = "agent:worker:job-1:task-a";
const WORKER_B = "agent:worker:job-1:task-b";

beforeEach(() => {
  // The state is process-wide by design; clear it by its own public path so
  // the suite never depends on how it is stored.
  for (const worker of [WORKER_A, WORKER_B]) {
    clearWorkerInFlight(worker);
  }
});

afterEach(() => {
  vi.useRealTimers();
});

describe("markWorkerInFlight / hasInFlightWorker", () => {
  it("suppresses a coordinator's announce while a worker it dispatched is out", () => {
    expect(hasInFlightWorker(COORD)).toBe(false);
    markWorkerInFlight(COORD, WORKER_A);
    expect(hasInFlightWorker(COORD)).toBe(true);
  });

  it("keeps suppressing until the LAST of several workers clears", () => {
    markWorkerInFlight(COORD, WORKER_A);
    markWorkerInFlight(COORD, WORKER_B);

    clearWorkerInFlight(WORKER_A);
    expect(hasInFlightWorker(COORD)).toBe(true);
    clearWorkerInFlight(WORKER_B);
    expect(hasInFlightWorker(COORD)).toBe(false);
  });

  it("is a LIVE check, not consume-on-read", () => {
    markWorkerInFlight(COORD, WORKER_A);
    expect(hasInFlightWorker(COORD)).toBe(true);
    // Reading it must not clear it: a coordinator's dispatch turn can end more
    // than once while the same worker is out.
    expect(hasInFlightWorker(COORD)).toBe(true);
  });

  it("scopes suppression to the coordinator that dispatched", () => {
    markWorkerInFlight(COORD, WORKER_A);
    expect(hasInFlightWorker(OTHER_COORD)).toBe(false);
  });

  it("moves a worker's mark when it is re-dispatched under another coordinator", () => {
    markWorkerInFlight(COORD, WORKER_A);
    markWorkerInFlight(OTHER_COORD, WORKER_A);

    expect(hasInFlightWorker(OTHER_COORD)).toBe(true);
    clearWorkerInFlight(WORKER_A);
    expect(hasInFlightWorker(OTHER_COORD)).toBe(false);
  });

  it("trims whitespace on both keys so a padded session key still matches", () => {
    markWorkerInFlight(`  ${COORD} `, ` ${WORKER_A}`);
    expect(hasInFlightWorker(COORD)).toBe(true);
    clearWorkerInFlight(` ${WORKER_A} `);
    expect(hasInFlightWorker(COORD)).toBe(false);
  });

  it("ignores an empty or missing key rather than tracking a blank one", () => {
    markWorkerInFlight(undefined, WORKER_A);
    markWorkerInFlight(COORD, undefined);
    markWorkerInFlight("   ", WORKER_A);
    expect(hasInFlightWorker(COORD)).toBe(false);
    expect(hasInFlightWorker(undefined)).toBe(false);
    expect(hasInFlightWorker("   ")).toBe(false);
  });

  it("no-ops on a clear for a worker it never tracked", () => {
    expect(() => clearWorkerInFlight("agent:worker:never-tracked")).not.toThrow();
    expect(() => clearWorkerInFlight(undefined)).not.toThrow();
  });
});

describe("the leak guard", () => {
  it("expires a mark after an hour so an orphaned worker cannot mute for ever", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    markWorkerInFlight(COORD, WORKER_A);
    expect(hasInFlightWorker(COORD)).toBe(true);

    // Just inside the window: still suppressed, and the control that the clock
    // is what is moving rather than the mark disappearing on its own.
    vi.setSystemTime(new Date("2026-08-30T00:59:00.000Z"));
    expect(hasInFlightWorker(COORD)).toBe(true);

    vi.setSystemTime(new Date("2026-08-30T01:00:01.000Z"));
    expect(hasInFlightWorker(COORD)).toBe(false);
  });

  it("expiry only ever RE-ENABLES announces: it is pruned on read, never stored", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    markWorkerInFlight(COORD, WORKER_A);
    markWorkerInFlight(COORD, WORKER_B);

    // One worker ages out, the other is re-marked: the fresh one keeps the
    // coordinator suppressed, so a prune can never drop a live worker.
    vi.setSystemTime(new Date("2026-08-30T00:59:00.000Z"));
    markWorkerInFlight(COORD, WORKER_B);
    vi.setSystemTime(new Date("2026-08-30T01:00:01.000Z"));
    expect(hasInFlightWorker(COORD)).toBe(true);

    vi.setSystemTime(new Date("2026-08-30T02:00:00.000Z"));
    expect(hasInFlightWorker(COORD)).toBe(false);
  });
});
