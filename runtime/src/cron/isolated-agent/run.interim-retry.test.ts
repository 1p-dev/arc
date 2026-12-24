import { describe, expect, it } from "vitest";
import { estimateModelFallbackPendingInputTokens } from "../../agents/model-fallback-compaction.js";
import { makeIsolatedAgentTurnParams, setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import {
  countActiveDescendantRunsMock,
  listDescendantRunsForRequesterMock,
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  makeCronSessionEntry,
  mockRunCronFallbackPassthrough,
  pickLastNonEmptyTextFromPayloadsMock,
  resolveCronDeliveryPlanMock,
  resolveCronSessionMock,
  resolveDeliveryTargetMock,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

describe("runCronIsolatedAgentTurn — interim ack retry", () => {
  setupRunCronIsolatedAgentTurnSuite();

  const runTurnAndExpectOk = async (expectedFallbackCalls: number, expectedAgentCalls: number) => {
    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());
    expect(result.status).toBe("ok");
    expect(runWithModelFallbackMock).toHaveBeenCalledTimes(expectedFallbackCalls);
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(expectedAgentCalls);
    return result;
  };

  const usePayloadTextExtraction = () => {
    pickLastNonEmptyTextFromPayloadsMock.mockImplementation((payloads?: Array<{ text?: string }>) => {
      for (let idx = (payloads?.length ?? 0) - 1; idx >= 0; idx -= 1) {
        const text = payloads?.[idx]?.text;
        if (typeof text === "string" && text.trim()) {
          return text;
        }
      }
      return "";
    });
  };

  it("regression, retries once when cron returns interim acknowledgement and no descendants were spawned", async () => {
    usePayloadTextExtraction();
    runEmbeddedPiAgentMock
      .mockResolvedValueOnce({
        payloads: [
          {
            text: "On it, grabbing current SF and SD weather now and I will summarize right after both come back.",
          },
        ],
        meta: {
          agentMeta: {
            usage: { input: 30_000, output: 2_500 },
            lastCallUsage: { input: 30_000, output: 2_000 },
          },
        },
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "SF is 62F and SD is 67F. SD is warmer by 5F." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      });

    mockRunCronFallbackPassthrough();
    await runTurnAndExpectOk(2, 2);
    expect(runEmbeddedPiAgentMock.mock.calls[1]?.[0]?.prompt).toContain(
      "previous response was only an acknowledgement",
    );
    const continuationPrompt = runEmbeddedPiAgentMock.mock.calls[1]?.[0]?.prompt ?? "";
    // The shared cron harness fixes deriveSessionTotalTokens() at 30 tokens;
    // the final call contributes another 2,000 completion tokens.
    expect(runWithModelFallbackMock.mock.calls[1]?.[0]?.sessionInputTokens).toBe(
      2_030 + estimateModelFallbackPendingInputTokens(continuationPrompt),
    );
  });

  it("tells both prompts of a job where its answer is delivered", async () => {
    usePayloadTextExtraction();
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "telegram",
      to: "-1001",
    });
    resolveDeliveryTargetMock.mockResolvedValue({ ok: true, channel: "telegram", to: "-1001", mode: "explicit" });
    runEmbeddedPiAgentMock
      .mockResolvedValueOnce({
        payloads: [{ text: "On it, I will return the final result shortly." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "The scheduled task is complete." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      });

    mockRunCronFallbackPassthrough();
    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());
    expect(runEmbeddedPiAgentMock.mock.calls.map((call) => call[0]?.answerTarget)).toEqual([
      { channel: "telegram", to: "-1001", accountId: undefined },
      { channel: "telegram", to: "-1001", accountId: undefined },
    ]);
  });

  it("does not retry when the first turn is already a concrete result", async () => {
    usePayloadTextExtraction();
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "SF is 62F and SD is 67F. SD is warmer by 5F." }],
      meta: { agentMeta: { usage: { input: 10, output: 20 } } },
    });

    mockRunCronFallbackPassthrough();
    await runTurnAndExpectOk(1, 1);
  });

  it("uses the previous runtime candidate first, then the successful candidate", async () => {
    usePayloadTextExtraction();
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({
        isNewSession: false,
        sessionEntry: makeCronSessionEntry({
          modelProvider: "anthropic",
          model: "claude-previous",
        }),
      }),
    );
    runEmbeddedPiAgentMock
      .mockResolvedValueOnce({
        payloads: [{ text: "On it, I will return the final result shortly." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "The scheduled task is complete." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      });

    mockRunCronFallbackPassthrough();
    await runTurnAndExpectOk(2, 2);

    expect(runWithModelFallbackMock.mock.calls.map((call) => call[0]?.activeCandidate)).toEqual([
      { provider: "anthropic", model: "claude-previous" },
      { provider: "openai", model: "gpt-4" },
    ]);
  });

  it("continues a persisted cron turn when the model fallback changes provider", async () => {
    const transition = {
      fromProvider: "openai",
      fromModel: "gpt-4",
      toProvider: "anthropic",
      toModel: "claude",
      reason: "provider failed after prompt",
      attempt: 1,
    };
    runEmbeddedPiAgentMock
      .mockImplementationOnce(async (params) => {
        params.onTurnPersisted?.();
        throw new Error("provider failed after prompt");
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "completed by fallback" }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      });
    runWithModelFallbackMock.mockImplementationOnce(async ({ run }) => {
      await run("openai", "gpt-4").catch(() => undefined);
      const result = await run("anthropic", "claude", { fallbackTransition: transition });
      return { result, provider: "anthropic", model: "claude", attempts: [] };
    });

    await runTurnAndExpectOk(1, 2);

    const attempts = runEmbeddedPiAgentMock.mock.calls.map((call) => call[0]);
    expect(attempts.map((attempt) => attempt.resumeFailedTurn)).toEqual([false, true]);
    expect(attempts.map((attempt) => attempt.isFallbackRetry)).toEqual([false, true]);
    expect(attempts[1]?.fallbackTransition).toEqual(transition);
    expect(attempts[1]?.prompt).toBe(attempts[0]?.prompt);
  });

  it("does not retry when descendants were spawned in this run even if they already settled", async () => {
    usePayloadTextExtraction();
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "On it, I spawned a subagent and it will auto-announce when done." }],
      meta: { agentMeta: { usage: { input: 10, output: 20 } } },
    });
    listDescendantRunsForRequesterMock.mockReturnValue([
      {
        startedAt: Date.now() + 60_000,
      },
    ]);
    countActiveDescendantRunsMock.mockReturnValue(0);

    mockRunCronFallbackPassthrough();
    await runTurnAndExpectOk(1, 1);
  });
});
