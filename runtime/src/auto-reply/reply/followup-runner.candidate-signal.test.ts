import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  candidateSignal: undefined as AbortSignal | undefined,
  hasNextCandidate: undefined as true | undefined,
  runEmbeddedPiAgentMock: vi.fn(),
}));

vi.mock("../../agents/model-fallback.js", () => ({
  resolveSessionActiveModelCandidate: (entry: { modelProvider?: string; model?: string } | null | undefined) =>
    entry?.modelProvider && entry.model ? { provider: entry.modelProvider, model: entry.model } : undefined,
  combineModelFallbackAbortSignals: (
    callerSignal: AbortSignal | undefined,
    candidateSignal: AbortSignal | undefined,
  ) => {
    if (!candidateSignal) {
      return callerSignal;
    }
    if (!callerSignal) {
      return candidateSignal;
    }
    return AbortSignal.any([callerSignal, candidateSignal]);
  },
  runWithModelFallback: async (params: {
    provider: string;
    model: string;
    run: (
      provider: string,
      model: string,
      options?: { signal?: AbortSignal; hasNextCandidate?: true },
    ) => Promise<unknown>;
  }) => ({
    result: await params.run(params.provider, params.model, {
      signal: state.candidateSignal,
      hasNextCandidate: state.hasNextCandidate,
    }),
    provider: params.provider,
    model: params.model,
    attempts: [],
  }),
}));

vi.mock("../../agents/pi-embedded.js", () => ({
  abortEmbeddedPiRun: vi.fn(() => false),
  compactEmbeddedPiSession: vi.fn(),
  isEmbeddedPiRunActive: vi.fn(() => false),
  isEmbeddedPiRunStreaming: vi.fn(() => false),
  queueEmbeddedPiMessage: vi.fn(() => false),
  runEmbeddedPiAgent: (params: unknown) => state.runEmbeddedPiAgentMock(params),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
  waitForEmbeddedPiRunEnd: vi.fn(async () => undefined),
}));

vi.mock("./route-reply.js", () => ({
  isRoutableChannel: () => false,
  routeReply: vi.fn(),
}));

describe("follow-up fallback candidate signals", () => {
  beforeEach(() => {
    vi.resetModules();
    state.candidateSignal = undefined;
    state.hasNextCandidate = undefined;
    state.runEmbeddedPiAgentMock.mockReset();
  });

  it("combines the client abort with the fallback candidate timeout signal", async () => {
    const [{ createFollowupRunner }, { createMockFollowupRun, createMockTypingController }] = await Promise.all([
      import("./followup-runner.js"),
      import("./test-helpers.js"),
    ]);
    const caller = new AbortController();
    const candidate = new AbortController();
    let embeddedSignal: AbortSignal | undefined;
    state.candidateSignal = candidate.signal;
    state.runEmbeddedPiAgentMock.mockImplementationOnce(async (params: { abortSignal?: AbortSignal }) => {
      embeddedSignal = params.abortSignal;
      return { payloads: [{ text: "handled" }], meta: { agentMeta: {} } };
    });
    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: "anthropic/claude-opus-4-5",
    });
    const queued = createMockFollowupRun({
      deferredDispatch: {
        abortSignal: caller.signal,
        settle: vi.fn(),
      },
    });

    await runner(queued);
    candidate.abort("candidate_timeout");

    expect(state.runEmbeddedPiAgentMock).toHaveBeenCalledOnce();
    expect(embeddedSignal).toBeDefined();
    expect(embeddedSignal).not.toBe(caller.signal);
    expect(embeddedSignal?.aborted).toBe(true);
    expect(embeddedSignal?.reason).toBe("candidate_timeout");
    expect(caller.signal.aborted).toBe(false);
  });

  it.each([true, undefined] as const)("tells the run whether a model is queued behind it (%s)", async (queuedNext) => {
    const [{ createFollowupRunner }, { createMockFollowupRun, createMockTypingController }] = await Promise.all([
      import("./followup-runner.js"),
      import("./test-helpers.js"),
    ]);
    state.hasNextCandidate = queuedNext;
    state.runEmbeddedPiAgentMock.mockResolvedValueOnce({ payloads: [{ text: "handled" }], meta: { agentMeta: {} } });
    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: "anthropic/claude-opus-4-5",
    });

    await runner(createMockFollowupRun());

    expect(state.runEmbeddedPiAgentMock).toHaveBeenCalledOnce();
    const params = state.runEmbeddedPiAgentMock.mock.calls[0]?.[0] as { callerHasNextCandidate?: boolean };
    expect(params.callerHasNextCandidate).toBe(queuedNext);
  });
});
