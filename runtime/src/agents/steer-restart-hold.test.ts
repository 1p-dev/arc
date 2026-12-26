import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import {
  fencedSessions,
  fenceSessionForHalt,
  HALT_FENCE_TTL_MS,
  isSessionFencedForRestart,
  liftHaltFence,
} from "./halt-fence.js";
import { holdQueueForSteerRestart } from "./steer-restart-hold.js";

/** A steer that restarts a turn is the next thing its session reads, ahead of what already waited in the queue. */

const WORKER = "agent:main:subagent:worker";

const lifecycle = (runId: string, phase: string) => emitAgentEvent({ runId, stream: "lifecycle", data: { phase } });

beforeEach(() => {
  vi.useFakeTimers();
  resetAgentEventsForTest();
});

afterEach(() => {
  for (const key of fencedSessions()) {
    liftHaltFence(key);
  }
  vi.useRealTimers();
});

describe("the queue's hold while a steer restarts a turn", () => {
  it.each(["queued", "start", "end", "error"])("lasts until the steer's run says %s", (phase) => {
    holdQueueForSteerRestart(WORKER, "run-steer");
    lifecycle("run-cut", "end");
    expect(fencedSessions()).toEqual([WORKER]);
    lifecycle("run-steer", phase);
    expect(fencedSessions()).toEqual([]);
  });

  it("is let go at once when the restart failed, and only once", () => {
    const letGo = holdQueueForSteerRestart(WORKER, "run-steer");
    letGo();
    expect(fencedSessions()).toEqual([]);
    fenceSessionForHalt(WORKER);
    letGo();
    expect(fencedSessions()).toEqual([WORKER]);
  });

  it("leaves the fence of a stop that came after it", () => {
    holdQueueForSteerRestart(WORKER, "run-steer");
    expect(isSessionFencedForRestart(WORKER)).toBe(true);
    fenceSessionForHalt(WORKER);
    expect(isSessionFencedForRestart(WORKER)).toBe(false);
    lifecycle("run-steer", "start");
    expect(fencedSessions()).toEqual([WORKER]);
  });

  it("neither replaces nor lifts the fence of a stop already at work", () => {
    fenceSessionForHalt(WORKER);
    holdQueueForSteerRestart(WORKER, "run-steer");
    expect(isSessionFencedForRestart(WORKER)).toBe(false);
    lifecycle("run-steer", "start");
    expect(fencedSessions()).toEqual([WORKER]);
  });

  it("ends by itself when nothing is heard of the run", () => {
    holdQueueForSteerRestart(WORKER, "run-steer");
    vi.advanceTimersByTime(HALT_FENCE_TTL_MS);
    expect(fencedSessions()).toEqual([]);
  });
});
