import { describe, expect, it, vi } from "vitest";
import { estimateModelFallbackPendingInputTokens } from "../../agents/model-fallback-compaction.js";
import { buildCronChatPost } from "../chat-delivery.js";
import { applyJobResult } from "../service/timer.js";
import type { CronJob } from "../types.js";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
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
const { deliverOutboundPayloads } = await import("../../infra/outbound/deliver.js");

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
    // Read as each walk starts: a refusal of the second must not be taken for a job that never ran.
    const turnAlreadyRan: unknown[] = [];
    const walk = runWithModelFallbackMock.getMockImplementation();
    runWithModelFallbackMock.mockImplementation((params: { turnAlreadyRan?: () => boolean }) => {
      turnAlreadyRan.push(params.turnAlreadyRan?.());
      return walk?.(params);
    });
    await runTurnAndExpectOk(2, 2);
    expect(turnAlreadyRan).toEqual([false, true]);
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

  it("does not retry interim acknowledgement when the run was superseded by an operator message", async () => {
    usePayloadTextExtraction();
    const chatKey = "agent:main:dashboard:chat-superseded";
    runEmbeddedPiAgentMock
      .mockResolvedValueOnce({
        payloads: [{ text: "On it, checking now." }],
        meta: {
          aborted: true,
          abortReason: "superseded",
          agentMeta: { usage: { input: 10, output: 20 } },
        },
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "Unexpected follow-up turn." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      });

    mockRunCronFallbackPassthrough();
    await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: makeIsolatedAgentTurnJob({ sessionTarget: `session:${chatKey}` }),
        sessionKey: chatKey,
      }),
    );

    expect(runWithModelFallbackMock).toHaveBeenCalledTimes(1);
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.closedToSteering).toBe("scheduled-task");
  });

  it("does not retry interim acknowledgement when the run result is marked aborted without a reason", async () => {
    usePayloadTextExtraction();
    runEmbeddedPiAgentMock
      .mockResolvedValueOnce({
        payloads: [{ text: "On it, checking now." }],
        meta: {
          aborted: true,
          agentMeta: { usage: { input: 10, output: 20 } },
        },
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "Unexpected follow-up turn." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      });

    mockRunCronFallbackPassthrough();
    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(runWithModelFallbackMock).toHaveBeenCalledTimes(1);
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
  });

  it("still retries interim acknowledgement when meta.aborted is false", async () => {
    usePayloadTextExtraction();
    runEmbeddedPiAgentMock
      .mockResolvedValueOnce({
        payloads: [{ text: "On it, checking now." }],
        meta: {
          aborted: false,
          agentMeta: { usage: { input: 10, output: 20 } },
        },
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "The scheduled task is complete." }],
        meta: {
          aborted: false,
          agentMeta: { usage: { input: 10, output: 20 } },
        },
      });

    mockRunCronFallbackPassthrough();
    await runTurnAndExpectOk(2, 2);
  });

  it("delivers nothing and skips chat post when a run is stopped before answering", async () => {
    usePayloadTextExtraction();
    const chatKey = "agent:main:dashboard:chat-stopped-delivery";
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "telegram",
      to: "-1002",
    });
    resolveDeliveryTargetMock.mockResolvedValue({ ok: true, channel: "telegram", to: "-1002", mode: "explicit" });
    vi.mocked(deliverOutboundPayloads).mockResolvedValue([{ channel: "telegram", messageId: "m-1" } as never]);
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "On it, checking now." }],
      meta: {
        aborted: true,
        abortReason: "superseded",
        agentMeta: { usage: { input: 10, output: 20 } },
      },
    });

    mockRunCronFallbackPassthrough();
    const job = makeIsolatedAgentTurnJob({
      sessionTarget: `session:${chatKey}`,
      delivery: { mode: "announce", channel: "telegram", to: "-1002" },
    });
    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job, sessionKey: chatKey }));

    expect(result.status).toBe("skipped");
    expect(result.delivered).toBe(false);
    expect(result.deliveryOutcome).toBe("suppressed-other");
    expect(vi.mocked(deliverOutboundPayloads)).not.toHaveBeenCalled();
    expect(
      buildCronChatPost({
        job: { id: "chat-job", name: "Chat Job", delivery: { mode: "chat", sessionKey: chatKey } },
        run: result,
        runAtMs: Date.now(),
      }),
    ).toBeUndefined();
  });

  it("disables a stopped one-shot job without retrying even when delivery would fail transiently", async () => {
    usePayloadTextExtraction();
    const chatKey = "agent:main:dashboard:chat-oneshot-stop";
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "telegram",
      to: "-1003",
      bestEffort: false,
    });
    resolveDeliveryTargetMock.mockResolvedValue({ ok: true, channel: "telegram", to: "-1003", mode: "explicit" });
    vi.mocked(deliverOutboundPayloads).mockRejectedValue(new Error("HTTP 503"));
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "On it, checking now." }],
      meta: {
        aborted: true,
        abortReason: "superseded",
        agentMeta: { usage: { input: 10, output: 20 } },
      },
    });

    mockRunCronFallbackPassthrough();
    const job = {
      id: "oneshot-stop",
      name: "One-shot stopped",
      enabled: true,
      deleteAfterRun: true,
      createdAtMs: 1_000,
      updatedAtMs: 1_000,
      schedule: { kind: "at", at: "2026-12-25T04:00:00.000Z" },
      sessionTarget: `session:${chatKey}`,
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "test" },
      delivery: { mode: "announce", channel: "telegram", to: "-1003", bestEffort: false },
      state: {},
    } as CronJob;

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job, sessionKey: chatKey }));
    const notifyCronJobOwner = vi.fn().mockResolvedValue("accepted");
    const shouldDelete = applyJobResult(
      {
        deps: {
          nowMs: () => 2_000,
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
          notifyCronJobOwner,
        },
      } as unknown as Parameters<typeof applyJobResult>[0],
      job,
      {
        status: result.status,
        error: result.error,
        delivered: result.delivered,
        deliveryAttempted: result.deliveryAttempted,
        deliveryOutcome: result.deliveryOutcome ?? "not-requested",
        startedAt: 1_500,
        endedAt: 2_000,
      },
    );

    expect(result.status).toBe("skipped");
    expect(vi.mocked(deliverOutboundPayloads)).not.toHaveBeenCalled();
    expect(shouldDelete).toBe(false);
    expect(job.enabled).toBe(false);
    expect(job.state.nextRunAtMs).toBeUndefined();
    expect(job.state.lastStatus).toBe("skipped");
    expect(job.state.consecutiveErrors).toBe(0);
    expect(notifyCronJobOwner).not.toHaveBeenCalled();
  });

  it("still delivers when a normal non-aborted run completes", async () => {
    usePayloadTextExtraction();
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "telegram",
      to: "-1004",
    });
    resolveDeliveryTargetMock.mockResolvedValue({ ok: true, channel: "telegram", to: "-1004", mode: "explicit" });
    vi.mocked(deliverOutboundPayloads).mockResolvedValue([{ channel: "telegram", messageId: "m-ok" } as never]);
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "SF is 62F and SD is 67F." }],
      meta: {
        aborted: false,
        agentMeta: { usage: { input: 10, output: 20 } },
      },
    });

    mockRunCronFallbackPassthrough();
    const job = makeIsolatedAgentTurnJob({
      delivery: { mode: "announce", channel: "telegram", to: "-1004" },
    });
    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job }));

    expect(result.status).toBe("ok");
    expect(result.delivered).toBe(true);
    expect(result.deliveryOutcome).toBe("delivered");
    expect(vi.mocked(deliverOutboundPayloads)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deliverOutboundPayloads)).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "telegram",
        to: "-1004",
        payloads: [{ text: "SF is 62F and SD is 67F." }],
      }),
    );
  });

  it("keeps status error when a run aborts on request_timeout instead of marking it skipped", async () => {
    usePayloadTextExtraction();
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [
        {
          text: "Request timed out before a response was generated.",
          isError: true,
        },
      ],
      meta: {
        aborted: true,
        stopReason: "timeout",
        abortReason: "request_timeout",
        agentMeta: { usage: { input: 10, output: 0 } },
      },
    });

    mockRunCronFallbackPassthrough();
    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(result.status).toBe("error");
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
  });

  it("returns skipped without delivering when a run is stopped by user_stop", async () => {
    usePayloadTextExtraction();
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "telegram",
      to: "-1005",
    });
    resolveDeliveryTargetMock.mockResolvedValue({ ok: true, channel: "telegram", to: "-1005", mode: "explicit" });
    vi.mocked(deliverOutboundPayloads).mockResolvedValue([{ channel: "telegram", messageId: "m-stop" } as never]);
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "On it, checking now." }],
      meta: {
        aborted: true,
        abortReason: "user_stop",
        agentMeta: { usage: { input: 10, output: 20 } },
      },
    });

    mockRunCronFallbackPassthrough();
    const job = makeIsolatedAgentTurnJob({
      delivery: { mode: "announce", channel: "telegram", to: "-1005" },
    });
    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job }));

    expect(result.status).toBe("skipped");
    expect(result.delivered).toBe(false);
    expect(vi.mocked(deliverOutboundPayloads)).not.toHaveBeenCalled();
  });
});
