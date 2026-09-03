import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  TextContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_DROPPED_FEATURES,
  AnthropicStreamRenderer,
  anthropicErrorBody,
  anthropicSseFrame,
  anthropicStopReason,
  anthropicUsage,
  isEmptyMaxTokensReply,
  parseAnthropicMessagesRequest,
  renderAnthropicMessage,
} from "./anthropic-wire.js";
import { ProtocolRequestError } from "./protocol-proxy-shared.js";

// Mapping pins for the translating Anthropic endpoint (/proxy/anthropic-any).
//
// Everything here is the wire vocabulary and nothing else: no socket, no
// provider, no model resolution. The point is that the two directions can be
// read off a test rather than off a handler.

const textModel = {
  id: "gpt-5",
  name: "GPT-5",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 64_000,
} as unknown as Model<Api>;

const visionModel = { ...textModel, input: ["text", "image"] } as unknown as Model<Api>;

const PNG = "iVBORw0KGgo=";

function parse(body: Record<string, unknown>, model: Model<Api> = textModel) {
  return parseAnthropicMessagesRequest({ max_tokens: 64, model: "openai/gpt-5", ...body }, model);
}

function refusal(body: Record<string, unknown>, model: Model<Api> = textModel): ProtocolRequestError {
  try {
    parse(body, model);
  } catch (error) {
    if (error instanceof ProtocolRequestError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a ProtocolRequestError");
}

function usage(over: Partial<Usage> = {}): Usage {
  return {
    input: 11,
    output: 7,
    cacheRead: 3,
    cacheWrite: 2,
    totalTokens: 23,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
    ...over,
  };
}

function assistant(content: Array<TextContent | ToolCall>, stopReason: AssistantMessage["stopReason"] = "stop") {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "openai",
    model: "gpt-5",
    usage: usage(),
    stopReason,
    timestamp: 1,
  } as AssistantMessage;
}

describe("Anthropic request -> internal context", () => {
  it("carries a string system prompt, a user turn and max_tokens", () => {
    const parsed = parse({
      system: "Be brief.",
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 512,
      temperature: 0.4,
    });
    expect(parsed.context.systemPrompt).toBe("Be brief.");
    expect(parsed.context.messages).toEqual([{ role: "user", content: "Hello", timestamp: expect.any(Number) }]);
    expect(parsed.maxTokens).toBe(512);
    expect(parsed.temperature).toBe(0.4);
    expect(parsed.stream).toBe(false);
    expect(parsed.dropped).toEqual([]);
  });

  it("joins a block-form system array and keeps the attribution block first", () => {
    // Claude Code's attribution block is the FIRST system entry, and the order
    // is what makes it recognisable downstream.
    const parsed = parse({
      system: [
        { type: "text", text: "Claude Code v9" },
        { type: "text", text: "Be brief." },
      ],
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(parsed.context.systemPrompt).toBe("Claude Code v9\n\nBe brief.");
  });

  it("refuses a non-text system block", () => {
    expect(refusal({ system: [{ type: "image" }], messages: [{ role: "user", content: "Hi" }] }).status).toBe(400);
  });

  it("requires max_tokens, as the real API does", () => {
    const error = refusal({ max_tokens: undefined, messages: [{ role: "user", content: "Hi" }] });
    expect(error.status).toBe(400);
    expect(error.message).toContain("max_tokens");
  });

  it("requires at least one user or tool-result message", () => {
    expect(refusal({ messages: [{ role: "assistant", content: "Hi" }] }).status).toBe(400);
  });

  it("splits a user turn that carries tool results into one message each", () => {
    const parsed = parse({
      messages: [
        { role: "user", content: "read the file" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "on it" },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } },
            { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "b.txt" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "alpha" },
            { type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "beta" }], is_error: true },
            { type: "text", text: "and now summarise" },
          ],
        },
      ],
    });
    expect(parsed.context.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "user",
    ]);
    expect(parsed.context.messages[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "toolu_1",
      toolName: "read_file",
      isError: false,
      content: [{ type: "text", text: "alpha" }],
    });
    expect(parsed.context.messages[3]).toMatchObject({ toolName: "read_file", isError: true });
    expect(parsed.context.messages[4]).toMatchObject({ content: [{ type: "text", text: "and now summarise" }] });
    const assistantTurn = parsed.context.messages[1] as AssistantMessage;
    expect(assistantTurn.content).toEqual([
      { type: "text", text: "on it" },
      { type: "toolCall", id: "toolu_1", name: "read_file", arguments: { path: "a.txt" } },
      { type: "toolCall", id: "toolu_2", name: "read_file", arguments: { path: "b.txt" } },
    ]);
  });

  it("refuses a tool_result whose id never appeared as a tool_use", () => {
    const error = refusal({
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_missing", content: "x" }] }],
    });
    expect(error.status).toBe(400);
    expect(error.message).toContain("toolu_missing");
  });

  it("maps tools and every tool_choice shape", () => {
    const tools = [{ name: "grep", description: "search", input_schema: { type: "object", properties: {} } }];
    expect(parse({ messages: [{ role: "user", content: "hi" }], tools }).context.tools).toEqual([
      { name: "grep", description: "search", parameters: { type: "object", properties: {} } },
    ]);
    const choice = (value: unknown) =>
      parse({ messages: [{ role: "user", content: "hi" }], tools, tool_choice: value }).toolChoice;
    expect(choice({ type: "auto" })).toBe("auto");
    expect(choice({ type: "none" })).toBe("none");
    expect(choice({ type: "any" })).toBe("required");
    expect(choice({ type: "tool", name: "grep" })).toEqual({ type: "function", name: "grep" });
  });

  it("refuses a server-side tool rather than promising one it cannot run", () => {
    const error = refusal({
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    });
    expect(error.status).toBe(400);
    expect(error.message).toContain("web_search_20250305");
  });

  it("refuses server-tool result content and document blocks", () => {
    expect(refusal({ messages: [{ role: "user", content: [{ type: "document", source: {} }] }] }).message).toContain(
      "document",
    );
    expect(
      refusal({ messages: [{ role: "user", content: [{ type: "web_search_tool_result", content: [] }] }] }).message,
    ).toContain("web_search_tool_result");
  });

  it("accepts a base64 image and refuses a remote URL", () => {
    const parsed = parse(
      {
        messages: [
          {
            role: "user",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }],
          },
        ],
      },
      visionModel,
    );
    expect(parsed.context.messages[0]).toMatchObject({
      content: [{ type: "image", mimeType: "image/png", data: PNG }],
    });
    expect(
      refusal(
        { messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x/y.png" } }] }] },
        visionModel,
      ).message,
    ).toContain("Remote image URLs");
  });

  it("refuses an image for a model that does not take one", () => {
    const error = refusal({
      messages: [
        { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] },
      ],
    });
    expect(error.message).toContain("does not accept image input");
  });

  it("maps a thinking budget onto the three-step effort dial", () => {
    const effort = (thinking: unknown) =>
      parse({ messages: [{ role: "user", content: "hi" }], thinking }).reasoningEffort;
    expect(effort({ type: "enabled", budget_tokens: 1024 })).toBe("low");
    expect(effort({ type: "enabled", budget_tokens: 10_000 })).toBe("medium");
    expect(effort({ type: "enabled", budget_tokens: 32_000 })).toBe("high");
    expect(effort({ type: "adaptive" })).toBe("medium");
    expect(effort({ type: "disabled" })).toBeUndefined();
    expect(effort(undefined)).toBeUndefined();
  });

  it("names every feature it drops, sorted, and drops nothing it did not have to", () => {
    const parsed = parse({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "sig" },
            { type: "text", text: "hello", cache_control: { type: "ephemeral" } },
          ],
        },
        { role: "user", content: "go on" },
      ],
      stop_sequences: ["STOP"],
      top_p: 0.9,
      top_k: 40,
      metadata: { user_id: "u1" },
      service_tier: "auto",
      context_management: { edits: [] },
      output_config: { effort: "high" },
      mcp_servers: [],
      container: "c1",
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
    });
    expect(parsed.dropped).toEqual([
      ANTHROPIC_DROPPED_FEATURES.cacheControl,
      ANTHROPIC_DROPPED_FEATURES.container,
      ANTHROPIC_DROPPED_FEATURES.contextManagement,
      ANTHROPIC_DROPPED_FEATURES.mcpServers,
      ANTHROPIC_DROPPED_FEATURES.metadata,
      ANTHROPIC_DROPPED_FEATURES.outputConfig,
      ANTHROPIC_DROPPED_FEATURES.parallelToolUse,
      ANTHROPIC_DROPPED_FEATURES.serviceTier,
      ANTHROPIC_DROPPED_FEATURES.stopSequences,
      ANTHROPIC_DROPPED_FEATURES.thinking,
      ANTHROPIC_DROPPED_FEATURES.topK,
      ANTHROPIC_DROPPED_FEATURES.topP,
    ]);
    // The control: a plain request drops nothing, so the list above is not
    // simply "everything, always".
    expect(parse({ messages: [{ role: "user", content: "hi" }] }).dropped).toEqual([]);
    // And the thinking block really is gone from what the model will see.
    const assistantTurn = parsed.context.messages[0] as AssistantMessage;
    expect(assistantTurn.content).toEqual([{ type: "text", text: "hello" }]);
  });
});

