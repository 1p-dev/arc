import type { Model } from "@earendil-works/pi-ai";
import { streamAnthropic } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";

// Covers the postinstall inline-tool-arguments patch
// (scripts/patch-pi-ai-oauth-urls.mjs).
//
// The Anthropic wire carries tool arguments twice over: `content_block_start`
// has an `input` field, and `input_json_delta` events stream the same object as
// text. Anthropic itself always sends `input: {}` and streams the deltas, so
// upstream finalises the block from the delta buffer alone -- overwriting
// `arguments` at `content_block_stop` whether or not anything was streamed.
//
// A provider that ships the complete `input` up front and streams no delta
// leaves that buffer empty, so the overwrite replaced real arguments with `{}`
// and every parameterised tool call arrived empty (agency-agent#334, found on
// Kimi K3's coding subscription). These tests run against the patched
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

/**
 * A tool-call response in one of the two argument-delivery shapes.
 *
 * `delta` is the conforming shape Anthropic emits. `inline` is what a
 * non-streaming relay sends: the whole object on `content_block_start` and no
 * `input_json_delta` at all.
 */
function buildClient(params: {
  delivery: "delta" | "inline";
  args: Record<string, unknown>;
}): AnthropicClient {
  const inline = params.delivery === "inline";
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
    sseEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: "toolu_test",
        name: "read",
        input: inline ? params.args : {},
      },
    }) +
    (inline
      ? ""
      : sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(params.args) },
        })) +
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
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

async function runToolCall(params: {
  delivery: "delta" | "inline";
  args: Record<string, unknown>;
}) {
  return streamAnthropic(
    buildModel(),
    { messages: [{ role: "user", content: "test", timestamp: Date.now() }] },
    { client: buildClient(params) },
  ).result();
}

describe("pi-ai Anthropic inline tool arguments", () => {
  it.each(["delta" as const, "inline" as const])(
    "preserves tool arguments delivered as %s",
    async (delivery) => {
      const args = { path: "README.md", limit: 10 };
      const result = await runToolCall({ delivery, args });

      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "toolCall", name: "read", arguments: args }),
        ]),
      );
    },
  );

  it("still reports genuinely parameterless calls as empty", async () => {
    const result = await runToolCall({ delivery: "inline", args: {} });

    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "toolCall", name: "read", arguments: {} }),
      ]),
    );
  });

  // The scratch buffer must still be stripped after finalisation, or replayed
  // assistant messages carry a raw partialJson field alongside the arguments.
  it("strips the streaming scratch buffer from the finalised block", async () => {
    const result = await runToolCall({ delivery: "inline", args: { path: "README.md" } });
    const toolCall = result.content.find((block) => block.type === "toolCall");

    expect(toolCall).toBeDefined();
    expect(toolCall).not.toHaveProperty("partialJson");
  });
});
