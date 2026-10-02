import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCEPT_PENDING_TTL_MS,
  announceInboundAccepted,
  clearAcceptPending,
  markAcceptPending,
  peekAcceptPending,
  setAcceptPendingAnnouncer,
  settleInboundAccepted,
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

describe("an inbound message marked accepted before its preparation", () => {
  const SESSION = "agent:main:telegram:direct:accept-announce-test";
  const heard: Array<{ sessionKey: string; runId: string; phase: string }> = [];

  beforeEach(() => {
    heard.length = 0;
    setAcceptPendingAnnouncer((event) => heard.push(event));
    clearAcceptPending({ sessionKey: SESSION });
  });
  afterEach(() => {
    setAcceptPendingAnnouncer(null);
    clearAcceptPending({ sessionKey: SESSION });
  });

  it("marks the session and tells the web chat at once", () => {
    announceInboundAccepted({ sessionKey: SESSION, runId: "run-a" });

    expect(peekAcceptPending(SESSION)).toMatchObject({ runId: "run-a" });
    expect(heard).toEqual([{ sessionKey: SESSION, runId: "run-a", phase: "accepted" }]);
  });

  it("ends it when the message is done without a run, and only then", () => {
    announceInboundAccepted({ sessionKey: SESSION, runId: "run-a" });
    settleInboundAccepted({ sessionKey: SESSION, runId: "run-a" });

    expect(peekAcceptPending(SESSION)).toBeNull();
    expect(heard.map((event) => event.phase)).toEqual(["accepted", "settled"]);
  });

  it("says nothing more once the run took the marker over", () => {
    announceInboundAccepted({ sessionKey: SESSION, runId: "run-a" });
    // The run's lifecycle:start clears the marker under the same id.
    clearAcceptPending({ sessionKey: SESSION, runId: "run-a" });
    settleInboundAccepted({ sessionKey: SESSION, runId: "run-a" });

    expect(heard.map((event) => event.phase)).toEqual(["accepted"]);
  });

  it("never clears a newer message's marker", () => {
    announceInboundAccepted({ sessionKey: SESSION, runId: "run-a" });
    announceInboundAccepted({ sessionKey: SESSION, runId: "run-b" });
    settleInboundAccepted({ sessionKey: SESSION, runId: "run-a" });

    expect(peekAcceptPending(SESSION)).toMatchObject({ runId: "run-b" });
    expect(heard.map((event) => [event.runId, event.phase])).toEqual([
      ["run-a", "accepted"],
      ["run-b", "accepted"],
    ]);
  });
});
