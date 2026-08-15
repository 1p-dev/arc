import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { curatedEffortSpec } from "../catalog/curated-models.js";
import {
  type CompleteSimpleLike,
  SummaryRequestOverflowError,
  buildEasyCompactorRequest,
  resolveCompactorReasoningLevel,
  runEasyCompactorCall,
} from "./compactor-call.js";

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

describe("runEasyCompactorCall", () => {
  it("sends one tool-free message without the ordinary agent prompt", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    const request = buildEasyCompactorRequest({
      systemInstruction: "Summarize only.",
      instructionBlocks: ["Keep decisions."],
      userEnvelope: "<conversation>source</conversation>",
      estimatedFixedInputTokens: 1_000,
      estimatedSourceInputTokens: 2_000,
    });

    await runEasyCompactorCall({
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

  it("asks for the target, bounded only by what the model can emit", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    const roomyModel = {
      ...model,
      contextWindow: 64_000,
      maxTokens: 40_000,
    } as Model<"openai-responses">;

    await runEasyCompactorCall({
      request: buildEasyCompactorRequest({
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
    expect(complete.mock.calls[0]?.[2]?.maxTokens).toBe(9_000);
  });

  it("sends an oversized request rather than refusing it on our own estimate", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    await runEasyCompactorCall({
      request: buildEasyCompactorRequest({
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
      runEasyCompactorCall({
        request: buildEasyCompactorRequest({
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
      runEasyCompactorCall({
        request: buildEasyCompactorRequest({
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
    // The live failure: gpt-5.6-luna 400s on 'minimal' and the whole
    // compaction dies before a single token is summarised.
    const spec = curatedEffortSpec("openai-codex", "gpt-5.6-luna");
    expect(spec?.levels).not.toContain("minimal");
    expect(resolveCompactorReasoningLevel(modelFor("openai-codex", "gpt-5.6-luna"))).toBe("low");
  });

  it("keeps 'minimal' where the model supports it", () => {
    const level = resolveCompactorReasoningLevel(modelFor("custom", "uncurated-reasoner"));
    expect(level).toBe("minimal");
  });

  it("resolves a model with no reasoning surface to off", () => {
    expect(resolveCompactorReasoningLevel(modelFor("custom", "uncurated-plain", false))).toBe(
      "off",
    );
  });

  it("always returns a level the curated model actually declares", () => {
    for (const [provider, id] of [
      ["anthropic", "claude-haiku-4-5-20251001"],
      ["openai-codex", "gpt-5.6-luna"],
      ["openai", "gpt-5.5"],
    ] as const) {
      const spec = curatedEffortSpec(provider, id);
      if (!spec) continue;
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

    const result = await runEasyCompactorCall({
      model,
      request: buildEasyCompactorRequest({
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
      runEasyCompactorCall({
        model,
        request: buildEasyCompactorRequest({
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
