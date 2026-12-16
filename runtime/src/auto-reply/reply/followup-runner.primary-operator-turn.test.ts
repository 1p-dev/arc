import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  runEmbeddedPiAgentMock: vi.fn(),
}));

vi.mock("../../agents/model-fallback.js", () => ({
  resolveSessionActiveModelCandidate: (entry: { modelProvider?: string; model?: string } | null | undefined) =>
    entry?.modelProvider && entry.model ? { provider: entry.modelProvider, model: entry.model } : undefined,
  combineModelFallbackAbortSignals: (callerSignal: AbortSignal | undefined, candidateSignal: AbortSignal | undefined) =>
    candidateSignal ?? callerSignal,
  runWithModelFallback: async (params: {
    provider: string;
    model: string;
    run: (provider: string, model: string) => Promise<unknown>;
  }) => ({
    result: await params.run(params.provider, params.model),
    provider: params.provider,
    model: params.model,
    attempts: [],
  }),
}));

vi.mock("../../agents/context.js", () => ({
  resolveContextTokensForModel: () => 200_000,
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

describe("follow-up primaryOperatorTurn forwarding", () => {
  beforeEach(() => {
    vi.resetModules();
    state.runEmbeddedPiAgentMock.mockReset();
  });

  it("forwards primaryOperatorTurn into runEmbeddedPiAgent only when true", async () => {
    const [{ createFollowupRunner }, { createMockFollowupRun, createMockTypingController }] = await Promise.all([
      import("./followup-runner.js"),
      import("./test-helpers.js"),
    ]);
    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: "player-one-dev-fake/echo-32k",
    });

    state.runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "handled" }],
      meta: { agentMeta: {} },
    });
    await runner(
      createMockFollowupRun({
        run: {
          provider: "player-one-dev-fake",
          model: "echo-32k",
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          primaryOperatorTurn: true,
        },
      }),
    );
    const withFlagCall = state.runEmbeddedPiAgentMock.mock.calls.at(-1)?.[0] as { primaryOperatorTurn?: boolean };
    expect(withFlagCall?.primaryOperatorTurn).toBe(true);

    state.runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "handled" }],
      meta: { agentMeta: {} },
    });
    await runner(
      createMockFollowupRun({
        run: {
          provider: "player-one-dev-fake",
          model: "echo-32k",
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        },
      }),
    );
    const withoutFlagCall = state.runEmbeddedPiAgentMock.mock.calls.at(-1)?.[0] as { primaryOperatorTurn?: boolean };
    expect(withoutFlagCall?.primaryOperatorTurn).toBeUndefined();
  });
});
