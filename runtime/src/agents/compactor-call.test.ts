import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { curatedEffortSpec } from "../catalog/curated-models.js";
import {
  CHECKPOINT_HARD_CAP_MULTIPLIER,
  CHECKPOINT_HEADROOM_MARGIN_TOKENS,
  type CompleteSimpleLike,
  SummaryRequestOverflowError,
  buildPlayerOneCompactorRequest,
  resolveCompactorReasoningLevel,
  runPlayerOneCompactorCall,
} from "./compactor-call.js";
import { rememberInternalServedAccount } from "./providers/served-model-capture.js";
import { setSystemUsageSink, type SystemUsageReport } from "./usage-sink.js";

const model = {
  id: "compactor",
  name: "Compactor",
  api: "openai-responses",
  provider: "test",
  baseUrl: "https://invalid.test",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_000,
  maxTokens: 8_000,
} as Model<"openai-responses">;

function response(text: string, input = 4_000, output = 500): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "test",
    model: "compactor",
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

describe("runPlayerOneCompactorCall", () => {
  it("sends one tool-free message without the ordinary agent prompt", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    const request = buildPlayerOneCompactorRequest({
      systemInstruction: "Summarize only.",
      instructionBlocks: ["Keep decisions."],
      userEnvelope: "<conversation>source</conversation>",
      estimatedFixedInputTokens: 1_000,
      estimatedSourceInputTokens: 2_000,
    });

    await runPlayerOneCompactorCall({
      request,
      model,
      signal: new AbortController().signal,
      contextWindowTokens: 32_000,
      complete,
    });

    expect(complete).toHaveBeenCalledTimes(1);
    const [, context, options] = complete.mock.calls[0] ?? [];
    expect(context).toEqual({
      systemPrompt: "Summarize only.\n\nKeep decisions.",
      messages: [expect.objectContaining({ role: "user", content: request.userMessage })],
    });
    expect(context).not.toHaveProperty("tools");
    expect(JSON.stringify(context)).not.toContain("AGENTS.md");
    expect(options).toMatchObject({ maxRetries: 0, maxTokens: 8_000 });
  });

  // The decoder keeps a finished reply without its wrapper but refuses a cut
  // one, and only the provider's stop reason tells the two apart.
  it("reports the provider's stop reason with the text", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => ({ ...response("summary"), stopReason: "length" }));
    const request = buildPlayerOneCompactorRequest({
      systemInstruction: "Summarize only.",
      userEnvelope: "<conversation>source</conversation>",
      estimatedFixedInputTokens: 1_000,
      estimatedSourceInputTokens: 2_000,
    });

    const result = await runPlayerOneCompactorCall({
      request,
      model,
      signal: new AbortController().signal,
      contextWindowTokens: 32_000,
      complete,
    });

    expect(result).toMatchObject({ text: "summary", stopReason: "length" });
  });

  it("asks for the target, bounded only by what the model can emit", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    const roomyModel = {
      ...model,
      contextWindow: 64_000,
      maxTokens: 40_000,
    } as Model<"openai-responses">;

    await runPlayerOneCompactorCall({
      request: buildPlayerOneCompactorRequest({
        systemInstruction: "Summarize only.",
        userEnvelope: "<conversation>source</conversation>",
        estimatedFixedInputTokens: 2_000,
        estimatedSourceInputTokens: 4_000,
      }),
      model: roomyModel,
      signal: new AbortController().signal,
      contextWindowTokens: 64_000,
      checkpointOutputAllowanceTokens: 9_000,
      complete,
    });

    // The ask used to be derived by subtracting our ESTIMATE of the source from
    // the window, which shrank the answer exactly when the source was large.
    // It is now just the target: no estimate reaches the output allowance.
    // The allowance is the SOFT target; the ask is bounded by the model
    // ceiling (40k here), not pinned to the target -- see #579.
    expect(complete.mock.calls[0]?.[2]?.maxTokens).toBe(40_000);
  });

  it("sends an oversized request rather than refusing it on our own estimate", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    await runPlayerOneCompactorCall({
      request: buildPlayerOneCompactorRequest({
        systemInstruction: "Summarize.",
        userEnvelope: "source",
        estimatedFixedInputTokens: 2_000,
        estimatedSourceInputTokens: 24_001,
      }),
      model,
      signal: new AbortController().signal,
      contextWindowTokens: 32_000,
      complete,
    });

    // The compactor request sheds the base prompt, tools and skills, so an
    // estimate that says "too big" is normally wrong. The provider decides.
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("refuses on the estimate only when the caller asks it to", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    await expect(
      runPlayerOneCompactorCall({
        request: buildPlayerOneCompactorRequest({
          systemInstruction: "Summarize.",
          userEnvelope: "source",
          estimatedFixedInputTokens: 2_000,
          estimatedSourceInputTokens: 24_001,
        }),
        model,
        signal: new AbortController().signal,
        contextWindowTokens: 32_000,
        enforceSourcePreflight: true,
        complete,
      }),
    ).rejects.toMatchObject({ reason: "summary_request_overflow", phase: "preflight" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("turns provider overflow into a typed one-shot failure without retrying the same chunk", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => {
      throw new Error("maximum context length exceeded");
    });

    await expect(
      runPlayerOneCompactorCall({
        request: buildPlayerOneCompactorRequest({
          systemInstruction: "Summarize.",
          userEnvelope: "source",
          estimatedFixedInputTokens: 1_000,
          estimatedSourceInputTokens: 2_000,
        }),
        model,
        signal: new AbortController().signal,
        contextWindowTokens: 32_000,
        complete,
      }),
    ).rejects.toBeInstanceOf(SummaryRequestOverflowError);
    expect(complete).toHaveBeenCalledTimes(1);
  });
});

