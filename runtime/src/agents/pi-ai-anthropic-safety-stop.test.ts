import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Model } from "@earendil-works/pi-ai";
import { streamAnthropic } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";

// Covers the postinstall safety-stop patch (scripts/patch-pi-ai-oauth-urls.mjs):
// upstream pi 0.8x maps Anthropic `refusal` stops to the raw explanation (or a
// generic fallback) and legacy `sensitive` stops to an error with no message.
// The patch restores Easy's pre-0.8x texts, which classification and
// operator-facing copy rely on. These tests run against the patched
// node_modules, so they fail if the patch stops applying.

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

function sseEvent(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

// pi 0.8x consumes `client.messages.create({stream: true}).asResponse()` and
// parses the SSE body itself (the 0.61-era `messages.stream()` async-iterator
// transport is gone), so the mock serves a real SSE Response.
function buildClient(params: {
  stopReason: "refusal" | "sensitive";
  explanation?: string;
}): AnthropicClient {
  const body =
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-fable-5",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }) +
    sseEvent("message_delta", {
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
    }) +
    sseEvent("message_stop", { type: "message_stop" });

  return {
    messages: {
      create: () => ({
        asResponse: async () =>
          new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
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

// The postinstall entry alone is not enough: the published tarball must ship
// the script, or production installs silently skip the patch ("|| true"
// swallows the missing file). That exact failure shipped once, so the
// publish-side plumbing is pinned here alongside the behavioural contract.
describe("pi-ai patch packaging", () => {
  const packageRoot = fileURLToPath(new URL("../..", import.meta.url));

  it("ships and wires the postinstall patch script", () => {
    const pkg = JSON.parse(readFileSync(`${packageRoot}/package.json`, "utf-8")) as {
      files: string[];
      scripts: Record<string, string>;
    };

    expect(pkg.files).toContain("scripts/patch-pi-ai-oauth-urls.mjs");
    expect(pkg.scripts.postinstall).toContain("scripts/patch-pi-ai-oauth-urls.mjs");
    expect(existsSync(`${packageRoot}/scripts/patch-pi-ai-oauth-urls.mjs`)).toBe(true);
  });
});
