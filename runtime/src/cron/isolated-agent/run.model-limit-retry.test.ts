import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { createModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { createIsolatedRegressionJob, noopLogger, writeCronJobs } from "../service.issue-regressions.test-helpers.js";
import { createCronServiceState } from "../service/state.js";
import { onTimer } from "../service/timer.js";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const LIMIT_TEXT = "All models failed (1): anthropic/claude-test: Rate limited (rate_limit)";

function limitFailure() {
  return createModelFallbackFailureError({
    message: LIMIT_TEXT,
    attempts: [{ provider: "anthropic", model: "claude-test", error: "Rate limited", reason: "rate_limit" }],
  });
}

function makeParams() {
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: {
      id: "limit-run",
      name: "Send the report",
      schedule: { kind: "at", at: "2026-12-24T09:00:00.000Z" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "send the report" },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: "send the report",
    sessionKey: "cron:limit-run",
  };
}

describe("runCronIsolatedAgentTurn when every model of the walk is at its limit", () => {
  let previousFastTestEnv: string | undefined;
  let dir = "";

  beforeEach(async () => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    mockRunCronFallbackPassthrough();
    resolveDeliveryTargetMock.mockResolvedValue({ channel: "webchat", to: undefined, accountId: undefined });
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "cron-run-limit-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("keeps the walk's own text and reason as the job's error", async () => {
    runWithModelFallbackMock.mockRejectedValue(limitFailure());
    const lifecycleErrors: Array<Record<string, unknown>> = [];
    const unsubscribe = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data?.phase === "error") {
        lifecycleErrors.push(evt.data);
      }
    });
    try {
      const result = await runCronIsolatedAgentTurn(makeParams());
      expect(result).toMatchObject({ status: "error", errorReason: "rate_limit", ownerFailure: true });
      expect(result.error).toContain(LIMIT_TEXT);
      expect(lifecycleErrors).toHaveLength(1);
      expect(lifecycleErrors[0]?.modelFailure).toBeDefined();
      expect(lifecycleErrors[0]?.rawError).toBe(LIMIT_TEXT);
    } finally {
      unsubscribe();
    }
  });

  it("preserves errorReason on a bare FailoverError", async () => {
    runWithModelFallbackMock.mockRejectedValue(
      new FailoverError('No account on "anthropic" serves model "claude-sonnet-5-6".', {
        reason: "model_unavailable_on_account",
      }),
    );
    const result = await runCronIsolatedAgentTurn(makeParams());
    expect(result).toMatchObject({
      status: "error",
      errorReason: "model_unavailable_on_account",
      ownerFailure: true,
    });
    expect(result.error).toContain('No account on "anthropic" serves model "claude-sonnet-5-6".');
  });

  it("a one-time job that hits a limit is tried again", async () => {
    runWithModelFallbackMock.mockRejectedValue(limitFailure());
    const outcome = await runCronIsolatedAgentTurn(makeParams());

    const scheduledAt = Date.now() - 1_000;
    const storePath = path.join(dir, "jobs.json");
    await writeCronJobs(storePath, [
      createIsolatedRegressionJob({
        id: "oneshot-limit",
        name: "Send the report",
        scheduledAt,
        schedule: { kind: "at", at: new Date(scheduledAt).toISOString() },
        payload: { kind: "agentTurn", message: "send the report" },
        state: { nextRunAtMs: scheduledAt },
      }),
    ]);
    let now = scheduledAt;
    const runIsolatedAgentJob = vi
      .fn()
      .mockResolvedValueOnce({ status: outcome.status, error: outcome.error, errorReason: outcome.errorReason })
      .mockResolvedValueOnce({ status: "ok", summary: "done" });
    const state = createCronServiceState({
      cronEnabled: true,
      storePath,
      log: noopLogger,
      nowMs: () => now,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob,
    });

    await onTimer(state);
    const afterLimit = state.store?.jobs.find((job) => job.id === "oneshot-limit");
    expect(afterLimit?.enabled).toBe(true);
    expect(afterLimit?.state.lastStatus).toBe("error");
    expect(afterLimit?.state.lastErrorReason).toBe("rate_limit");
    expect(afterLimit?.state.nextRunAtMs).toBeGreaterThan(scheduledAt);

    now = (afterLimit?.state.nextRunAtMs ?? now) + 1;
    await onTimer(state);
    expect(runIsolatedAgentJob).toHaveBeenCalledTimes(2);
    expect(state.store?.jobs.find((job) => job.id === "oneshot-limit")?.state.lastStatus).toBe("ok");
  });
});