describe("resolveCompactorReasoningLevel", () => {
  const modelFor = (provider: string, id: string, reasoning = true) =>
    ({ ...model, provider, id, reasoning }) as Model<"openai-responses">;

  it("does not send 'minimal' to a model whose ladder omits it", () => {
    // The live failure: gpt-6-luna 400s on 'minimal' and the whole compaction
    // dies before a single token is summarised. gpt-6-sol's ladder omits it too.
    const spec = curatedEffortSpec("openai-codex", "gpt-6-sol");
    expect(spec?.levels).not.toContain("minimal");
    expect(resolveCompactorReasoningLevel(modelFor("openai-codex", "gpt-6-sol"))).toBe("low");
  });

  it("keeps 'minimal' where the model supports it", () => {
    const level = resolveCompactorReasoningLevel(modelFor("custom", "uncurated-reasoner"));
    expect(level).toBe("minimal");
  });

  it("resolves a model with no reasoning surface to off", () => {
    expect(resolveCompactorReasoningLevel(modelFor("custom", "uncurated-plain", false))).toBe("off");
  });

  it("always returns a level the curated model actually declares", () => {
    for (const [provider, id] of [
      ["anthropic", "claude-haiku-4-5-20251001"],
      ["openai-codex", "gpt-6-sol"],
      ["openai", "gpt-5.5"],
    ] as const) {
      const spec = curatedEffortSpec(provider, id);
      if (!spec) {
        continue;
      }
      expect(spec.levels).toContain(resolveCompactorReasoningLevel(modelFor(provider, id)));
    }
  });
});

describe("transient provider errors during a compactor call", () => {
  it("retries a stopReason-error response and succeeds on the next attempt", async () => {
    // completeSimple RESOLVES provider failures (stopReason "error") rather
    // than throwing, and the old mapping threw AFTER the retry block -- so a
    // single transient 529 during compaction failed the whole run in one shot.
    let attempt = 0;
    const complete: CompleteSimpleLike = async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          ...response(""),
          stopReason: "error",
          errorMessage:
            '529: {"type":"overloaded_error","message":"Overloaded: the service is temporarily overloaded due to high demand."}',
        } as AssistantMessage;
      }
      return response("recovered summary");
    };

    const result = await runPlayerOneCompactorCall({
      model,
      request: buildPlayerOneCompactorRequest({
        systemInstruction: "summarise",
        userEnvelope: "content",
        estimatedFixedInputTokens: 100,
        estimatedSourceInputTokens: 1_000,
      }),
      signal: new AbortController().signal,
      contextWindowTokens: 32_000,
      complete,
    });

    expect(result.text).toBe("recovered summary");
    expect(attempt).toBe(2);
  });

  it("maps an overflow stopReason-error to the typed refusal without retrying", async () => {
    let attempt = 0;
    const complete: CompleteSimpleLike = async () => {
      attempt += 1;
      return {
        ...response(""),
        stopReason: "error",
        errorMessage: "Your input exceeds the context window of this model.",
      } as AssistantMessage;
    };

    await expect(
      runPlayerOneCompactorCall({
        model,
        request: buildPlayerOneCompactorRequest({
          systemInstruction: "summarise",
          userEnvelope: "content",
          estimatedFixedInputTokens: 100,
          estimatedSourceInputTokens: 1_000,
        }),
        signal: new AbortController().signal,
        contextWindowTokens: 32_000,
        complete,
      }),
    ).rejects.toBeInstanceOf(SummaryRequestOverflowError);
    expect(attempt).toBe(1);
  });
});