describe("system-role messages inside `messages`", () => {
  it("folds one into the system prompt, after the top-level system, in wire order", () => {
    const parsed = parse({
      system: "Be brief.",
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: [{ type: "text", text: "House rules." }] },
        { role: "assistant", content: "sure" },
        { role: "system", content: "One more rule." },
      ],
    });
    expect(parsed.context.systemPrompt).toBe("Be brief.\n\nHouse rules.\n\nOne more rule.");
    expect(parsed.context.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("treats a developer role the same way, as the OpenAI-wire sibling does", () => {
    const parsed = parse({
      messages: [
        { role: "developer", content: "Answer in French." },
        { role: "user", content: "hi" },
      ],
    });
    expect(parsed.context.systemPrompt).toBe("Answer in French.");
    expect(parsed.context.messages.map((message) => message.role)).toEqual(["user"]);
  });

  it("notes the cache_control it cannot carry on a folded message", () => {
    const parsed = parse({
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: [{ type: "text", text: "House rules.", cache_control: { type: "ephemeral" } }] },
      ],
    });
    expect(parsed.dropped).toEqual([ANTHROPIC_DROPPED_FEATURES.cacheControl]);
  });

  it("is not itself a conversation: system alone leaves nothing to answer", () => {
    const error = refusal({ messages: [{ role: "system", content: "House rules." }] });
    expect(error.status).toBe(400);
    expect(error.message).toContain("At least one user or tool result message");
  });

  it("still refuses a role this wire has no meaning for, by name", () => {
    const error = refusal({ messages: [{ role: "tool", content: "x" }] });
    expect(error.status).toBe(400);
    expect(error.message).toBe('Unsupported message role "tool".');
  });

  it("refuses an image in a folded system message", () => {
    expect(
      refusal(
        {
          messages: [
            { role: "user", content: "hi" },
            {
              role: "system",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }],
            },
          ],
        },
        visionModel,
      ).message,
    ).toContain("user and tool-result content");
  });
});

