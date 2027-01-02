/**
 * The run-lifecycle registry `agent.wait` and `chat.send` both read.
 *
 * It had no coverage of its own until 2026-09-06, which is part of why the
 * disagreement between it and the gateway dedupe went unnoticed: a terminal
 * `error` is deliberately PARKED for a grace window so a following `start` can
 * cancel a premature one, and nothing pinned what a reader sees during that
 * window.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { ensureAgentRunTracking, readAgentRunTerminalOutcome, waitForAgentJob } from "./agent-job.js";

const GRACE_MS = 15_000;

let seq = 0;
function freshRunId(label: string): string {
  seq += 1;
  return `agent-job-${label}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
}

function lifecycle(runId: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId, stream: "lifecycle", data });
}

describe("agent run lifecycle registry", () => {
  beforeEach(() => {
    ensureAgentRunTracking();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("has no outcome for a run that has not ended", () => {
    const runId = freshRunId("in-flight");
    lifecycle(runId, { phase: "start", startedAt: Date.now() });
    expect(readAgentRunTerminalOutcome(runId)).toBeUndefined();
  });

  it("reports a terminal error immediately, inside its retry grace", () => {
    const runId = freshRunId("error");
    lifecycle(runId, { phase: "start", startedAt: 10 });
    lifecycle(runId, { phase: "error", endedAt: 20, error: 'No API key found for provider "player-one-dev-fake".' });

    const outcome = readAgentRunTerminalOutcome(runId);
    expect(outcome?.status).toBe("error");
    expect(outcome?.error).toContain("player-one-dev-fake");

    // ...and it is still there once the grace has elapsed and the snapshot has
    // moved from the parked map into the cache. A reader must not see the
    // failure blink out of existence at the 15-second mark.
    vi.advanceTimersByTime(GRACE_MS + 1_000);
    expect(readAgentRunTerminalOutcome(runId)?.status).toBe("error");
  });

  it("carries why every model failed from the terminal failure's code (T-1206)", () => {
    const runId = freshRunId("model-failure");
    lifecycle(runId, { phase: "start", startedAt: 10 });
    lifecycle(runId, {
      phase: "error",
      endedAt: 20,
      error: "⚠️ Every configured provider is rate-limited.",
      modelFailure: { reason: "rate_limit", title: "Every configured provider is rate-limited" },
    });
    expect(readAgentRunTerminalOutcome(runId)?.failoverReason).toBe("rate_limit");

    const plain = freshRunId("plain-error");
    lifecycle(plain, { phase: "start", startedAt: 10 });
    lifecycle(plain, { phase: "error", endedAt: 20, error: "boom" });
    expect(readAgentRunTerminalOutcome(plain)?.failoverReason).toBeUndefined();
  });

  it("keeps the code of the error that ended a run, and none on a run that ended well", () => {
    const failed = freshRunId("error-code");
    lifecycle(failed, { phase: "error", endedAt: 20, error: "no free stream", errorCode: "SIDEKICK_STREAM_LIMIT" });
    expect(readAgentRunTerminalOutcome(failed)?.errorCode).toBe("SIDEKICK_STREAM_LIMIT");

    const ended = freshRunId("no-error-code");
    lifecycle(ended, { phase: "end", endedAt: 20, errorCode: "SIDEKICK_STREAM_LIMIT" });
    expect(readAgentRunTerminalOutcome(ended)).not.toHaveProperty("errorCode");
  });

  it("forgets a parked error when the run starts again", () => {
    const runId = freshRunId("retried");
    lifecycle(runId, { phase: "error", endedAt: 20, error: "transient auth failover" });
    expect(readAgentRunTerminalOutcome(runId)?.status).toBe("error");

    lifecycle(runId, { phase: "start", startedAt: 30 });
    expect(readAgentRunTerminalOutcome(runId)).toBeUndefined();

    // The grace passing must not resurrect it either.
    vi.advanceTimersByTime(GRACE_MS + 1_000);
    expect(readAgentRunTerminalOutcome(runId)).toBeUndefined();
  });

  it("prefers a recorded end over a parked error from the same run", () => {
    const runId = freshRunId("recovered");
    lifecycle(runId, { phase: "error", endedAt: 20, error: "attempt failed" });
    lifecycle(runId, { phase: "end", endedAt: 30 });

    expect(readAgentRunTerminalOutcome(runId)?.status).toBe("ok");
    vi.advanceTimersByTime(GRACE_MS + 1_000);
    expect(readAgentRunTerminalOutcome(runId)?.status).toBe("ok");
  });

  it("reads an aborted end as a timeout, not a success, and keeps its abort reason", () => {
    const runId = freshRunId("aborted");
    lifecycle(runId, { phase: "end", endedAt: 30, aborted: true, abortReason: "manager_stop" });
    const outcome = readAgentRunTerminalOutcome(runId);
    expect(outcome?.status).toBe("timeout");
    expect(outcome?.abortReason).toBe("manager_stop");

    const plain = freshRunId("ended-clean");
    lifecycle(plain, { phase: "end", endedAt: 30, abortReason: "manager_stop" });
    expect(readAgentRunTerminalOutcome(plain)).not.toHaveProperty("abortReason");
  });

  it("carries abortReason on aborted end snapshots while keeping timeout status", () => {
    const superseded = freshRunId("superseded");
    lifecycle(superseded, { phase: "end", endedAt: 30, aborted: true, abortReason: "superseded" });
    expect(readAgentRunTerminalOutcome(superseded)).toMatchObject({
      status: "timeout",
      abortReason: "superseded",
    });

    const userStop = freshRunId("user-stop");
    lifecycle(userStop, { phase: "end", endedAt: 30, aborted: true, abortReason: "user_stop" });
    expect(readAgentRunTerminalOutcome(userStop)).toMatchObject({
      status: "timeout",
      abortReason: "user_stop",
    });
  });

  it("keeps runs apart", () => {
    const failed = freshRunId("failed");
    const clean = freshRunId("clean");
    lifecycle(failed, { phase: "error", endedAt: 20, error: "no credential" });
    lifecycle(clean, { phase: "end", endedAt: 20 });

    expect(readAgentRunTerminalOutcome(failed)?.status).toBe("error");
    expect(readAgentRunTerminalOutcome(clean)?.status).toBe("ok");
    expect(readAgentRunTerminalOutcome(freshRunId("never-ran"))).toBeUndefined();
  });

  it("resolves a waiter from a cached end", async () => {
    const runId = freshRunId("waited");
    lifecycle(runId, { phase: "end", endedAt: 40 });
    await expect(waitForAgentJob({ runId, timeoutMs: 1_000 })).resolves.toMatchObject({ status: "ok" });
  });

  it("holds a waiter for the grace window before resolving an error", async () => {
    const runId = freshRunId("waited-error");
    lifecycle(runId, { phase: "error", endedAt: 40, error: "no credential" });

    const pending = waitForAgentJob({ runId, timeoutMs: 60_000 });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1_000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toMatchObject({ status: "error", error: "no credential" });
  });
});
