import { describe, expect, it } from "vitest";
import {
  ANY_FAILURE_ABORT_THRESHOLD,
  NOT_FOUND_ABORT_THRESHOLD,
  SAME_FAILURE_ABORT_THRESHOLD,
  createToolFailureBreakerState,
  recordToolFailureForAbort,
} from "./tool-failure-circuit-breaker.js";

function fail(state: ReturnType<typeof createToolFailureBreakerState>, toolName: string, errorMessage: string) {
  return recordToolFailureForAbort(state, { isError: true, toolName, errorMessage });
}

describe("tool-failure circuit breaker", () => {
  it("aborts after NOT_FOUND_ABORT_THRESHOLD consecutive not-found failures", () => {
    const state = createToolFailureBreakerState();
    let decision = { abort: false } as ReturnType<typeof recordToolFailureForAbort>;
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD; i += 1) {
      decision = fail(state, "process", "Tool process not found");
    }
    expect(decision.abort).toBe(true);
    if (decision.abort) {
      expect(decision.kind).toBe("unknown_tool");
    }
  });

  it("does not abort one short of the not-found threshold", () => {
    const state = createToolFailureBreakerState();
    let decision = { abort: false } as ReturnType<typeof recordToolFailureForAbort>;
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD - 1; i += 1) {
      decision = fail(state, "process", "Tool process not found");
    }
    expect(decision.abort).toBe(false);
  });

  it("treats 'is not available' as a not-found error", () => {
    const state = createToolFailureBreakerState();
    let decision = { abort: false } as ReturnType<typeof recordToolFailureForAbort>;
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD; i += 1) {
      decision = fail(state, "process", "Tool `process` is not available");
    }
    expect(decision.abort).toBe(true);
  });

  it("a success resets every streak (no abort)", () => {
    const state = createToolFailureBreakerState();
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD - 1; i += 1) {
      fail(state, "process", "Tool process not found");
    }
    // success in between
    recordToolFailureForAbort(state, { isError: false, toolName: "exec" });
    // one more not-found should NOT trip (streak was reset)
    const decision = fail(state, "process", "Tool process not found");
    expect(decision.abort).toBe(false);
    expect(state.notFoundStreak).toBe(1);
  });

  it("the abort decision is latched — fires exactly once", () => {
    const state = createToolFailureBreakerState();
    let trips = 0;
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD + 5; i += 1) {
      const d = fail(state, "process", "Tool process not found");
      if (d.abort) {
        trips += 1;
      }
    }
    expect(trips).toBe(1);
  });

  it("aborts on repeated IDENTICAL real-tool failures (same fingerprint)", () => {
    const state = createToolFailureBreakerState();
    let decision = { abort: false } as ReturnType<typeof recordToolFailureForAbort>;
    for (let i = 0; i < SAME_FAILURE_ABORT_THRESHOLD; i += 1) {
      decision = fail(state, "exec", "ECONNREFUSED 127.0.0.1:5432");
    }
    expect(decision.abort).toBe(true);
    if (decision.abort) {
      expect(decision.kind).toBe("repeated_failure");
    }
  });

  it("a different error fingerprint resets the same-streak (no identical-abort)", () => {
    const state = createToolFailureBreakerState();
    let decision = { abort: false } as ReturnType<typeof recordToolFailureForAbort>;
    // alternate two distinct errors so neither identical-streak reaches the
    // identical threshold before the any-streak catch-all does
    for (let i = 0; i < SAME_FAILURE_ABORT_THRESHOLD - 1; i += 1) {
      decision = fail(state, "exec", i % 2 === 0 ? "error A" : "error B");
      if (decision.abort) {
        break;
      }
    }
    expect(decision.abort).toBe(false);
    expect(state.sameStreak).toBeLessThan(SAME_FAILURE_ABORT_THRESHOLD);
  });

  it("catch-all: aborts after ANY_FAILURE_ABORT_THRESHOLD distinct failures (arg-wiggling can't dodge it)", () => {
    const state = createToolFailureBreakerState();
    let decision = { abort: false } as ReturnType<typeof recordToolFailureForAbort>;
    // every call a different error AND different tool -> no fingerprint streak,
    // no not-found streak, but the any-streak climbs to the ceiling
    for (let i = 0; i < ANY_FAILURE_ABORT_THRESHOLD; i += 1) {
      decision = fail(state, `tool${i}`, `unique error ${i}`);
      if (decision.abort) {
        break;
      }
    }
    expect(decision.abort).toBe(true);
    if (decision.abort) {
      expect(decision.kind).toBe("thrash");
    }
  });

  // Phase 2: the fast not-found path requires the genuine "Tool X not found"
  // SHAPE. The coarse kind:"missing" (which also covers "Session/Skill not
  // found", ENOENT, "channel not loaded") must NOT promote those recoverable
  // exploration errors to the threshold-6 abort — they stay on the generic
  // threshold-30 streak.
  it("kind 'missing' WITHOUT the tool-not-found shape does NOT drop to the fast abort (stays on the generic streak)", () => {
    const state = createToolFailureBreakerState();
    // six DISTINCT recoverable "missing" errors (different targets) — pre-phase-2
    // these had distinct fingerprints and never accumulated; they must not abort.
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD; i += 1) {
      const decision = recordToolFailureForAbort(state, {
        isError: true,
        toolName: "sessions_send",
        errorMessage: `Session not found: s-${i}`,
        errorContext: { kind: "missing" },
      });
      expect(decision.abort).toBe(false);
    }
    expect(state.notFoundStreak).toBe(0);
    expect(state.anyStreak).toBe(NOT_FOUND_ABORT_THRESHOLD);
  });

  it("kind 'missing' WITH the tool-not-found shape still drops to the fast abort", () => {
    const state = createToolFailureBreakerState();
    let decision = { abort: false } as ReturnType<typeof recordToolFailureForAbort>;
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD; i += 1) {
      decision = recordToolFailureForAbort(state, {
        isError: true,
        toolName: "process",
        errorMessage: "Tool process not found",
        errorContext: { kind: "missing" },
      });
    }
    expect(decision.abort).toBe(true);
    if (decision.abort) {
      expect(decision.kind).toBe("unknown_tool");
    }
  });

  it("a non-'missing' errorContext kind suppresses the not-found path even when the message shape matches", () => {
    const state = createToolFailureBreakerState();
    // message DOES match the not-found regex, but the envelope says transient —
    // the structured kind suppresses the fast path, so notFoundStreak never climbs.
    for (let i = 0; i < NOT_FOUND_ABORT_THRESHOLD; i += 1) {
      recordToolFailureForAbort(state, {
        isError: true,
        toolName: "process",
        errorMessage: "Tool process not found",
        errorContext: { kind: "transient", retriable: true },
      });
    }
    expect(state.notFoundStreak).toBe(0);
    expect(state.anyStreak).toBe(NOT_FOUND_ABORT_THRESHOLD);
  });
});