describe("a max_tokens too small for the reasoning it was asked for", () => {
  const think = (over: Record<string, unknown>) => parse({ messages: [{ role: "user", content: "hi" }], ...over });

  it("names the budget when the ladder's own ask cannot fit under max_tokens", () => {
    expect(think({ max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 8192 } }).dropped).toContain(
      ANTHROPIC_DROPPED_FEATURES.reasoningBudget,
    );
  });

  it("says nothing when the budget and an answer both fit", () => {
    expect(think({ max_tokens: 32_000, thinking: { type: "enabled", budget_tokens: 8192 } }).dropped).toEqual([]);
    // The reserve is what separates the two: 4096 holds a 1024 budget and an
    // answer, and does not hold an 8192 one.
    expect(think({ max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 1024 } }).dropped).toEqual([]);
  });

  it("names it for an unbudgeted ask that leaves no room for an answer", () => {
    expect(think({ max_tokens: 24, thinking: { type: "adaptive" } }).dropped).toContain(
      ANTHROPIC_DROPPED_FEATURES.reasoningBudget,
    );
  });

  it("says nothing when thinking was turned off, however small the budget", () => {
    expect(think({ max_tokens: 24, thinking: { type: "disabled" } }).dropped).toEqual([]);
    expect(think({ max_tokens: 24 }).dropped).toEqual([]);
  });
});

