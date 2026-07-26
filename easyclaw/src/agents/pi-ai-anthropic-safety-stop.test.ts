import type { Model } from "@earendil-works/pi-ai";
import { streamAnthropic } from "@earendil-works/pi-ai/anthropic";
import { describe, expect, it } from "vitest";

type AnthropicOptions = NonNullable<Parameters<typeof streamAnthropic>[2]>;
type AnthropicClient = NonNullable<AnthropicOptions["client"]>;

function buildModel(): Model<"anthropic-messages"> {
  return {
    id: "claude-fable-5",
    name: "Claude Fable 5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096,
  };
}

function buildClient(params: {
  stopReason: "refusal" | "sensitive";
  explanation?: string;
}): AnthropicClient {
  const event = {
    type: "message_delta",
    delta: {
      stop_reason: params.stopReason,
      stop_sequence: null,
      ...(params.stopReason === "refusal"
        ? {
            stop_details: params.explanation
              ? {
                  type: "refusal",
                  category: "cyber",
                  explanation: params.explanation,
                }
              : null,
          }
        : {}),
    },
    usage: { output_tokens: 0 },
  };

  return {
    messages: {
      stream: () => ({
        async *[Symbol.asyncIterator]() {
          yield event;
        },
      }),
    },
  } as unknown as AnthropicClient;
}

async function runSafetyStop(params: {
  stopReason: "refusal" | "sensitive";
  explanation?: string;
}) {
  return streamAnthropic(
    buildModel(),
    {
      messages: [{ role: "user", content: "test", timestamp: Date.now() }],
    },
    { client: buildClient(params) },
  ).result();
}

describe("pi-ai Anthropic safety stop errors", () => {
  it("preserves Anthropic's refusal explanation", async () => {
    const result = await runSafetyStop({
      stopReason: "refusal",
      explanation: "This request was declined because it could enable cyber harm.",
    });

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe(
      "Anthropic refused the request: This request was declined because it could enable cyber harm.",
    );
  });

  it("uses a clear fallback when refusal details are absent", async () => {
    const result = await runSafetyStop({ stopReason: "refusal" });

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe("Anthropic refused the request.");
  });

  it("distinguishes the legacy sensitive safety stop", async () => {
    const result = await runSafetyStop({ stopReason: "sensitive" });

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe(
      "Anthropic blocked the response because its safety filters marked the request as sensitive.",
    );
  });
});
