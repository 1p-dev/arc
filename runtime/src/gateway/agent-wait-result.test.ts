import { describe, expect, it } from "vitest";
import { toSubagentWaitResult } from "./agent-wait-result.js";

/**
 * The plugin runtime's wait, in process and over the loopback, reads one
 * `agent.wait` answer the same way, `queued` included (protocol test 3: a turn
 * waited 82 s behind four runs and every wait on it was a bare timeout).
 */
describe("an agent.wait answer for the plugin runtime", () => {
  const queued = { lane: "main", queuedAhead: 3, activeCount: 4, queuedAt: 1234 };

  it("keeps the status, the error, the wait expiry and where a run still waits", () => {
    expect(toSubagentWaitResult({ status: "timeout", waitExpired: true, queued })).toEqual({
      status: "timeout",
      waitExpired: true,
      queued,
    });
    expect(toSubagentWaitResult({ status: "error", error: "boom" })).toEqual({ status: "error", error: "boom" });
    expect(toSubagentWaitResult({ status: "ok", startedAt: 1 })).toEqual({ status: "ok" });
  });

  it("keeps why every model failed on an error, as a code the session-input queue reads (T-1206)", () => {
    expect(toSubagentWaitResult({ status: "error", error: "All models failed", failoverReason: "rate_limit" })).toEqual(
      {
        status: "error",
        error: "All models failed",
        failoverReason: "rate_limit",
      },
    );
    expect(toSubagentWaitResult({ status: "ok", failoverReason: "rate_limit" })).toEqual({ status: "ok" });
  });

  it("keeps the code of the error that ended the run, on an error only", () => {
    const errorCode = "SIDEKICK_STREAM_LIMIT";
    expect(toSubagentWaitResult({ status: "error", error: "full", errorCode })).toEqual({
      status: "error",
      error: "full",
      errorCode,
    });
    expect(toSubagentWaitResult({ status: "ok", errorCode })).toEqual({ status: "ok" });
  });

  it("keeps the structured abort reason on a timeout only", () => {
    expect(toSubagentWaitResult({ status: "timeout", waitExpired: false, abortReason: "manager_stop" })).toEqual({
      status: "timeout",
      waitExpired: false,
      abortReason: "manager_stop",
    });
    expect(toSubagentWaitResult({ status: "ok", abortReason: "manager_stop" })).toEqual({ status: "ok" });
  });

  it("drops a queued value that is not the runtime's shape", () => {
    expect(toSubagentWaitResult({ status: "timeout", queued: { lane: "main" } })).toEqual({ status: "timeout" });
  });

  it("refuses an answer with no known status", () => {
    expect(() => toSubagentWaitResult({ status: "accepted" })).toThrow(/unexpected status: accepted/);
    expect(() => toSubagentWaitResult(undefined)).toThrow(/unexpected status/);
  });
});