describe("internal reply -> Anthropic Messages", () => {
  it("renders text, tool_use and the four usage fields without double-counting cache", () => {
    const body = renderAnthropicMessage({
      id: "msg_1",
      model: "openai/gpt-5",
      message: assistant(
        [
          { type: "text", text: "here" },
          { type: "toolCall", id: "toolu_9", name: "grep", arguments: { q: "x" } },
        ],
        "toolUse",
      ),
    });
    expect(body).toEqual({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "openai/gpt-5",
      content: [
        { type: "text", text: "here" },
        { type: "tool_use", id: "toolu_9", name: "grep", input: { q: "x" } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 2,
      },
    });
  });

  it("keeps an empty text block when there is neither text nor a tool call", () => {
    const body = renderAnthropicMessage({ id: "msg_2", model: "m", message: assistant([]) });
    expect(body.content).toEqual([{ type: "text", text: "" }]);
  });

  it("omits the text block when a tool call answered with no prose", () => {
    const body = renderAnthropicMessage({
      id: "msg_3",
      model: "m",
      message: assistant([{ type: "toolCall", id: "t", name: "n", arguments: {} }], "toolUse"),
    });
    expect(body.content).toEqual([{ type: "tool_use", id: "t", name: "n", input: {} }]);
  });

  it("maps every stop reason", () => {
    expect(anthropicStopReason(assistant([], "stop"))).toBe("end_turn");
    expect(anthropicStopReason(assistant([], "length"))).toBe("max_tokens");
    expect(anthropicStopReason(assistant([], "toolUse"))).toBe("tool_use");
  });

  it("maps token counts field for field", () => {
    expect(anthropicUsage(usage())).toEqual({
      input_tokens: 11,
      output_tokens: 7,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 2,
    });
  });

  it("shapes errors in Anthropic's own vocabulary", () => {
    expect(anthropicErrorBody(401, "no")).toEqual({
      type: "error",
      error: { type: "authentication_error", message: "no" },
    });
    expect(anthropicErrorBody(404, "no").error).toMatchObject({ type: "not_found_error" });
    expect(anthropicErrorBody(429, "no").error).toMatchObject({ type: "rate_limit_error" });
    expect(anthropicErrorBody(503, "no").error).toMatchObject({ type: "overloaded_error" });
    expect(anthropicErrorBody(500, "no").error).toMatchObject({ type: "api_error" });
  });

  it("recognises the reply whose whole budget went on thinking", () => {
    expect(isEmptyMaxTokensReply(assistant([], "length"))).toBe(true);
    expect(isEmptyMaxTokensReply(assistant([{ type: "text", text: "   " }], "length"))).toBe(true);
    // The controls: a truncated reply that said something is not empty, and an
    // empty reply that ended for another reason is not this.
    expect(isEmptyMaxTokensReply(assistant([{ type: "text", text: "half a sen" }], "length"))).toBe(false);
    expect(isEmptyMaxTokensReply(assistant([{ type: "toolCall", id: "t", name: "n", arguments: {} }], "length"))).toBe(
      false,
    );
    expect(isEmptyMaxTokensReply(assistant([], "stop"))).toBe(false);
  });
});

describe("internal stream -> Anthropic SSE", () => {
  function drive(events: AssistantMessageEvent[]): Array<Record<string, unknown>> {
    const renderer = new AnthropicStreamRenderer({ messageId: "msg_s", model: "openai/gpt-5" });
    const out = [...renderer.start()];
    for (const event of events) {
      out.push(...renderer.push(event));
    }
    return out;
  }

  const partial = assistant([]);

  it("emits the full text event sequence in order", () => {
    const frames = drive([
      { type: "start", partial },
      { type: "text_start", contentIndex: 0, partial },
      { type: "text_delta", contentIndex: 0, delta: "Hel", partial },
      { type: "text_delta", contentIndex: 0, delta: "lo", partial },
      { type: "text_end", contentIndex: 0, content: "Hello", partial },
      { type: "done", reason: "stop", message: assistant([{ type: "text", text: "Hello" }]) },
    ]);
    expect(frames.map((frame) => frame.type)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(frames[0]).toMatchObject({ message: { id: "msg_s", model: "openai/gpt-5", content: [] } });
    expect(frames[1]).toEqual({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    expect(frames[2]).toEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hel" },
    });
    expect(frames[5]).toEqual({
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    });
  });

  it("emits a tool call as start, one whole input_json_delta and stop", () => {
    const call: ToolCall = { type: "toolCall", id: "toolu_5", name: "grep", arguments: { q: "needle" } };
    const frames = drive([
      { type: "toolcall_start", contentIndex: 0, partial },
      { type: "toolcall_delta", contentIndex: 0, delta: '{"q"', partial },
      { type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
      { type: "done", reason: "toolUse", message: assistant([call], "toolUse") },
    ]);
    expect(frames.map((frame) => frame.type)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(frames[1]).toEqual({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_5", name: "grep", input: {} },
    });
    expect(frames[2]).toEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"q":"needle"}' },
    });
    expect(frames[4]).toMatchObject({ delta: { stop_reason: "tool_use" } });
  });

  it("carries thinking blocks through as thinking deltas", () => {
    const frames = drive([
      { type: "thinking_start", contentIndex: 0, partial },
      { type: "thinking_delta", contentIndex: 0, delta: "hmm", partial },
      { type: "thinking_end", contentIndex: 0, content: "hmm", partial },
    ]);
    expect(frames[1]).toEqual({
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    });
    expect(frames[2]).toEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "hmm" },
    });
    expect(frames[3]).toEqual({ type: "content_block_stop", index: 0 });
  });

  it("closes a block the provider left open, so a client is never left waiting", () => {
    const frames = drive([
      { type: "text_start", contentIndex: 0, partial },
      { type: "text_delta", contentIndex: 0, delta: "x", partial },
      { type: "done", reason: "stop", message: assistant([{ type: "text", text: "x" }]) },
    ]);
    expect(frames.map((frame) => frame.type)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    // The control: a stream that closed its own block gets exactly one stop.
    const closed = drive([
      { type: "text_start", contentIndex: 0, partial },
      { type: "text_end", contentIndex: 0, content: "", partial },
      { type: "done", reason: "stop", message: assistant([]) },
    ]);
    expect(closed.filter((frame) => frame.type === "content_block_stop")).toHaveLength(1);
  });

  it("frames an event with its name on the event line and no [DONE] sentinel", () => {
    // The Anthropic wire ends at message_stop. `data: [DONE]` is OpenAI's.
    expect(anthropicSseFrame({ type: "message_stop" })).toBe('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
});
