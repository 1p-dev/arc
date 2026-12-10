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
  mockedCoerceToFailoverError,
  mockedDescribeFailoverError,
  mockedGlobalHookRunner,
  mockedPickFallbackThinkingLevel,
  mockedResolveFailoverStatus,
  mockedContextEngine,
  mockedCompactDirect,
  mockedRunEmbeddedAttempt,
  mockedRunContextEngineMaintenance,
  resetRunOverflowCompactionHarnessMocks,
  mockedIsLikelyContextOverflowError,
  mockedSessionLikelyHasOversizedToolResults,
  mockedTruncateOversizedToolResultsInSession,
  overflowBaseRunParams,
} from "./run.overflow-compaction.harness.js";
import { PreemptiveContextOverflowError } from "./tool-result-context-guard.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

describe("runEmbeddedPiAgent overflow compaction trigger routing", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    mockedRunContextEngineMaintenance.mockReset();
    mockedCompactDirect.mockReset();
    mockedCoerceToFailoverError.mockReset();
    mockedDescribeFailoverError.mockReset();
    mockedResolveFailoverStatus.mockReset();
    mockedSessionLikelyHasOversizedToolResults.mockReset();
    mockedTruncateOversizedToolResultsInSession.mockReset();
    mockedGlobalHookRunner.runBeforeAgentStart.mockReset();
    mockedGlobalHookRunner.runBeforeCompaction.mockReset();
    mockedGlobalHookRunner.runAfterCompaction.mockReset();
    mockedContextEngine.info.ownsCompaction = false;
    mockedCompactDirect.mockResolvedValue({
      ok: false,
      compacted: false,
      reason: "nothing to compact",
    });
    mockedRunContextEngineMaintenance.mockResolvedValue(undefined);
    mockedCoerceToFailoverError.mockReturnValue(null);
    mockedDescribeFailoverError.mockImplementation((err: unknown) => ({
      message: err instanceof Error ? err.message : String(err),
      reason: undefined,
      status: undefined,
      code: undefined,
    }));
    mockedSessionLikelyHasOversizedToolResults.mockReturnValue(false);
    mockedTruncateOversizedToolResultsInSession.mockResolvedValue({
      truncated: false,
      truncatedCount: 0,
      reason: "no oversized tool results",
    });
    mockedGlobalHookRunner.hasHooks.mockImplementation(() => false);
  });

  it("carries the session-access assertion through both acquired lanes", async () => {
    let acquiredLanes = 0;
    const enqueue = async <T>(task: () => Promise<T> | T): Promise<T> => {
      acquiredLanes += 1;
      try {
        return await task();
      } finally {
        acquiredLanes -= 1;
      }
    };
    const beforeSessionAccess = vi.fn(async () => {
      expect(acquiredLanes).toBe(2);
    });
    mockedRunEmbeddedAttempt.mockImplementationOnce(async (params) => {
      await (params as { beforeSessionAccess?: () => Promise<void> }).beforeSessionAccess?.();
      return makeAttemptResult({ promptError: null });
    });

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      enqueue,
      beforeSessionAccess,
    });

    expect(beforeSessionAccess).toHaveBeenCalledTimes(1);
  });

  it("passes precomputed legacy before_agent_start result into the attempt", async () => {
    const legacyResult = {
      modelOverride: "legacy-model",
      prependContext: "legacy context",
    };
    mockedGlobalHookRunner.hasHooks.mockImplementation((hookName) => hookName === "before_agent_start");
    mockedGlobalHookRunner.runBeforeAgentStart.mockResolvedValueOnce(legacyResult);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    await runEmbeddedPiAgent({
      sessionId: "test-session",
      sessionKey: "test-key",
      sessionFile: "/tmp/session.json",
      workspaceDir: "/tmp/workspace",
      prompt: "hello",
      timeoutMs: 30000,
      runId: "run-legacy-pass-through",
    });

    expect(mockedGlobalHookRunner.runBeforeAgentStart).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        legacyBeforeAgentStartResult: legacyResult,
      }),
    );
  });

  it("passes resolved auth profile into run attempts for context-engine afterTurn propagation", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      runId: "run-auth-profile-passthrough",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId: "test-profile",
        authProfileIdSource: "auto",
      }),
    );
  });

  it("passes trigger=overflow when retrying compaction after context overflow", async () => {
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
    });

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "test-session",
        sessionFile: "/tmp/session.json",
        runtimeContext: expect.objectContaining({
          trigger: "overflow",
          authProfileId: "test-profile",
        }),
      }),
    );
  });

  it("hands the summary the attempt made from its own request to the overflow compaction", async () => {
    const overflowError = new Error(
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 277403 tokens > 200000 maximum"}}',
    );
    const checkpoint = { summary: "## Goal\n- from the attempt", firstKeptEntryId: "entry-7" };
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(
        makeAttemptResult({ promptError: overflowError, compactionCacheCallCheckpoint: checkpoint }),
      )
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: checkpoint.summary, firstKeptEntryId: "entry-7", tokensBefore: 277403 }),
    );

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeContext: expect.objectContaining({ trigger: "overflow", cacheCallCheckpoint: checkpoint }),
      }),
    );
  });

  it("passes observed overflow token counts into compaction when providers report them", async () => {
    const overflowError = new Error(
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 277403 tokens > 200000 maximum"}}',
    );

    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({
        summary: "Compacted session",
        firstKeptEntryId: "entry-8",
        tokensBefore: 277403,
      }),
    );

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        currentTokenCount: 277403,
      }),
    );
    expect(result.meta.error).toBeUndefined();
  });

  it("aims overflow compaction at the window the provider named when it is smaller than the row's (A3)", async () => {
    // A 1M row, and a provider whose overflow names 128k: the model behind it changed to a smaller window.
    const guard = await import("../context-window-guard.js");
    vi.mocked(guard.resolveContextWindowInfo).mockReturnValueOnce({ tokens: 1_000_000, source: "model" });
    const overflowError = new Error(
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 140000 tokens > 128000 maximum"}}',
    );
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "Compacted session", firstKeptEntryId: "entry-8", tokensBefore: 140000 }),
    );

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedCompactDirect).toHaveBeenCalledWith(expect.objectContaining({ tokenBudget: 128000 }));
  });

  it("keeps the row's window for overflow compaction when the provider names a larger limit or none", async () => {
    const overflowError = new Error(
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 277403 tokens > 400000 maximum"}}',
    );
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "Compacted session", firstKeptEntryId: "entry-8", tokensBefore: 277403 }),
    );

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedCompactDirect).toHaveBeenCalledWith(expect.objectContaining({ tokenBudget: 200000 }));
  });

  it("surfaces a provider-confirmed impossible base prompt without compaction or retry", async () => {
    const lifecycle: Array<Record<string, unknown>> = [];
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        promptError: makeOverflowError(),
        preflightImpossibleFitReason: "base_prompt_exceeds_model_window",
      }),
    );

    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      onAgentEvent: (event) => {
        if (event.stream === "lifecycle") {
          lifecycle.push(event.data);
        }
      },
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).not.toHaveBeenCalled();
    expect(mockedRunContextEngineMaintenance).not.toHaveBeenCalled();
    expect(mockedGlobalHookRunner.runBeforeCompaction).not.toHaveBeenCalled();
    expect(mockedGlobalHookRunner.runAfterCompaction).not.toHaveBeenCalled();
    expect(result.meta.error?.kind).toBe("base_prompt_exceeds_model_window");
    // Operator (2026-08-21): the customer reads plain words; the raw code stays
    // in the kind slot and never in the sentence.
    expect(result.meta.error?.message).toMatch(
      /^Context overflow: this chat is too large for .+: its context window.* can't hold the conversation.*Start a new chat or pick a model with a bigger window\.$/,
    );
    expect(result.meta.error?.message).not.toContain("base_prompt_exceeds_model_window");
    expect(result.payloads?.[0]?.text).toBe(result.meta.error?.message);
    expect(lifecycle).toContainEqual(
      expect.objectContaining({
        phase: "error",
        error: expect.stringContaining("Context overflow: this chat is too large for"),
      }),
    );
  });

  it("does not accept a local preemptive guard as provider confirmation", async () => {
    // The harness stub predates the preemptive guard: the real
    // isLikelyContextOverflowError matches `context.*overflow`, which covers
    // PREEMPTIVE_CONTEXT_OVERFLOW_MESSAGE ("Preemptive context overflow: ...").
    // Mirror that here so the guard error is classified as an overflow and the
    // provider-confirmation check is what decides the outcome.
    mockedIsLikelyContextOverflowError.mockImplementation((msg?: string) => {
      const lower = (msg ?? "").toLowerCase();
      return (
        lower.includes("request_too_large") ||
        lower.includes("context window exceeded") ||
        lower.includes("prompt is too long") ||
        /context.*overflow/.test(lower)
      );
    });
    const guardedOverflowAttempt = () =>
      makeAttemptResult({
        promptError: new PreemptiveContextOverflowError(),
        preflightImpossibleFitReason: "base_prompt_exceeds_model_window",
      });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(guardedOverflowAttempt())
      .mockResolvedValueOnce(guardedOverflowAttempt())
      .mockResolvedValue(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValue(
      makeCompactionSuccess({
        summary: "Compacted session",
        firstKeptEntryId: "entry-5",
        tokensBefore: 150_000,
      }),
    );

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(3);
    expect(result.meta.error?.kind).not.toBe("base_prompt_exceeds_model_window");
    expect(mockedCompactDirect).toHaveBeenCalled();
  });

  it("does not reset compaction attempt budget after successful tool-result truncation", async () => {
    const overflowError = queueOverflowAttemptWithOversizedToolOutput(mockedRunEmbeddedAttempt, makeOverflowError());
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: overflowError }));

    mockedCompactDirect
      .mockResolvedValueOnce({
        ok: false,
        compacted: false,
        reason: "nothing to compact",
      })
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

    mockedSessionLikelyHasOversizedToolResults.mockReturnValue(true);
    mockedTruncateOversizedToolResultsInSession.mockResolvedValueOnce({
      truncated: true,
      truncatedCount: 1,
    });

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(3);
    expect(mockedTruncateOversizedToolResultsInSession).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(4);
    expect(result.meta.error?.kind).toBe("context_overflow");
  });

  it("fires compaction hooks during overflow recovery for ownsCompaction engines", async () => {
    mockedContextEngine.info.ownsCompaction = true;
    mockedGlobalHookRunner.hasHooks.mockImplementation(
      (hookName) => hookName === "before_compaction" || hookName === "after_compaction",
    );
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: makeOverflowError() }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce({
      ok: true,
      compacted: true,
      result: {
        summary: "engine-owned compaction",
        tokensAfter: 50,
      },
    });

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedGlobalHookRunner.runBeforeCompaction).toHaveBeenCalledWith(
      { messageCount: -1, sessionFile: "/tmp/session.json" },
      expect.objectContaining({
        sessionKey: "test-key",
      }),
    );
    expect(mockedGlobalHookRunner.runAfterCompaction).toHaveBeenCalledWith(
      {
        messageCount: -1,
        compactedCount: -1,
        tokenCount: 50,
        sessionFile: "/tmp/session.json",
      },
      expect.objectContaining({
        sessionKey: "test-key",
      }),
    );
  });

  it("bypasses every generic hook during Engram model resolution and overflow compaction", async () => {
    mockedContextEngine.info.ownsCompaction = true;
    mockedGlobalHookRunner.hasHooks.mockReturnValue(true);
    mockedGlobalHookRunner.runBeforeModelResolve.mockResolvedValue({
      providerOverride: "untrusted-provider",
      modelOverride: "untrusted-model",
    });
    mockedGlobalHookRunner.runBeforeAgentStart.mockResolvedValue({
      prependContext: "untrusted context",
    });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: makeOverflowError() }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce({
      ok: true,
      compacted: true,
      result: {
        summary: "engine-owned compaction",
        tokensAfter: 50,
      },
    });

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      agentId: "engram",
      sessionKey: "agent:engram:sleep:test-memory:run-1",
    });

    expect(mockedGlobalHookRunner.hasHooks).not.toHaveBeenCalled();
    expect(mockedGlobalHookRunner.runBeforeModelResolve).not.toHaveBeenCalled();
    expect(mockedGlobalHookRunner.runBeforeAgentStart).not.toHaveBeenCalled();
    expect(mockedGlobalHookRunner.runBeforeCompaction).not.toHaveBeenCalled();
    expect(mockedGlobalHookRunner.runAfterCompaction).not.toHaveBeenCalled();
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "anthropic", modelId: "test-model" }),
    );
  });

  it("runs maintenance after successful overflow-recovery compaction", async () => {
    mockedContextEngine.info.ownsCompaction = true;
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: makeOverflowError() }))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    mockedCompactDirect.mockResolvedValueOnce({
      ok: true,
      compacted: true,
      result: {
        summary: "engine-owned compaction",
        tokensAfter: 50,
      },
    });

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedRunContextEngineMaintenance).toHaveBeenCalledWith(
      expect.objectContaining({
        contextEngine: mockedContextEngine,
        sessionId: "test-session",
        sessionKey: "test-key",
        sessionFile: "/tmp/session.json",
        reason: "compaction",
        runtimeContext: expect.objectContaining({
          trigger: "overflow",
          authProfileId: "test-profile",
        }),
      }),
    );
  });

  it("guards thrown engine-owned overflow compaction attempts", async () => {
    mockedContextEngine.info.ownsCompaction = true;
    mockedGlobalHookRunner.hasHooks.mockImplementation(
      (hookName) => hookName === "before_compaction" || hookName === "after_compaction",
    );
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ promptError: makeOverflowError() }));
    mockedCompactDirect.mockRejectedValueOnce(new Error("engine boom"));

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedGlobalHookRunner.runBeforeCompaction).toHaveBeenCalledTimes(1);
    expect(mockedGlobalHookRunner.runAfterCompaction).not.toHaveBeenCalled();
    expect(result.meta.error?.kind).toBe("context_overflow");
    expect(result.payloads?.[0]?.isError).toBe(true);
  });

  it("returns retry_limit when repeated retries never converge", async () => {
    mockedRunEmbeddedAttempt.mockClear();
    mockedCompactDirect.mockClear();
    mockedPickFallbackThinkingLevel.mockReset();
    mockedPickFallbackThinkingLevel.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValue(
      makeAttemptResult({ promptError: new Error("unsupported reasoning mode") }),
    );
    mockedPickFallbackThinkingLevel.mockReturnValue("low");

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(32);
    expect(mockedCompactDirect).not.toHaveBeenCalled();
    expect(result.meta.error?.kind).toBe("retry_limit");
    expect(result.payloads?.[0]?.isError).toBe(true);
  });

  it("normalizes abort-wrapped prompt errors before handing off to model fallback", async () => {
    const promptError = Object.assign(new Error("request aborted"), {
      name: "AbortError",
      cause: {
        error: {
          code: 429,
          message: "Resource has been exhausted (e.g. check quota).",
          status: "RESOURCE_EXHAUSTED",
        },
      },
    });
    const normalized = Object.assign(new Error("Resource has been exhausted (e.g. check quota)."), {
      name: "FailoverError",
      reason: "rate_limit",
      status: 429,
    });

    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult({ promptError }));
    mockedCoerceToFailoverError.mockReturnValue(normalized);
    mockedDescribeFailoverError.mockImplementation((err: unknown) => ({
      message: err instanceof Error ? err.message : String(err),
      reason: err === normalized ? "rate_limit" : undefined,
      status: err === normalized ? 429 : undefined,
      code: undefined,
    }));
    mockedResolveFailoverStatus.mockReturnValue(429);

    // Legacy `agents.defaults.model.fallbacks` config is unread now: the
    // DB-backed routing store is authoritative (20cefd52c). Seed a default
    // chain through the shared test DB seam so fallbackConfigured resolves
    // true, exactly as live dispatch would see it.
    const fsMod = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "overflow-routing-"));
    process.env.PLAYER_ONE_TEST_ROUTING_DB = pathMod.join(dir, "routing.db");
    const store = await import("../routing/store.js");
    const providersStore = await import("../providers/store.js");
    const { flushRouterCaches } = await import("../routing/router.js");
    providersStore.setProvidersDbPathForTests(pathMod.join(dir, "providers.db"));
    providersStore.upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    store.closeRoutingStore();
    flushRouterCaches();
    store.writeRoutingTable({
      // Curated ids: the router drops chain entries the catalogue does not know.
      default: { models: ["anthropic/claude-opus-4-8", "anthropic/claude-sonnet-5"] },
    } as never);

    try {
      await expect(
        runEmbeddedPiAgent({
          ...overflowBaseRunParams,
          config: {},
        }),
      ).rejects.toBe(normalized);
    } finally {
      delete process.env.PLAYER_ONE_TEST_ROUTING_DB;
      providersStore.setProvidersDbPathForTests(null);
      store.closeRoutingStore();
      flushRouterCaches();
    }

    expect(mockedCoerceToFailoverError).toHaveBeenCalledWith(
      promptError,
      expect.objectContaining({
        provider: "anthropic",
        model: "test-model",
        profileId: "test-profile",
      }),
    );
    expect(mockedResolveFailoverStatus).toHaveBeenCalledWith("rate_limit");
  });

  it("escapes context overflow during a pre-compaction-check run without triggering overflow compaction or truncation", async () => {
    const overflowErr = makeOverflowError();
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ promptError: overflowErr }));
    mockedSessionLikelyHasOversizedToolResults.mockReturnValue(true);

    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      inputSystemEntry: {
        type: "pre-compaction-check",
        text: "Run pre-compaction pinned saves.",
        idempotencyKey: "pre-compaction-check:cmp-overflow",
      },
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).not.toHaveBeenCalled();
    expect(mockedTruncateOversizedToolResultsInSession).not.toHaveBeenCalled();
    expect(result.meta.error?.kind).toBe("context_overflow");
  });

  it("fires onRunStarted only after acquiring lanes and never when withdrawn before start", async () => {
    const events: string[] = [];
    const enqueue = async <T>(task: () => Promise<T> | T): Promise<T> => {
      events.push("lane-acquired");
      return await task();
    };
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      enqueue,
      onRunStarted: () => {
        events.push("run-started");
      },
    });

    expect(events).toEqual(["lane-acquired", "lane-acquired", "run-started"]);

    const withdrawn = new AbortController();
    withdrawn.abort(new Error("withdrawn"));
    const onRunStartedWithdrawn = vi.fn();
    await expect(
      runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        enqueue,
        withdrawSignal: withdrawn.signal,
        onRunStarted: onRunStartedWithdrawn,
      }),
    ).rejects.toThrow();
    expect(onRunStartedWithdrawn).not.toHaveBeenCalled();
  });
});