describe("hard output cap versus soft target", () => {
  // What the provider is asked for, given a model ceiling, a window, and an
  // estimated input. The allowance itself stays the SOFT target the
  // instructions hand the model.
  const askedFor = async (params: {
    modelMaxTokens: number;
    contextWindowTokens: number;
    sourceTokens: number;
    allowance?: number;
  }) => {
    let seenMaxTokens: number | undefined;
    const complete: CompleteSimpleLike = async (_model, _context, options) => {
      seenMaxTokens = options?.maxTokens;
      return response("ok");
    };
    await runPlayerOneCompactorCall({
      model: { ...model, maxTokens: params.modelMaxTokens } as typeof model,
      request: buildPlayerOneCompactorRequest({
        systemInstruction: "summarise",
        userEnvelope: "content",
        estimatedFixedInputTokens: 100,
        estimatedSourceInputTokens: params.sourceTokens,
      }),
      signal: new AbortController().signal,
      contextWindowTokens: params.contextWindowTokens,
      checkpointOutputAllowanceTokens: params.allowance ?? 10_000,
      complete,
    });
    return seenMaxTokens;
  };

  it("gives the model generous headroom over the soft target", async () => {
    // The production failure (#579): the instructions told Opus 5 the 10k
    // figure was soft and to overshoot rather than drop history; sending that
    // same 10k as the hard maxTokens cut it off for obeying. Opus 5 can emit
    // 128k; on a 1M window with a 232k source the ask is now the full 10x.
    expect(
      await askedFor({
        modelMaxTokens: 128_000,
        contextWindowTokens: 1_000_000,
        sourceTokens: 232_000,
      }),
    ).toBe(10_000 * CHECKPOINT_HARD_CAP_MULTIPLIER);
  });

  it("never asks for more than the model can physically emit", async () => {
    expect(
      await askedFor({
        modelMaxTokens: 16_000,
        contextWindowTokens: 1_000_000,
        sourceTokens: 1_000,
      }),
    ).toBe(16_000);
  });

  it("never asks for more than the window has left after the input", async () => {
    // A provider rejects input + max_tokens above the window UP FRONT as
    // "prompt is too long", which classifies as overflow here and would
    // needlessly halve a source that fitted. A 200k-window model with a 150k
    // source must be asked for what is left, not for 100k.
    const input = 100 + 150_000;
    expect(
      await askedFor({
        modelMaxTokens: 128_000,
        contextWindowTokens: 200_000,
        sourceTokens: 150_000,
      }),
    ).toBe(200_000 - input - CHECKPOINT_HEADROOM_MARGIN_TOKENS);
  });

  it("floors at the soft target when the headroom estimate is pessimistic", async () => {
    // Our input figure is an estimate. If it ever says there is no room, ask
    // for exactly what the old code asked for and let the provider decide.
    expect(
      await askedFor({
        modelMaxTokens: 128_000,
        contextWindowTokens: 32_000,
        sourceTokens: 31_000,
      }),
    ).toBe(10_000);
  });
});

describe("the compactor call's usage", () => {
  const send = (sessionKey?: string) =>
    runPlayerOneCompactorCall({
      model,
      request: buildPlayerOneCompactorRequest({
        systemInstruction: "summarise",
        userEnvelope: "content",
        estimatedFixedInputTokens: 100,
        estimatedSourceInputTokens: 1_000,
      }),
      signal: new AbortController().signal,
      contextWindowTokens: 32_000,
      complete: async () => response("summary"),
      ...(sessionKey ? { sessionKey } : {}),
    });

  it("is reported under the session's key, and without one for a call made for none", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    try {
      await send("agent:main:aa:chat");
      await send();
    } finally {
      setSystemUsageSink(null);
    }

    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({ purpose: "compaction", sessionKey: "agent:main:aa:chat", inputTokens: 4_000 });
    expect(reports[1]).not.toHaveProperty("sessionKey");
  });

  it("carries the served account and router trace from the message or response headers", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    const trace = { authIndex: "8640a1b2c3d4e5f6", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c" };
    try {
      await runPlayerOneCompactorCall({
        model: { ...model, provider: "anthropic" } as typeof model,
        request: buildPlayerOneCompactorRequest({
          systemInstruction: "summarise",
          userEnvelope: "content",
          estimatedFixedInputTokens: 100,
          estimatedSourceInputTokens: 1_000,
        }),
        signal: new AbortController().signal,
        contextWindowTokens: 32_000,
        sessionKey: "agent:main:aa:chat",
        authProfileId: "anthropic:via:cliproxy:a5",
        complete: async () => {
          const msg = {
            ...response("summary"),
            provider: "anthropic",
            routerTrace: trace,
          } as AssistantMessage;
          rememberInternalServedAccount(msg, "anthropic:via:cliproxy:a5");
          return msg;
        },
      });
      await runPlayerOneCompactorCall({
        model: { ...model, provider: "cliproxy" } as typeof model,
        request: buildPlayerOneCompactorRequest({
          systemInstruction: "summarise",
          userEnvelope: "content",
          estimatedFixedInputTokens: 100,
          estimatedSourceInputTokens: 1_000,
        }),
        signal: new AbortController().signal,
        contextWindowTokens: 32_000,
        authProfileId: "cliproxy:default",
        complete: async (sentModel, _context, options) => {
          await options?.onResponse?.(
            {
              status: 200,
              headers: { "x-cpa-trace-id": `20261226183000-${trace.authIndex}-${trace.requestId}` },
            },
            sentModel,
          );
          return { ...response("summary"), provider: "cliproxy" };
        },
      });
    } finally {
      setSystemUsageSink(null);
    }

    expect(reports).toMatchObject([
      {
        purpose: "compaction",
        sessionKey: "agent:main:aa:chat",
        accountProfileId: "anthropic:via:cliproxy:a5",
        routerTrace: trace,
        routerProvider: "cliproxy",
      },
      {
        purpose: "compaction",
        accountProfileId: "cliproxy:default",
        routerTrace: trace,
        routerProvider: "cliproxy",
      },
    ]);
  });
});
