import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ACCEPT_PENDING_TTL_MS,
  clearAcceptPending,
  markAcceptPending,
  peekAcceptPending,
} from "./accept-pending.js";

const KEY = "agent:main:aa:accept-pending-test";

describe("accept-pending markers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearAcceptPending({ sessionKey: KEY });
  });
  afterEach(() => {
    clearAcceptPending({ sessionKey: KEY });
    vi.useRealTimers();
  });

  it("returns the marker after marking", () => {
    markAcceptPending({ sessionKey: KEY, runId: "run-1" });
    expect(peekAcceptPending(KEY)).toMatchObject({ runId: "run-1" });
  });

  it("expires the marker after the TTL (lazy sweep on read)", () => {
    markAcceptPending({ sessionKey: KEY, runId: "run-1" });
    vi.advanceTimersByTime(ACCEPT_PENDING_TTL_MS - 1);
    expect(peekAcceptPending(KEY)?.runId).toBe("run-1");
    vi.advanceTimersByTime(2);
    expect(peekAcceptPending(KEY)).toBeNull();
  });

  it("clears unconditionally when no runId is given", () => {
    markAcceptPending({ sessionKey: KEY, runId: "run-1" });
    clearAcceptPending({ sessionKey: KEY });
    expect(peekAcceptPending(KEY)).toBeNull();
  });

  it("only clears when the runId matches, protecting a superseded marker", () => {
    markAcceptPending({ sessionKey: KEY, runId: "run-1" });
    // A stale clear for an older run must not wipe the current marker.
    clearAcceptPending({ sessionKey: KEY, runId: "run-OLD" });
    expect(peekAcceptPending(KEY)?.runId).toBe("run-1");
    clearAcceptPending({ sessionKey: KEY, runId: "run-1" });
    expect(peekAcceptPending(KEY)).toBeNull();
  });

  it("last-writer-wins: a newer send supersedes the older marker", () => {
    markAcceptPending({ sessionKey: KEY, runId: "run-1" });
    markAcceptPending({ sessionKey: KEY, runId: "run-2" });
    expect(peekAcceptPending(KEY)?.runId).toBe("run-2");
    // The older run's lifecycle clear is now a no-op against the newer marker,
    // so a rapid resend's marker is preserved until its own run starts/ends.
    clearAcceptPending({ sessionKey: KEY, runId: "run-1" });
    expect(peekAcceptPending(KEY)?.runId).toBe("run-2");
  });

  it("ignores blank session keys and run ids", () => {
    markAcceptPending({ sessionKey: "", runId: "run-1" });
    markAcceptPending({ sessionKey: KEY, runId: "" });
    expect(peekAcceptPending(KEY)).toBeNull();
    expect(peekAcceptPending("")).toBeNull();
  });
});
