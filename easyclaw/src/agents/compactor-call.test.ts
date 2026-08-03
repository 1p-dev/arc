import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
  type CompleteSimpleLike,
  SummaryRequestOverflowError,
  buildEasyCompactorRequest,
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

  it("uses spare physical output capacity beyond the nominal artefact targets", async () => {
    const complete = vi.fn<CompleteSimpleLike>(async () => response("summary"));
    const roomyModel = {
      ...model,
      contextWindow: 64_000,
      maxTokens: 40_000,
    } as Model<"openai-responses">;
    const request = buildEasyCompactorRequest({
      systemInstruction: "Summarize only.",
      userEnvelope: "<conversation>source</conversation>",
      estimatedFixedInputTokens: 2_000,
      estimatedSourceInputTokens: 4_000,
    });

    const result = await runEasyCompactorCall({
      request,
      model: roomyModel,
      signal: new AbortController().signal,
      contextWindowTokens: 64_000,
      complete,
    });

    const options = complete.mock.calls[0]?.[2];
    const nominalTargets =
      result.budget.checkpointOutputAllowanceTokens +
      result.budget.reportOutputAllowanceTokens +
      result.budget.outputFramingAllowanceTokens;
    expect(options?.maxTokens).toBe(40_000);
    expect(options?.maxTokens).toBeGreaterThan(nominalTargets);
    expect(options?.maxTokens).toBeLessThanOrEqual(roomyModel.maxTokens);
    expect(
      request.estimatedFixedInputTokens +
        request.estimatedSourceInputTokens +
        (options?.maxTokens ?? 0) +
        result.budget.headroomTokens,
    ).toBeLessThanOrEqual(result.budget.providerContractTokens);
  });

  it("enforces source plus both outputs plus fixed 1,000-token headroom", async () => {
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
