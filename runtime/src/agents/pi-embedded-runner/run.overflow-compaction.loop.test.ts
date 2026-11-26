import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeAttemptResult,
  makeCompactionSuccess,
  makeOverflowError,
  mockOverflowRetrySuccess,
  queueOverflowAttemptWithOversizedToolOutput,
} from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedContextEngine,
  mockedCompactDirect,
  mockedEnqueueCommandInLane,
  mockedIsCompactionFailureError,
  mockedIsLikelyContextOverflowError,
  mockedLog,
  mockedPickFallbackThinkingLevel,
  mockedRunEmbeddedAttempt,
  mockedSessionLikelyHasOversizedToolResults,
  mockedTruncateOversizedToolResultsInSession,
  overflowBaseRunParams as baseParams,
} from "./run.overflow-compaction.harness.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

type AttemptParamsWithAgentEvent = {
  onAgentEvent?: (event: { stream: string; data: Record<string, unknown> }) => void;
};

function emitAttemptLifecycle(params: unknown, data: Record<string, unknown>): void {
  (params as AttemptParamsWithAgentEvent).onAgentEvent?.({ stream: "lifecycle", data });
}

describe("overflow compaction in run loop", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    mockedEnqueueCommandInLane.mockReset();
    mockedEnqueueCommandInLane.mockImplementation((_lane, task) => task());
    mockedCompactDirect.mockReset();
    mockedSessionLikelyHasOversizedToolResults.mockReset();
    mockedTruncateOversizedToolResultsInSession.mockReset();
    mockedContextEngine.info.ownsCompaction = false;
    mockedLog.debug.mockReset();
    mockedLog.info.mockReset();
    mockedLog.warn.mockReset();
    mockedLog.error.mockReset();
    mockedLog.isEnabled.mockReset();
    mockedLog.isEnabled.mockReturnValue(false);
    mockedIsCompactionFailureError.mockImplementation((msg?: string) => {
      if (!msg) {
        return false;
      }
      const lower = msg.toLowerCase();
      return lower.includes("request_too_large") && lower.includes("summarization failed");
    });
    mockedIsLikelyContextOverflowError.mockImplementation((msg?: string) => {
      if (!msg) {
        return false;
      }
      const lower = msg.toLowerCase();
      return (
        lower.includes("request_too_large") ||
        lower.includes("request size exceeds") ||
        lower.includes("context window exceeded") ||
        lower.includes("prompt too large")
      );
    });
    mockedCompactDirect.mockResolvedValue({
      ok: false,
      compacted: false,
      reason: "nothing to compact",
    });
    mockedSessionLikelyHasOversizedToolResults.mockReturnValue(false);
    mockedTruncateOversizedToolResultsInSession.mockResolvedValue({
      truncated: false,
      truncatedCount: 0,
      reason: "no oversized tool results",
    });
  });

  it("retries after successful compaction on context overflow promptError", async () => {
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
    });

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeContext: expect.objectContaining({ authProfileId: "test-profile" }),
      }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(mockedLog.warn).toHaveBeenCalledWith(
      expect.stringContaining("context overflow detected (attempt 1/3); attempting auto-compaction"),
    );
    expect(mockedLog.info).toHaveBeenCalledWith(expect.stringContaining("auto-compaction succeeded"));
    // Should not be an error result
    expect(result.meta.error).toBeUndefined();
  });

  it("retries after successful compaction on likely-overflow promptError variants", async () => {
    const overflowHintError = new Error("Context window exceeded: requested 12000 tokens");

    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowHintError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({
        summary: "Compacted session",
        firstKeptEntryId: "entry-6",
        tokensBefore: 140000,
      }),
    );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(mockedLog.warn).toHaveBeenCalledWith(expect.stringContaining("source=promptError"));
    expect(result.meta.error).toBeUndefined();
  });

  it("returns error if compaction fails", async () => {
    const overflowError = makeOverflowError();
    const runId = "run-resolved-terminal-error";
    const callbackEvents: Array<Record<string, unknown>> = [];
    const globalEvents: Array<Record<string, unknown>> = [];
    const { onAgentEvent } = await import("../../infra/agent-events.js");
    const stop = onAgentEvent((event) => {
      if (event.runId === runId && event.stream === "lifecycle") {
        globalEvents.push(event.data);
      }
    });

    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult({ promptError: overflowError }));

    mockedCompactDirect.mockResolvedValueOnce({
      ok: false,
      compacted: false,
      reason: "nothing to compact",
    });

    const result = await (async () => {
      try {
        return await runEmbeddedPiAgent({
          ...baseParams,
          runId,
          onAgentEvent: (event) => callbackEvents.push(event.data),
        });
      } finally {
        stop();
      }
    })();

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.error?.kind).toBe("context_overflow");
    expect(result.payloads?.[0]?.isError).toBe(true);
    expect(mockedLog.warn).toHaveBeenCalledWith(expect.stringContaining("auto-compaction failed"));
    expect(callbackEvents).toEqual([
      expect.objectContaining({
        phase: "error",
        error: result.payloads?.[0]?.text,
      }),
    ]);
    expect(globalEvents).toEqual([
      expect.objectContaining({
        phase: "error",
        error: result.payloads?.[0]?.text,
        endedAt: expect.any(Number),
      }),
    ]);
  });

  it("falls back to tool-result truncation and retries when oversized results are detected", async () => {
    queueOverflowAttemptWithOversizedToolOutput(mockedRunEmbeddedAttempt, makeOverflowError());
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    mockedCompactDirect.mockResolvedValueOnce({
      ok: false,
      compacted: false,
      reason: "nothing to compact",
    });
    mockedSessionLikelyHasOversizedToolResults.mockReturnValue(true);
    mockedTruncateOversizedToolResultsInSession.mockResolvedValueOnce({
      truncated: true,
      truncatedCount: 1,
    });

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedSessionLikelyHasOversizedToolResults).toHaveBeenCalledWith(
      expect.objectContaining({ contextWindowTokens: 200000 }),
    );
    expect(mockedTruncateOversizedToolResultsInSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionFile: "/tmp/session.json" }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(mockedLog.info).toHaveBeenCalledWith(expect.stringContaining("Truncated 1 tool result(s)"));
    expect(result.meta.error).toBeUndefined();
  });

  it("retries compaction up to 3 times before giving up", async () => {
    const overflowError = makeOverflowError();

    // 4 overflow errors: 3 compaction retries + final failure
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }));

    mockedCompactDirect
      .mockResolvedValueOnce(
        makeCompactionSuccess({
          summary: "Compacted 1",
          firstKeptEntryId: "entry-3",
          tokensBefore: 180000,
        }),
      )
      .mockResolvedValueOnce(
        makeCompactionSuccess({
          summary: "Compacted 2",
          firstKeptEntryId: "entry-5",
          tokensBefore: 160000,
        }),
      )
      .mockResolvedValueOnce(
        makeCompactionSuccess({
          summary: "Compacted 3",
          firstKeptEntryId: "entry-7",
          tokensBefore: 140000,
        }),
      );

    const result = await runEmbeddedPiAgent(baseParams);

    // Compaction attempted 3 times (max)
    expect(mockedCompactDirect).toHaveBeenCalledTimes(3);
    // 4 attempts: 3 overflow+compact+retry cycles + final overflow → error
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(4);
    expect(result.meta.error?.kind).toBe("context_overflow");
    expect(result.payloads?.[0]?.isError).toBe(true);
  });

  it("succeeds after second compaction attempt", async () => {
    const overflowError = makeOverflowError();

    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    mockedCompactDirect
      .mockResolvedValueOnce(
        makeCompactionSuccess({
          summary: "Compacted 1",
          firstKeptEntryId: "entry-3",
          tokensBefore: 180000,
        }),
      )
      .mockResolvedValueOnce(
        makeCompactionSuccess({
          summary: "Compacted 2",
          firstKeptEntryId: "entry-5",
          tokensBefore: 160000,
        }),
      );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(2);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(3);
    expect(result.meta.error).toBeUndefined();
  });

  it("does not attempt compaction for compaction_failure errors", async () => {
    const compactionFailureError = new Error(
      "request_too_large: summarization failed - Request size exceeds model context window",
    );

    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult({ promptError: compactionFailureError }));

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).not.toHaveBeenCalled();
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.error?.kind).toBe("compaction_failure");
  });

  it("retries after successful compaction on assistant context overflow errors", async () => {
    const lifecycle: Array<Record<string, unknown>> = [];
    mockedRunEmbeddedAttempt
      .mockImplementationOnce(async (params) => {
        emitAttemptLifecycle(params, {
          phase: "attempt_error",
          error: "Context window exceeded.",
        });
        return makeAttemptResult({
          promptError: null,
          lastAssistant: {
            stopReason: "error",
            errorMessage: "request_too_large: Request size exceeds model context window",
          } as EmbeddedRunAttemptResult["lastAssistant"],
        });
      })
      .mockImplementationOnce(async (params) => {
        emitAttemptLifecycle(params, { phase: "end" });
        return makeAttemptResult({ promptError: null });
      });

    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({
        summary: "Compacted session",
        firstKeptEntryId: "entry-5",
        tokensBefore: 150000,
      }),
    );

    const result = await runEmbeddedPiAgent({
      ...baseParams,
      onAgentEvent: (event) => lifecycle.push(event.data),
    });

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(mockedLog.warn).toHaveBeenCalledWith(expect.stringContaining("source=assistantError"));
    expect(result.meta.error).toBeUndefined();
    expect(lifecycle).toEqual([{ phase: "attempt_error", error: "Context window exceeded." }, { phase: "end" }]);
  });

  // A long chat keeps its answered images until compaction (A-1126). Once a request carries more than 20, Anthropic
  // refuses it with this 400. The run must compact and go on, read by the real classifier, never fail every turn.
  it("compacts and goes on when the request carries too many images", async () => {
    const real = await vi.importActual<typeof import("../pi-embedded-helpers.js")>("../pi-embedded-helpers.js");
    mockedIsLikelyContextOverflowError.mockImplementation((msg?: string) => real.isLikelyContextOverflowError(msg));
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(
        makeAttemptResult({
          promptError: null,
          lastAssistant: {
            stopReason: "error",
            errorMessage:
              '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.84.content.1.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels"}}',
          } as EmbeddedRunAttemptResult["lastAssistant"],
        }),
      )
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "Compacted session", firstKeptEntryId: "entry-5", tokensBefore: 150000 }),
    );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeContext: expect.objectContaining({ trigger: "overflow" }) }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.meta.error).toBeUndefined();
  });

  it("keeps a thinking downgrade attempt error non-terminal", async () => {
    const lifecycle: Array<Record<string, unknown>> = [];
    mockedPickFallbackThinkingLevel.mockReturnValueOnce("low").mockReturnValue(null);
    mockedRunEmbeddedAttempt
      .mockImplementationOnce(async (params) => {
        emitAttemptLifecycle(params, {
          phase: "attempt_error",
          error: "Thinking level unsupported.",
        });
        return makeAttemptResult({
          lastAssistant: {
            stopReason: "error",
            errorMessage: "thinking level is not supported",
          } as EmbeddedRunAttemptResult["lastAssistant"],
        });
      })
      .mockImplementationOnce(async (params) => {
        emitAttemptLifecycle(params, { phase: "end" });
        return makeAttemptResult({ promptError: null });
      });

    const result = await runEmbeddedPiAgent({
      ...baseParams,
      onAgentEvent: (event) => lifecycle.push(event.data),
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.meta.error).toBeUndefined();
    expect(lifecycle).toEqual([{ phase: "attempt_error", error: "Thinking level unsupported." }, { phase: "end" }]);
  });

  it("terminalises a resolved no-fallback assistant error at the run boundary", async () => {
    const lifecycle: Array<Record<string, unknown>> = [];
    mockedRunEmbeddedAttempt.mockImplementationOnce(async (params) => {
      emitAttemptLifecycle(params, {
        phase: "attempt_error",
        error: "Provider request failed.",
      });
      return makeAttemptResult({
        assistantTexts: [],
        lastAssistant: {
          stopReason: "error",
          errorMessage: "provider request failed",
        } as EmbeddedRunAttemptResult["lastAssistant"],
      });
    });

    const result = await runEmbeddedPiAgent({
      ...baseParams,
      onAgentEvent: (event) => lifecycle.push(event.data),
    });

    expect(result.meta.stopReason).toBe("error");
    expect(lifecycle).toEqual([
      { phase: "attempt_error", error: "Provider request failed." },
      { phase: "error", error: "Provider request failed." },
    ]);
  });

  it("terminalises a resolved run before the session lane starts the next run", async () => {
    const order: string[] = [];
    const laneTails = new Map<string, Promise<unknown>>();
    mockedEnqueueCommandInLane.mockImplementation((lane, task) => {
      const previous = laneTails.get(lane) ?? Promise.resolve();
      const queued = previous.then(task);
      laneTails.set(
        lane,
        queued.then(
          () => undefined,
          () => undefined,
        ),
      );
      return queued;
    });
    mockedRunEmbeddedAttempt
      .mockImplementationOnce(async () => {
        order.push("first_attempt");
        return makeAttemptResult({
          assistantTexts: [],
          lastAssistant: {
            stopReason: "error",
            errorMessage: "provider request failed",
          } as EmbeddedRunAttemptResult["lastAssistant"],
        });
      })
      .mockImplementationOnce(async () => {
        order.push("second_attempt");
        return makeAttemptResult({ promptError: null });
      });

    const firstRun = runEmbeddedPiAgent({
      ...baseParams,
      runId: "run-first",
      onAgentEvent: (event) => {
        if (event.stream === "lifecycle" && event.data.phase === "error") {
          order.push("first_terminal");
        }
      },
    });
    const secondRun = runEmbeddedPiAgent({
      ...baseParams,
      runId: "run-second",
    });

    await Promise.all([firstRun, secondRun]);

    expect(order).toEqual(["first_attempt", "first_terminal", "second_attempt"]);
  });

  it("does not treat stale assistant overflow as current-attempt overflow when promptError is non-overflow", async () => {
    const lifecycle: Array<Record<string, unknown>> = [];
    mockedRunEmbeddedAttempt.mockResolvedValue(
      makeAttemptResult({
        promptError: new Error("transport disconnected"),
        lastAssistant: {
          stopReason: "error",
          errorMessage: "request_too_large: Request size exceeds model context window",
        } as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    );

    await expect(
      runEmbeddedPiAgent({
        ...baseParams,
        onAgentEvent: (event) => lifecycle.push(event.data),
      }),
    ).rejects.toThrow("transport disconnected");

    expect(mockedCompactDirect).not.toHaveBeenCalled();
    expect(mockedLog.warn).not.toHaveBeenCalledWith(expect.stringContaining("source=assistantError"));
    expect(lifecycle).toEqual([]);
  });

  it("returns an explicit timeout payload when the run times out before producing any reply", async () => {
    const lifecycle: Array<Record<string, unknown>> = [];
    mockedRunEmbeddedAttempt.mockResolvedValue(
      makeAttemptResult({
        aborted: true,
        timedOut: true,
        abortReason: "request_timeout",
        timedOutDuringCompaction: false,
        assistantTexts: [],
      }),
    );

    const result = await runEmbeddedPiAgent({
      ...baseParams,
      onAgentEvent: (event) => lifecycle.push(event.data),
    });

    expect(result.payloads?.[0]?.isError).toBe(true);
    expect(result.payloads?.[0]?.text).toContain("timed out");
    expect(lifecycle).toEqual([
      {
        phase: "end",
        aborted: true,
        stopReason: "timeout",
        abortReason: "request_timeout",
      },
    ]);
  });

  it("leaves a deferred candidate timeout non-terminal for model fallback", async () => {
    const lifecycle: Array<Record<string, unknown>> = [];
    mockedRunEmbeddedAttempt.mockImplementationOnce(async (params) => {
      emitAttemptLifecycle(params, {
        phase: "attempt_timeout",
        aborted: true,
        stopReason: "timeout",
        abortReason: "candidate_timeout",
      });
      return makeAttemptResult({
        aborted: true,
        timedOut: true,
        abortReason: "candidate_timeout",
        timedOutDuringCompaction: false,
        assistantTexts: [],
      });
    });

    const result = await runEmbeddedPiAgent({
      ...baseParams,
      deferAttemptTimeoutLifecycle: true,
      onAgentEvent: (event) => lifecycle.push(event.data),
    });

    expect(result.meta).toMatchObject({
      stopReason: "timeout",
      abortReason: "candidate_timeout",
    });
    expect(lifecycle).toEqual([
      {
        phase: "attempt_timeout",
        aborted: true,
        stopReason: "timeout",
        abortReason: "candidate_timeout",
      },
    ]);
  });

  it("preserves the controlled sessions_yield reason through the run outcome", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        aborted: true,
        abortReason: "sessions_yield",
        yieldDetected: true,
        assistantTexts: [],
      }),
    );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(result.meta).toMatchObject({
      aborted: true,
      abortReason: "sessions_yield",
      stopReason: "end_turn",
    });
  });

  it("sets promptTokens from the latest model call usage, not accumulated attempt usage", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(
      makeAttemptResult({
        attemptUsage: {
          input: 4_000,
          cacheRead: 120_000,
          cacheWrite: 0,
          total: 124_000,
        },
        lastAssistant: {
          stopReason: "end_turn",
          usage: {
            input: 900,
            cacheRead: 1_100,
            cacheWrite: 0,
            total: 2_000,
          },
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(result.meta.agentMeta?.usage?.input).toBe(4_000);
    expect(result.meta.agentMeta?.promptTokens).toBe(2_000);
  });
});
