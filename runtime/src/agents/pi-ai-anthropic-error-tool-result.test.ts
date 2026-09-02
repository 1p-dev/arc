import type { Model } from "@earendil-works/pi-ai";
import { streamAnthropic } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { sanitizeAnthropicErrorToolResults } from "./pi-embedded-helpers.js";

// Anthropic rejects `"tool_result": { "is_error": true }` unless every content
// block inside it is text: "all content must be type text if is_error is true".
// Two of our own paths produce that shape, and because both markers persist in
// the transcript the illegal turn replays on every later request and bricks the
// chat for good (agency-agent#324):
//
//   1. a failing tool that still returns an image;
//   2. a failing tool result carrying `addedToolNames`, which the serializer
//      turns into `tool_reference` blocks INSIDE the tool_result.
//
// These tests drive pi-ai's real Anthropic serializer, so they document the
// wire contract as well as our repair: the first case of each pair is the raw
// reproduction, the second proves sanitizeAnthropicErrorToolResults fixes it.

type AnthropicOptions = NonNullable<Parameters<typeof streamAnthropic>[2]>;
type AnthropicClient = NonNullable<AnthropicOptions["client"]>;
type WireMessage = { role: string; content: unknown };
type WireToolResult = {
  type: string;
  is_error?: boolean;
  content?: unknown;
};

function buildModel(): Model<"anthropic-messages"> {
  return {
    id: "claude-opus-5",
    name: "Claude Opus 5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096,
  };
}

function sseEvent(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function buildCapturingClient(captured: {
  params?: { messages?: WireMessage[] };
}): AnthropicClient {
  const body =
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-opus-5",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }) +
    sseEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }) +
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 0 },
    }) +
    sseEvent("message_stop", { type: "message_stop" });

  return {
    messages: {
      create: (params: { messages?: WireMessage[] }) => {
        captured.params = params;
        return {
          asResponse: async () =>
            new Response(body, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        };
      },
    },
  } as unknown as AnthropicClient;
}

function assistantToolCall(id: string, name: string) {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: {} }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-5",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 1,
  };
}

/** Every tool_result block on the wire, paired with the blocks it carries. */
function toolResultBlocks(messages: WireMessage[] | undefined): WireToolResult[] {
  const blocks: WireToolResult[] = [];
  for (const message of messages ?? []) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      if (block && typeof block === "object" && (block as WireToolResult).type === "tool_result") {
        blocks.push(block as WireToolResult);
      }
    }
  }
  return blocks;
}

/** The exact rule the API enforces, expressed as a predicate over the payload. */
function illegalErrorToolResults(messages: WireMessage[] | undefined): WireToolResult[] {
  return toolResultBlocks(messages).filter((block) => {
    if (block.is_error !== true || !Array.isArray(block.content)) {
      return false;
    }
    return block.content.some(
      (inner) =>
        !inner || typeof inner !== "object" || (inner as { type?: unknown }).type !== "text",
    );
  });
}

async function capturePayload(params: {
  messages: unknown[];
  tools?: unknown[];
}): Promise<WireMessage[] | undefined> {
  const captured: { params?: { messages?: WireMessage[] } } = {};
  await streamAnthropic(
    buildModel(),
    { messages: params.messages, ...(params.tools ? { tools: params.tools } : {}) } as never,
    { client: buildCapturingClient(captured) },
  ).result();
  return captured.params?.messages;
}

const IMAGE_TURN = [
  { role: "user", content: "take a photo", timestamp: 1 },
  assistantToolCall("toolu_1", "camera_snap"),
  {
    role: "toolResult",
    toolCallId: "toolu_1",
    toolName: "camera_snap",
    content: [
      { type: "text", text: "camera reported an error" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ],
    isError: true,
    timestamp: 1,
  },
  { role: "user", content: "hello", timestamp: 1 },
];

// Two tools: pi promotes every deferred tool back to immediate when nothing
// would remain in the prefix, so a reference only appears alongside a tool the
// model has not called.
const DEFERRED_TOOLS = [
  { name: "read", description: "read a file", parameters: { type: "object", properties: {} } },
  {
    name: "calendar_create",
    description: "create a calendar event",
    parameters: { type: "object", properties: {} },
  },
];

const TOOL_REFERENCE_TURN = [
  { role: "user", content: "add a reminder", timestamp: 1 },
  assistantToolCall("toolu_2", "tools_load"),
  {
    role: "toolResult",
    toolCallId: "toolu_2",
    toolName: "tools_load",
    content: [{ type: "text", text: "no calendar is configured" }],
    addedToolNames: ["calendar_create"],
    isError: true,
    timestamp: 1,
  },
  { role: "user", content: "hello", timestamp: 1 },
];

describe("Anthropic error tool results", () => {
  it("reproduces the rejected payload for an error result carrying an image", async () => {
    const messages = await capturePayload({ messages: IMAGE_TURN });

    expect(illegalErrorToolResults(messages)).toHaveLength(1);
  });

  it("sends a legal payload for an error result carrying an image", async () => {
    const messages = await capturePayload({
      messages: sanitizeAnthropicErrorToolResults(IMAGE_TURN as never),
    });

    expect(illegalErrorToolResults(messages)).toEqual([]);
    // The image survives, and the failure is still stated in text.
    const [toolResult] = toolResultBlocks(messages);
    expect(toolResult?.is_error).toBe(false);
    expect(toolResult?.content).toEqual([
      { type: "text", text: "[tool error]" },
      { type: "text", text: "camera reported an error" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
      },
    ]);
  });

  it("reproduces the rejected payload for an error result carrying tool references", async () => {
    const messages = await capturePayload({
      messages: TOOL_REFERENCE_TURN,
      tools: DEFERRED_TOOLS,
    });

    expect(illegalErrorToolResults(messages)).toHaveLength(1);
  });

  it("sends a legal payload for an error result carrying tool references", async () => {
    const messages = await capturePayload({
      messages: sanitizeAnthropicErrorToolResults(TOOL_REFERENCE_TURN as never),
      tools: DEFERRED_TOOLS,
    });

    expect(illegalErrorToolResults(messages)).toEqual([]);
    // The reference still declares the loaded tool, so progressive disclosure
    // keeps working; the failure moves into the sibling text.
    const [toolResult] = toolResultBlocks(messages);
    expect(toolResult?.is_error).toBe(false);
    expect(toolResult?.content).toEqual([{ type: "tool_reference", tool_name: "calendar_create" }]);
    expect(JSON.stringify(messages)).toContain("[tool error]");
  });
});
