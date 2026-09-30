import { describe, expect, it } from "vitest";
import {
  abortLogFields,
  describeAbortReason,
  isAbortReason,
  makeAbortReason,
  readAbortReason,
} from "./abort-reason.js";

describe("abort-reason", () => {
  it("makeAbortReason carries the structured reason and sane name", () => {
    const stop = makeAbortReason("user_stop");
    expect(stop.name).toBe("AbortError");
    expect(stop.abortReason).toBe("user_stop");

    const timeout = makeAbortReason("request_timeout", "120s");
    expect(timeout.name).toBe("TimeoutError"); // keeps isTimeoutError happy
    expect(timeout.abortReason).toBe("request_timeout");
    expect(timeout.abortDetail).toBe("120s");
    expect(timeout.message).toContain("120s");
  });

  it("readAbortReason recovers from an AbortReasonError on signal.reason", () => {
    const c = new AbortController();
    c.abort(makeAbortReason("candidate_timeout"));
    expect(readAbortReason(c.signal.reason)).toBe("candidate_timeout");
  });

  it("readAbortReason recovers the legacy sessions_yield string", () => {
    const c = new AbortController();
    c.abort("sessions_yield");
    expect(readAbortReason(c.signal.reason)).toBe("sessions_yield");
  });

  it("readAbortReason maps a bare TimeoutError to request_timeout", () => {
    const err = new Error("request timed out");
    err.name = "TimeoutError";
    expect(readAbortReason(err)).toBe("request_timeout");
  });

  it("readAbortReason walks the cause chain", () => {
    const inner = makeAbortReason("superseded");
    const outer = new Error("aborted", { cause: inner });
    outer.name = "AbortError";
    expect(readAbortReason(outer)).toBe("superseded");
  });

  it("readAbortReason sniffs transport drops as connection_lost", () => {
    expect(readAbortReason(new Error("socket hang up"))).toBe("connection_lost");
    expect(readAbortReason(new Error("terminated"))).toBe("connection_lost");
  });

  it("readAbortReason defaults to unknown for opaque input", () => {
    expect(readAbortReason(new Error("Request was aborted."))).toBe("unknown");
    expect(readAbortReason(undefined)).toBe("unknown");
    expect(readAbortReason(null)).toBe("unknown");
    expect(readAbortReason({})).toBe("unknown");
  });

  it("describeAbortReason always returns a definite string, including unknown", () => {
    expect(describeAbortReason("user_stop")).toMatch(/stopped/i);
    expect(describeAbortReason("unknown")).toMatch(/unknown/i);
    expect(describeAbortReason("disk_safeguard")).toMatch(/disk/i);
    expect(describeAbortReason("engram_safety")).toMatch(/Engram/i);
    expect(describeAbortReason("voice_call_ended")).toMatch(/voice call ended/i);
  });

  it("isAbortReason guards the union", () => {
    expect(isAbortReason("user_stop")).toBe(true);
    expect(isAbortReason("nonsense")).toBe(false);
    expect(isAbortReason(42)).toBe(false);
  });

  it("abortLogFields formats consistent diagnostics", () => {
    const line = abortLogFields("candidate_timeout", {
      runId: "r1",
      sessionId: "s1",
      origin: "model-fallback",
    });
    expect(line).toBe("reason=candidate_timeout origin=model-fallback runId=r1 sessionId=s1");
  });
});
