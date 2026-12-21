import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coerceToFailoverError, isTimeoutError } from "../../agents/failover-error.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import {
  CANCELLED_TURN_MESSAGE,
  CommandLaneClearedError,
  CommandLaneWithdrawnError,
} from "../../process/command-queue.js";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const CHAT_KEY = "agent:main:aa:43a9ee85-a7f2-4a0b-bb1d-f10007a2db21";
const TIMED_OUT = "cron: job execution timed out";

function makeParams(abortSignal: AbortSignal) {
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: {
      id: "queued-abort",
      name: "Queued abort",
      schedule: { kind: "at", at: "2026-10-16T08:27:30.000Z" },
      sessionTarget: `session:${CHAT_KEY}`,
      payload: { kind: "agentTurn", message: "reply with the ping", timeoutSeconds: 60 },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: "reply with the ping",
    sessionKey: CHAT_KEY,
    abortSignal,
  };
}

/**
 * The 2026-10-16 shakedown, job d75af612: fired into a chat busy with a
 * 23-minute turn, it timed out at 60 s while still queued behind it. When the
 * chat freed, the run started anyway, wrote the job's prompt into the chat,
 * failed all five models as "timed out" and posted "The provider did not
 * respond in time" there. A run withdrawn before it starts is a timed-out
 * job run, not a model failure.
 */
describe("runCronIsolatedAgentTurn run withdrawn while queued", () => {
  let previousFastTestEnv: string | undefined;
  let fallbackError: unknown;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    fallbackError = undefined;
    resolveDeliveryTargetMock.mockResolvedValue({
      channel: "webchat",
      to: undefined,
      accountId: undefined,
      error: undefined,
    });
    // Capture what reaches the model-fallback walk from the first candidate.
    runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
      try {
        const result = await run(provider, model);
        return { result, provider, model, attempts: [] };
      } catch (err) {
        fallbackError = err;
        throw err;
      }
    });
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("arms withdrawal with the job's own abort signal", async () => {
    const job = new AbortController();
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [{ text: "ping" }], meta: {} });

    await runCronIsolatedAgentTurn(makeParams(job.signal));

    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.withdrawSignal).toBe(job.signal);
  });

  it("ends as the job's timeout, stops the fallback walk and says nothing in the chat", async () => {
    const job = new AbortController();
    runEmbeddedPiAgentMock.mockImplementation(async () => {
      // The job's timeout fires while the run waits for the chat's lane, and
      // the lane withdraws it.
      job.abort(TIMED_OUT);
      throw new CommandLaneWithdrawnError(`session:${CHAT_KEY}`);
    });
    const lifecycle: unknown[] = [];
    const stop = onAgentEvent((event) => {
      if (event.stream === "lifecycle") {
        lifecycle.push(event);
      }
    });

    let result: Awaited<ReturnType<typeof runCronIsolatedAgentTurn>>;
    try {
      result = await runCronIsolatedAgentTurn(makeParams(job.signal));
    } finally {
      stop();
    }

    expect(result).toMatchObject({ status: "error", error: TIMED_OUT });
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    // Model fallback rethrows an AbortError that is neither a timeout nor a
    // failover, instead of trying the next model (`shouldRethrowAbort`).
    expect(fallbackError).toMatchObject({ name: "AbortError" });
    expect(isTimeoutError(fallbackError)).toBe(false);
    expect(coerceToFailoverError(fallbackError)).toBeNull();
    // No lifecycle error, so the chat gets no provider-timeout notice.
    expect(lifecycle).toEqual([]);
  });

  it("emits CANCELLED_TURN_MESSAGE on the lifecycle error event when its lane is cleared without job abort", async () => {
    const job = new AbortController();
    runEmbeddedPiAgentMock.mockRejectedValueOnce(
      new Error("lane cleared wrapper", { cause: new CommandLaneClearedError(`session:${CHAT_KEY}`) }),
    );
    const lifecycleErrors: Array<Record<string, unknown>> = [];
    const stop = onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data?.phase === "error") {
        lifecycleErrors.push(event.data);
      }
    });

    try {
      await runCronIsolatedAgentTurn(makeParams(job.signal));
    } finally {
      stop();
    }

    expect(lifecycleErrors).toHaveLength(1);
    expect(lifecycleErrors[0]).toMatchObject({ phase: "error", error: CANCELLED_TURN_MESSAGE });
  });

  it("keeps the error's own message on the lifecycle error event for an unrelated failure", async () => {
    const job = new AbortController();
    const unrelatedMessage = "upstream socket reset";
    runEmbeddedPiAgentMock.mockRejectedValueOnce(new Error(unrelatedMessage));
    const lifecycleErrors: Array<Record<string, unknown>> = [];
    const stop = onAgentEvent((event) => {
      if (event.stream === "lifecycle" && event.data?.phase === "error") {
        lifecycleErrors.push(event.data);
      }
    });

    try {
      await runCronIsolatedAgentTurn(makeParams(job.signal));
    } finally {
      stop();
    }

    expect(lifecycleErrors).toHaveLength(1);
    expect(lifecycleErrors[0]).toMatchObject({ phase: "error", error: unrelatedMessage });
  });
});
