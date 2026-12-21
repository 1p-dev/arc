/**
 * Unit tests for openai-ws-stream.ts
 *
 * Covers:
 *  - Message format converters (convertMessagesToInputItems, convertTools)
 *  - Response → AssistantMessage parser (buildAssistantMessageFromResponse)
 *  - createOpenAIWebSocketStreamFn behaviour (connect, send, receive, fallback)
 *  - Session registry helpers (releaseWsSession, hasWsSession)
 */

import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { ResponseObject } from "./openai-ws-connection.js";
import {
  __testing as openAIWsStreamTesting,
  buildAssistantMessageFromResponse,
  convertMessagesToInputItems,
  convertTools,
  createOpenAIWebSocketStreamFn,
  describeProviderErrorFrame,
  hasWsSession,
  releaseWsSession,
} from "./openai-ws-stream.js";
import { __testing as extraParamsTesting, applyExtraParamsToAgent } from "./pi-embedded-runner/extra-params.js";
import { __testing as providerCapabilitiesTesting } from "./provider-capabilities.js";

// The models these tests name: fixture rows (test/helpers/models.ts). The stream
// reads one catalogue fact, the explicit prompt cache mode, which only the
// "cached" row declares and only while the fixture catalogue is installed.
const MODEL = fixtureModel("api-flagship");
const OTHER_MODEL = fixtureModel("api-mini");
const CACHED_MODEL = fixtureModel("player-one-fixture-l16/responses-cached");

// ─────────────────────────────────────────────────────────────────────────────
// Mock OpenAIWebSocketManager
// ─────────────────────────────────────────────────────────────────────────────

// We mock the entire openai-ws-connection module so no real WebSocket is opened.
const { MockManager } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require("node:events") as typeof import("node:events");
  type AnyFn = (...args: unknown[]) => void;

  // Shared mutable flag so inner class can see it
  let _globalConnectShouldFail = false;

  class MockManager extends EventEmitter {
    private _listeners: AnyFn[] = [];
    private _previousResponseId: string | null = null;
    private _connected = false;
    private _broken = false;

    sentEvents: unknown[] = [];
    connectCallCount = 0;
    closeCallCount = 0;

    // Allow tests to override connect/send behaviour
    connectShouldFail = false;
    sendShouldFail = false;

    get previousResponseId(): string | null {
      return this._previousResponseId;
    }

    async connect(_apiKey: string): Promise<void> {
      this.connectCallCount++;
      if (this.connectShouldFail || _globalConnectShouldFail) {
        throw new Error("Mock connect failure");
      }
      this._connected = true;
    }

    isConnected(): boolean {
      return this._connected && !this._broken;
    }

    send(event: unknown): void {
      if (!this._connected) {
        throw new Error("cannot send — not connected");
      }
      if (this.sendShouldFail) {
        throw new Error("Mock send failure");
      }
      this.sentEvents.push(event);
    }

    // The real manager has no warm-up since #851. The double keeps one that
    // records what a warm-up would send, so a warm-up anywhere in the stream
    // shows up in sentEvents instead of failing unseen.
    warmUp(params: { model: string }): void {
      this.sentEvents.push({ type: "response.create", generate: false, model: params.model });
      queueMicrotask(() => {
        this.simulateEvent({ type: "response.completed", response: makeResponseObject(`warmup-${Date.now()}`) });
      });
    }

    onMessage(handler: (event: unknown) => void): () => void {
      this._listeners.push(handler as AnyFn);
      return () => {
        this._listeners = this._listeners.filter((l) => l !== handler);
      };
    }

    close(): void {
      this.closeCallCount++;
      this._connected = false;
    }

    // Test helper: simulate WebSocket connection drop mid-request
    simulateClose(code = 1006, reason = "connection lost"): void {
      this._connected = false;
      this.emit("close", code, reason);
    }

    // Test helper: simulate a server event
    simulateEvent(event: unknown): void {
      for (const fn of this._listeners) {
        fn(event);
      }
    }

    // Test helper: simulate connection being broken
    simulateBroken(): void {
      this._connected = false;
      this._broken = true;
    }

    // Test helper: set the previous response ID as if a turn completed
    setPreviousResponseId(id: string): void {
      this._previousResponseId = id;
    }

    static lastInstance: MockManager | null = null;
    static instances: MockManager[] = [];

    static reset(): void {
      MockManager.lastInstance = null;
      MockManager.instances = [];
    }
  }

  // Patch constructor to track instances
  const OriginalMockManager = MockManager;
  class TrackedMockManager extends OriginalMockManager {
    constructor(...args: ConstructorParameters<typeof OriginalMockManager>) {
      super(...args);
      TrackedMockManager.lastInstance = this;
      TrackedMockManager.instances.push(this);
    }

    static lastInstance: TrackedMockManager | null = null;
    static instances: TrackedMockManager[] = [];

    /** Class-level flag: make ALL new instances fail on connect(). */
    static get globalConnectShouldFail(): boolean {
      return _globalConnectShouldFail;
    }
    static set globalConnectShouldFail(v: boolean) {
      _globalConnectShouldFail = v;
    }

    static reset(): void {
      TrackedMockManager.lastInstance = null;
      TrackedMockManager.instances = [];
      _globalConnectShouldFail = false;
    }
  }

  return { MockManager: TrackedMockManager };
});

// Track if streamSimple (HTTP fallback) was called
const streamSimpleCalls: Array<{ model: unknown; context: unknown }> = [];
const mockStreamSimple = vi.fn((model: unknown, context: unknown) => {
  streamSimpleCalls.push({ model, context });
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const msg = makeFakeAssistantMessage("http fallback response");
    stream.push({ type: "done", reason: "stop", message: msg });
    stream.end();
  });
  return stream;
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Resolve a StreamFn return value (which may be a Promise) to an AsyncIterable. */
async function resolveStream(
  stream: ReturnType<ReturnType<typeof createOpenAIWebSocketStreamFn>>,
): Promise<AsyncIterable<unknown>> {
  return stream instanceof Promise ? await stream : stream;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

type FakeMessage =
  | { role: "user"; content: string | unknown[]; timestamp: number }
  | {
      role: "assistant";
      content: unknown[];
      phase?: "commentary" | "final_answer";
      stopReason: string;
      api: string;
      provider: string;
      model: string;
      usage: unknown;
      timestamp: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: unknown[];
      isError: boolean;
      timestamp: number;
    };

function userMsg(text: string): FakeMessage {
  return { role: "user", content: text, timestamp: 0 };
}

function assistantMsg(
  textBlocks: string[],
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [],
  phase?: "commentary" | "final_answer",
): FakeMessage {
  const content: unknown[] = [];
  for (const t of textBlocks) {
    content.push({ type: "text", text: t });
  }
  for (const tc of toolCalls) {
    content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.args });
  }
  return {
    role: "assistant",
    content,
    phase,
    stopReason: toolCalls.length > 0 ? "toolUse" : "stop",
    api: "openai-responses",
    provider: "openai",
    model: MODEL.id,
    usage: {},
    timestamp: 0,
  };
}

function toolResultMsg(callId: string, output: string): FakeMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: "test_tool",
    content: [{ type: "text", text: output }],
    isError: false,
    timestamp: 0,
  };
}

function makeFakeAssistantMessage(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    stopReason: "stop" as const,
    api: "openai-responses",
    provider: "openai",
    model: MODEL.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  };
}

function makeResponseObject(
  id: string,
  outputText?: string,
  toolCallName?: string,
  phase?: "commentary" | "final_answer",
): ResponseObject {
  const output: ResponseObject["output"] = [];
  if (outputText) {
    output.push({
      type: "message",
      id: "item_1",
      role: "assistant",
      content: [{ type: "output_text", text: outputText }],
      phase,
    });
  }
  if (toolCallName) {
    output.push({
      type: "function_call",
      id: "item_2",
      call_id: "call_abc",
      name: toolCallName,
      arguments: '{"arg":"value"}',
    });
  }
  return {
    id,
    object: "response",
    created_at: Date.now(),
    status: "completed",
    model: MODEL.id,
    output,
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Test suite
// ─────────────────────────────────────────────────────────────────────────────

describe("convertTools", () => {
  it("returns empty array for undefined tools", () => {
    expect(convertTools(undefined)).toEqual([]);
  });

  it("returns empty array for empty tools", () => {
    expect(convertTools([])).toEqual([]);
  });

  it("converts tools to FunctionToolDefinition format", () => {
    const tools = [
      {
        name: "exec",
        description: "Run a command",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
    ];
    const result = convertTools(tools as unknown as Parameters<typeof convertTools>[0]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      type: "function",
      name: "exec",
      description: "Run a command",
      parameters: { type: "object", properties: { cmd: { type: "string" } } },
      strict: false,
    });
  });

  it("handles tools without description", () => {
    const tools = [{ name: "ping", description: "", parameters: {} }];
    const result = convertTools(tools as Parameters<typeof convertTools>[0]);
    expect(result[0]?.name).toBe("ping");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("convertMessagesToInputItems", () => {
  it("converts a simple user text message", () => {
    const items = convertMessagesToInputItems([userMsg("Hello!")] as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "message", role: "user", content: "Hello!" });
  });

  it("converts an assistant text-only message", () => {
    const items = convertMessagesToInputItems([assistantMsg(["Hi there."])] as Parameters<
      typeof convertMessagesToInputItems
    >[0]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "message", role: "assistant", content: "Hi there." });
  });

  it("preserves assistant phase on replayed assistant messages", () => {
    const items = convertMessagesToInputItems([assistantMsg(["Working on it."], [], "commentary")] as Parameters<
      typeof convertMessagesToInputItems
    >[0]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: "message",
      role: "assistant",
      content: "Working on it.",
      phase: "commentary",
    });
  });

  it("converts an assistant message with a tool call", () => {
    const msg = assistantMsg(["Let me run that."], [{ id: "call_1", name: "exec", args: { cmd: "ls" } }]);
    const items = convertMessagesToInputItems([msg] as unknown as Parameters<typeof convertMessagesToInputItems>[0]);
    // Should produce a text message and a function_call item
    const textItem = items.find((i) => i.type === "message");
    const fcItem = items.find((i) => i.type === "function_call");
    expect(textItem).toBeDefined();
    expect(fcItem).toMatchObject({
      type: "function_call",
      call_id: "call_1",
      name: "exec",
    });
    expect(textItem).not.toHaveProperty("phase");
    const fc = fcItem as { arguments: string };
    expect(JSON.parse(fc.arguments)).toEqual({ cmd: "ls" });
  });

  it("preserves assistant phase on commentary text before tool calls", () => {
    const msg = assistantMsg(["Let me run that."], [{ id: "call_1", name: "exec", args: { cmd: "ls" } }], "commentary");
    const items = convertMessagesToInputItems([msg] as Parameters<typeof convertMessagesToInputItems>[0]);
    const textItem = items.find((i) => i.type === "message");
    expect(textItem).toMatchObject({
      type: "message",
      role: "assistant",
      content: "Let me run that.",
      phase: "commentary",
    });
  });

  it("preserves assistant phase from textSignature metadata without local phase field", () => {
    const msg = {
      role: "assistant" as const,
      content: [
        {
          type: "text" as const,
          text: "Working on it.",
          textSignature: JSON.stringify({ v: 1, id: "msg_sig", phase: "commentary" }),
        },
      ],
      stopReason: "stop",
      api: "openai-responses",
      provider: "openai",
      model: MODEL.id,
      usage: {},
      timestamp: 0,
    };
    const items = convertMessagesToInputItems([msg] as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: "message",
      role: "assistant",
      content: "Working on it.",
      phase: "commentary",
    });
  });

  it("converts a tool result message", () => {
    const items = convertMessagesToInputItems([toolResultMsg("call_1", "file.txt")] as Parameters<
      typeof convertMessagesToInputItems
    >[0]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: "function_call_output",
      call_id: "call_1",
      output: "file.txt",
    });
  });

  it("drops tool result messages with empty tool call id", () => {
    const msg = {
      role: "toolResult" as const,
      toolCallId: "   ",
      toolName: "test_tool",
      content: [{ type: "text", text: "output" }],
      isError: false,
      timestamp: 0,
    };
    const items = convertMessagesToInputItems([msg] as unknown as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items).toEqual([]);
  });

  it("falls back to toolUseId when toolCallId is missing", () => {
    const msg = {
      role: "toolResult" as const,
      toolUseId: "call_from_tool_use",
      toolName: "test_tool",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 0,
    };
    const items = convertMessagesToInputItems([msg] as unknown as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: "function_call_output",
      call_id: "call_from_tool_use",
      output: "ok",
    });
  });

  it("converts a full multi-turn conversation", () => {
    const messages: FakeMessage[] = [
      userMsg("Run ls"),
      assistantMsg([], [{ id: "call_1", name: "exec", args: { cmd: "ls" } }]),
      toolResultMsg("call_1", "file.txt\nfoo.ts"),
    ];
    const items = convertMessagesToInputItems(messages as Parameters<typeof convertMessagesToInputItems>[0]);

    const userItem = items.find((i) => i.type === "message" && (i as { role?: string }).role === "user");
    const fcItem = items.find((i) => i.type === "function_call");
    const outputItem = items.find((i) => i.type === "function_call_output");

    expect(userItem).toBeDefined();
    expect(fcItem).toBeDefined();
    expect(outputItem).toBeDefined();
  });

  it("handles assistant messages with only tool calls (no text)", () => {
    const msg = assistantMsg([], [{ id: "call_2", name: "read", args: { path: "/etc/hosts" } }]);
    const items = convertMessagesToInputItems([msg] as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("function_call");
  });

  it("drops assistant tool calls with empty ids", () => {
    const msg = assistantMsg([], [{ id: "   ", name: "read", args: { path: "/tmp/a" } }]);
    const items = convertMessagesToInputItems([msg] as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items).toEqual([]);
  });

  it("skips thinking blocks in assistant messages", () => {
    const msg = {
      role: "assistant" as const,
      content: [
        { type: "thinking", thinking: "internal reasoning..." },
        { type: "text", text: "Here is my answer." },
      ],
      stopReason: "stop",
      api: "openai-responses",
      provider: "openai",
      model: MODEL.id,
      usage: {},
      timestamp: 0,
    };
    const items = convertMessagesToInputItems([msg] as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items).toHaveLength(1);
    expect((items[0] as { content?: unknown }).content).toBe("Here is my answer.");
  });

  it("replays reasoning blocks from thinking signatures", () => {
    const msg = {
      role: "assistant" as const,
      content: [
        {
          type: "thinking" as const,
          thinking: "internal reasoning...",
          thinkingSignature: JSON.stringify({
            type: "reasoning",
            id: "rs_test",
            summary: [],
          }),
        },
        { type: "text" as const, text: "Here is my answer." },
      ],
      stopReason: "stop",
      api: "openai-responses",
      provider: "openai",
      model: MODEL.id,
      usage: {},
      timestamp: 0,
    };
    const items = convertMessagesToInputItems([msg] as Parameters<typeof convertMessagesToInputItems>[0]);
    expect(items.map((item) => item.type)).toEqual(["reasoning", "message"]);
  });

  it("returns empty array for empty messages", () => {
    expect(convertMessagesToInputItems([])).toEqual([]);
  });

  // Signed or encrypted reasoning is replayed only to the model that made it, as pi-ai's `transformMessages` does on
  // the HTTP path: provider, api and model id must all match.
  describe("reasoning from another model", () => {
    const reasoningFrom = (model: { provider: string; api: string; id: string }) => ({
      role: "assistant" as const,
      content: [
        {
          type: "thinking" as const,
          thinking: "",
          thinkingSignature: JSON.stringify({
            type: "reasoning",
            id: "rs_from_a",
            summary: [],
            encrypted_content: "fixture-encrypted-reasoning",
          }),
        },
        { type: "text" as const, text: "Here is my answer." },
      ],
      stopReason: "stop",
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {},
      timestamp: 0,
    });
    const modelA = { provider: "openai", api: "openai-responses", id: MODEL.id, input: ["text"] };
    const modelB = { ...modelA, id: OTHER_MODEL.id };
    type Messages = Parameters<typeof convertMessagesToInputItems>[0];

    it("is replayed to the model that made it", () => {
      const items = convertMessagesToInputItems([reasoningFrom(modelA)] as Messages, modelA);
      expect(items.map((item) => item.type)).toEqual(["reasoning", "message"]);
      expect(items[0]).toMatchObject({ type: "reasoning", encrypted_content: "fixture-encrypted-reasoning" });
    });

    it("is not replayed to another model id", () => {
      const items = convertMessagesToInputItems([reasoningFrom(modelA)] as Messages, modelB);
      expect(items).toEqual([{ type: "message", role: "assistant", content: "Here is my answer." }]);
    });

    it("is not replayed across another provider or api of the same model id", () => {
      for (const target of [
        { ...modelA, provider: "openai-codex" },
        { ...modelA, api: "openai-completions" },
      ]) {
        const items = convertMessagesToInputItems([reasoningFrom(modelA)] as Messages, target);
        expect(items.map((item) => item.type)).toEqual(["message"]);
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("buildAssistantMessageFromResponse", () => {
  const modelInfo = { api: "openai-responses", provider: "openai", id: MODEL.id };

  it("extracts text content from a message output item", () => {
    const response = makeResponseObject("resp_1", "Hello from assistant");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.content).toHaveLength(1);
    const textBlock = msg.content[0] as { type: string; text: string };
    expect(textBlock.type).toBe("text");
    expect(textBlock.text).toBe("Hello from assistant");
  });

  it("sets stopReason to 'stop' for text-only responses", () => {
    const response = makeResponseObject("resp_1", "Just text");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.stopReason).toBe("stop");
  });

  it("extracts tool call from function_call output item", () => {
    const response = makeResponseObject("resp_2", undefined, "exec");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    const tc = msg.content.find((c) => c.type === "toolCall") as {
      type: string;
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    };
    expect(tc).toBeDefined();
    expect(tc.name).toBe("exec");
    expect(tc.id).toBe("call_abc");
    expect(tc.arguments).toEqual({ arg: "value" });
  });

  it("sets stopReason to 'toolUse' when tool calls are present", () => {
    const response = makeResponseObject("resp_3", undefined, "exec");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.stopReason).toBe("toolUse");
  });

  it("includes both text and tool calls when both present", () => {
    const response = makeResponseObject("resp_4", "Running...", "exec");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.content.some((c) => c.type === "text")).toBe(true);
    expect(msg.content.some((c) => c.type === "toolCall")).toBe(true);
    expect(msg.stopReason).toBe("toolUse");
  });

  it("maps usage tokens correctly", () => {
    const response = makeResponseObject("resp_5", "Hello");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.usage.input).toBe(100);
    expect(msg.usage.output).toBe(50);
    expect(msg.usage.totalTokens).toBe(150);
  });

  it("separates cached reads and writes from uncached input usage", () => {
    const response = makeResponseObject("resp_cache_usage", "Hello");
    response.usage = {
      input_tokens: 200,
      output_tokens: 20,
      total_tokens: 220,
      input_tokens_details: {
        cached_tokens: 80,
        cache_write_tokens: 40,
      },
    };
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.usage).toMatchObject({
      input: 80,
      output: 20,
      cacheRead: 80,
      cacheWrite: 40,
      totalTokens: 220,
    });
  });

  it("sets model/provider/api from modelInfo", () => {
    const response = makeResponseObject("resp_6", "Hi");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.api).toBe("openai-responses");
    expect(msg.provider).toBe("openai");
    expect(msg.model).toBe(MODEL.id);
  });

  it("handles empty output gracefully", () => {
    const response = makeResponseObject("resp_7");
    const msg = buildAssistantMessageFromResponse(response, modelInfo);
    expect(msg.content).toEqual([]);
    expect(msg.stopReason).toBe("stop");
  });

  it("preserves phase from assistant message output items", () => {
    const response = makeResponseObject("resp_8", "Final answer", undefined, "final_answer");
    const msg = buildAssistantMessageFromResponse(response, modelInfo) as {
      phase?: string;
      content: Array<{ type: string; text?: string }>;
    };
    expect(msg.phase).toBe("final_answer");
    expect(msg.content[0]?.text).toBe("Final answer");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenAIWebSocketStreamFn", () => {
  const modelStub = {
    api: "openai-responses",
    provider: "openai",
    id: MODEL.id,
    contextWindow: 128000,
    maxTokens: 4096,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    name: MODEL.row.name,
  };

  const contextStub = {
    systemPrompt: "You are helpful.",
    messages: [userMsg("Hello!") as Parameters<typeof convertMessagesToInputItems>[0][number]],
    tools: [],
  };

  async function captureFirstPayload(params: {
    sessionId: string;
    model?: typeof modelStub;
    options?: Parameters<ReturnType<typeof createOpenAIWebSocketStreamFn>>[2];
  }): Promise<Record<string, unknown>> {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", params.sessionId);
    try {
      const stream = streamFn(
        (params.model ?? modelStub) as Parameters<typeof streamFn>[0],
        contextStub as Parameters<typeof streamFn>[1],
        params.options,
      );
      await new Promise((resolve) => setImmediate(resolve));
      const manager = MockManager.lastInstance!;
      manager.simulateEvent({
        type: "response.completed",
        response: makeResponseObject(`resp_${params.sessionId}`, "ok"),
      });
      for await (const _ of await resolveStream(stream)) {
        // consume
      }
      return manager.sentEvents[0] as Record<string, unknown>;
    } finally {
      releaseWsSession(params.sessionId);
    }
  }

  beforeEach(() => {
    MockManager.reset();
    streamSimpleCalls.length = 0;
    openAIWsStreamTesting.setDepsForTest({
      createManager: (() => new MockManager()) as never,
      streamSimple: mockStreamSimple,
    });
  });

  afterEach(() => {
    // Clean up any sessions created in tests to avoid cross-test pollution
    MockManager.instances.forEach((_, i) => {
      // Session IDs used in tests follow a predictable pattern
      releaseWsSession(`test-session-${i}`);
    });
    releaseWsSession("sess-1");
    releaseWsSession("sess-2");
    releaseWsSession("sess-fallback");
    releaseWsSession("sess-incremental");
    releaseWsSession("sess-full");
    releaseWsSession("sess-phase");
    releaseWsSession("sess-tools");
    releaseWsSession("sess-store-default");
    releaseWsSession("sess-store-compat");
    releaseWsSession("sess-max-tokens-zero");
    openAIWsStreamTesting.setDepsForTest();
  });

  it("connects to the WebSocket on first call", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-1");
    const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], contextStub as Parameters<typeof streamFn>[1]);

    // Give the microtask queue time to run
    await new Promise((r) => setImmediate(r));

    const manager = MockManager.lastInstance;
    expect(manager?.connectCallCount).toBe(1);
    // Consume stream to avoid dangling promise
    void resolveStream(stream);
  });

  it("sends a response.create event on first turn (full context)", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-full");
    const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], contextStub as Parameters<typeof streamFn>[1]);

    const completed = new Promise<void>((res, rej) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          const manager = MockManager.lastInstance!;

          // Simulate the server completing the response
          manager.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp_1", "Hello!"),
          });

          for await (const _ of await resolveStream(stream)) {
            // consume events
          }
          res();
        } catch (e) {
          rej(e);
        }
      });
    });

    await completed;

    const manager = MockManager.lastInstance!;
    expect(manager.sentEvents).toHaveLength(1);
    const sent = manager.sentEvents[0] as { type: string; model: string; input: unknown[] };
    expect(sent.type).toBe("response.create");
    expect(sent.model).toBe(MODEL.id);
    expect(Array.isArray(sent.input)).toBe(true);
  });

  it("uses a stable per-session prompt cache key by default", async () => {
    const sent = await captureFirstPayload({ sessionId: "sess-cache-default" });
    expect(sent.prompt_cache_key).toBe("sess-cache-default");
    expect(sent).not.toHaveProperty("prompt_cache_retention");
    expect(sent).not.toHaveProperty("prompt_cache_options");
  });

  it("maps long retention to the legacy 24-hour field for a model without the explicit cache mode", async () => {
    const sent = await captureFirstPayload({
      sessionId: "sess-cache-long",
      options: { cacheRetention: "long" },
    });
    expect(sent.prompt_cache_key).toBe("sess-cache-long");
    expect(sent.prompt_cache_retention).toBe("24h");
    expect(sent).not.toHaveProperty("prompt_cache_options");
  });

  // The catalogue decides (compat.supportsExplicitPromptCacheMode), so these
  // run on the fixture catalogue, where only the "cached" row declares it.
  describe("a model the catalogue marks for the explicit cache mode", () => {
    useFixtureCatalogue();
    const cachedModelStub = {
      ...modelStub,
      provider: CACHED_MODEL.provider,
      id: CACHED_MODEL.id,
      name: CACHED_MODEL.row.name,
    };

    it("is the only row that declares it", () => {
      expect(CACHED_MODEL.row.compat?.supportsExplicitPromptCacheMode).toBe(true);
      expect(MODEL.row.compat?.supportsExplicitPromptCacheMode).toBeUndefined();
    });

    it("uses current cache options and a stable explicit breakpoint", async () => {
      const sent = await captureFirstPayload({
        sessionId: "sess-cache-current",
        model: cachedModelStub,
      });
      expect(sent.prompt_cache_key).toBe("sess-cache-current");
      expect(sent.prompt_cache_options).toEqual({ mode: "implicit", ttl: "30m" });
      expect(sent).not.toHaveProperty("prompt_cache_retention");
      const input = sent.input as Array<{ content?: unknown }>;
      expect(input[0]?.content).toEqual([
        {
          type: "input_text",
          text: "Hello!",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ]);
    });

    it("preserves configured 24-hour retention with the current cache options", async () => {
      const sent = await captureFirstPayload({
        sessionId: "sess-cache-current-long",
        model: cachedModelStub,
        options: { cacheRetention: "long" },
      });
      expect(sent.prompt_cache_key).toBe("sess-cache-current-long");
      expect(sent.prompt_cache_options).toEqual({ mode: "implicit", ttl: "30m" });
      expect(sent.prompt_cache_retention).toBe("24h");
    });

    it("disables cache writes when cache retention is none", async () => {
      const sent = await captureFirstPayload({
        sessionId: "sess-cache-none",
        model: cachedModelStub,
        options: { cacheRetention: "none" },
      });
      expect(sent).not.toHaveProperty("prompt_cache_key");
      expect(sent.prompt_cache_options).toEqual({ mode: "explicit" });
      expect(sent).not.toHaveProperty("prompt_cache_retention");
      const input = sent.input as Array<{ content?: unknown }>;
      expect(input[0]?.content).toBe("Hello!");
    });
  });

  it("includes store:false by default", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-store-default");
    const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], contextStub as Parameters<typeof streamFn>[1]);

    const completed = new Promise<void>((res, rej) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          const manager = MockManager.lastInstance!;
          manager.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp_store_default", "ok"),
          });
          for await (const _ of await resolveStream(stream)) {
            // consume
          }
          res();
        } catch (e) {
          rej(e);
        }
      });
    });
    await completed;

    const sent = MockManager.lastInstance!.sentEvents[0] as Record<string, unknown>;
    expect(sent.store).toBe(false);
  });

  it("omits store when compat.supportsStore is false (#39086)", async () => {
    releaseWsSession("sess-store-compat");
    const noStoreModel = {
      ...modelStub,
      compat: { supportsStore: false },
    };
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-store-compat");
    const stream = streamFn(
      noStoreModel as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
    );

    const completed = new Promise<void>((res, rej) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          const manager = MockManager.lastInstance!;
          manager.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp_no_store", "ok"),
          });
          for await (const _ of await resolveStream(stream)) {
            // consume
          }
          res();
        } catch (e) {
          rej(e);
        }
      });
    });
    await completed;

    const sent = MockManager.lastInstance!.sentEvents[0] as Record<string, unknown>;
    expect(sent).not.toHaveProperty("store");
  });

  it("emits an AssistantMessage on response.completed", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-2");
    const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], contextStub as Parameters<typeof streamFn>[1]);

    const events: unknown[] = [];
    const done = (async () => {
      for await (const ev of await resolveStream(stream)) {
        events.push(ev);
      }
    })();

    await new Promise((r) => setImmediate(r));
    const manager = MockManager.lastInstance!;
    manager.simulateEvent({
      type: "response.completed",
      response: makeResponseObject("resp_hello", "Hello back!"),
    });

    await done;

    const doneEvent = events.find((e) => (e as { type?: string }).type === "done") as
      | {
          type: string;
          reason: string;
          message: { content: Array<{ text: string }> };
        }
      | undefined;
    expect(doneEvent).toBeDefined();
    expect(doneEvent?.message.content[0]?.text).toBe("Hello back!");
  });

  it("keeps assistant phase on completed WebSocket responses", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-phase");
    const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], contextStub as Parameters<typeof streamFn>[1]);

    const events: unknown[] = [];
    const done = (async () => {
      for await (const ev of await resolveStream(stream)) {
        events.push(ev);
      }
    })();

    await new Promise((r) => setImmediate(r));
    const manager = MockManager.lastInstance!;
    manager.simulateEvent({
      type: "response.completed",
      response: makeResponseObject("resp_phase", "Working...", "exec", "commentary"),
    });

    await done;

    const doneEvent = events.find((e) => (e as { type?: string }).type === "done") as
      | {
          type: string;
          reason: string;
          message: { phase?: string; stopReason: string };
        }
      | undefined;
    expect(doneEvent?.message.phase).toBe("commentary");
    expect(doneEvent?.message.stopReason).toBe("toolUse");
  });

  it("falls back to HTTP when WebSocket connect fails (session pre-broken via flag)", async () => {
    // Set the class-level flag BEFORE calling streamFn so the new instance
    // fails on connect().  We patch the static default via MockManager directly.
    MockManager.globalConnectShouldFail = true;

    try {
      const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-fallback");
      const stream = streamFn(
        modelStub as Parameters<typeof streamFn>[0],
        contextStub as Parameters<typeof streamFn>[1],
      );

      // Consume — should fall back to HTTP (streamSimple mock).
      const messages: unknown[] = [];
      for await (const ev of await resolveStream(stream)) {
        messages.push(ev);
      }

      // streamSimple was called as part of HTTP fallback
      expect(streamSimpleCalls.length).toBeGreaterThanOrEqual(1);

      // manager.close() must be called to cancel background reconnect attempts
      expect(MockManager.lastInstance!.closeCallCount).toBeGreaterThanOrEqual(1);
    } finally {
      MockManager.globalConnectShouldFail = false;
    }
  });

  it("tracks previous_response_id across turns (incremental send)", async () => {
    const sessionId = "sess-incremental";
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", sessionId);

    // ── Turn 1: full context ─────────────────────────────────────────────
    const ctx1 = {
      systemPrompt: "You are helpful.",
      messages: [userMsg("Run ls")] as Parameters<typeof convertMessagesToInputItems>[0],
      tools: [],
    };

    const stream1 = streamFn(modelStub as Parameters<typeof streamFn>[0], ctx1 as Parameters<typeof streamFn>[1]);

    const events1: unknown[] = [];
    const done1 = (async () => {
      for await (const ev of await resolveStream(stream1)) {
        events1.push(ev);
      }
    })();

    await new Promise((r) => setImmediate(r));
    const manager = MockManager.lastInstance!;

    // Server responds with a tool call
    const turn1Response = makeResponseObject("resp_turn1", undefined, "exec");
    manager.setPreviousResponseId("resp_turn1");
    manager.simulateEvent({ type: "response.completed", response: turn1Response });
    await done1;

    // ── Turn 2: incremental (tool results only) ───────────────────────────
    const ctx2 = {
      systemPrompt: "You are helpful.",
      messages: [
        userMsg("Run ls"),
        assistantMsg([], [{ id: "call_1", name: "exec", args: { cmd: "ls" } }]),
        toolResultMsg("call_1", "file.txt"),
      ] as Parameters<typeof convertMessagesToInputItems>[0],
      tools: [],
    };

    const stream2 = streamFn(modelStub as Parameters<typeof streamFn>[0], ctx2 as Parameters<typeof streamFn>[1]);

    const events2: unknown[] = [];
    const done2 = (async () => {
      for await (const ev of await resolveStream(stream2)) {
        events2.push(ev);
      }
    })();

    await new Promise((r) => setImmediate(r));
    manager.simulateEvent({
      type: "response.completed",
      response: makeResponseObject("resp_turn2", "Here are the files."),
    });
    await done2;

    // Turn 2 should have sent previous_response_id and only tool results
    expect(manager.sentEvents).toHaveLength(2);
    const sent2 = manager.sentEvents[1] as {
      previous_response_id?: string;
      input: Array<{ type: string }>;
    };
    expect(sent2.previous_response_id).toBe("resp_turn1");
    // Input should only contain tool results, not the full history
    const inputTypes = (sent2.input ?? []).map((i) => i.type);
    expect(inputTypes.every((t) => t === "function_call_output")).toBe(true);
    expect(inputTypes).toHaveLength(1);
  });

  it("does not send another model's encrypted reasoning in a whole request", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-other-model-reasoning");
    const fromOther: FakeMessage = {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: "",
          thinkingSignature: JSON.stringify({
            type: "reasoning",
            id: "rs_other",
            summary: [],
            encrypted_content: "fixture-encrypted-reasoning",
          }),
        },
        { type: "text", text: "Earlier answer." },
      ],
      stopReason: "stop",
      api: "openai-responses",
      provider: "openai",
      model: OTHER_MODEL.id,
      usage: {},
      timestamp: 0,
    };
    const context = {
      systemPrompt: "You are helpful.",
      messages: [userMsg("Hi"), fromOther, userMsg("Again")],
      tools: [],
    };
    const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], context as Parameters<typeof streamFn>[1]);
    await new Promise((r) => setImmediate(r));
    const manager = MockManager.lastInstance!;
    manager.simulateEvent({ type: "response.completed", response: makeResponseObject("resp_other", "ok") });
    for await (const _ of await resolveStream(stream)) {
      // consume
    }
    const sent = manager.sentEvents[0] as { input: Array<Record<string, unknown>> };
    expect(sent.input.map((item) => item.type)).toEqual(["message", "message", "message"]);
    expect(JSON.stringify(sent.input)).not.toContain("fixture-encrypted-reasoning");
  });

  describe("what a request on the chain sends", () => {
    /**
     * The first request sends "Run ls" and the server answers it with a tool
     * call; the second request's messages are `second`. Returns the second
     * request as it was sent.
     */
    async function secondRequest(second: FakeMessage[]) {
      const sessionId = "sess-incremental";
      const streamFn = createOpenAIWebSocketStreamFn("sk-test", sessionId);
      const send = async (messages: FakeMessage[], response: ResponseObject) => {
        const context = { systemPrompt: "You are helpful.", messages, tools: [] };
        const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], context as Parameters<typeof streamFn>[1]);
        await new Promise((r) => setImmediate(r));
        const manager = MockManager.lastInstance!;
        manager.setPreviousResponseId(response.id);
        manager.simulateEvent({ type: "response.completed", response });
        for await (const _ of await resolveStream(stream)) {
          // consume
        }
      };
      await send([userMsg("Run ls")], makeResponseObject("resp_turn1", undefined, "exec"));
      await send(second, makeResponseObject("resp_turn2", "Here are the files."));
      const manager = MockManager.lastInstance!;
      expect(manager.sentEvents).toHaveLength(2);
      return manager.sentEvents[1] as { previous_response_id?: string; input: Array<Record<string, unknown>> };
    }

    const reply = () => assistantMsg([], [{ id: "call_1", name: "exec", args: { cmd: "ls" } }]);

    describe("after a model change", () => {
      /** Two requests on one session: the first to `first`, the second to `second`; returns the second as sent. */
      async function acrossModels(
        first: typeof modelStub,
        second: typeof modelStub,
        messages: (replyModel: string) => FakeMessage[],
      ) {
        const sessionId = `sess-switch-${first.id}-${second.id}-${first.provider}-${second.provider}`;
        const streamFn = createOpenAIWebSocketStreamFn("sk-test", sessionId);
        const send = async (model: typeof modelStub, msgs: FakeMessage[], response: ResponseObject) => {
          const context = { systemPrompt: "You are helpful.", messages: msgs, tools: [] };
          const stream = streamFn(model as Parameters<typeof streamFn>[0], context as Parameters<typeof streamFn>[1]);
          await new Promise((r) => setImmediate(r));
          const manager = MockManager.lastInstance!;
          manager.setPreviousResponseId(response.id);
          manager.simulateEvent({ type: "response.completed", response });
          for await (const _ of await resolveStream(stream)) {
            // consume
          }
        };
        await send(first, [userMsg("Think about it")], makeResponseObject("resp_first", "Thought."));
        await send(second, messages(first.id), makeResponseObject("resp_second", "Again."));
        const manager = MockManager.lastInstance!;
        expect(manager.sentEvents).toHaveLength(2);
        return manager.sentEvents[1] as { previous_response_id?: string; input: Array<Record<string, unknown>> };
      }

      /** The first request's reply as the transcript keeps it, with its encrypted reasoning. */
      const reasoningReply = (model: typeof modelStub): FakeMessage => ({
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "",
            thinkingSignature: JSON.stringify({
              type: "reasoning",
              id: "rs_first",
              summary: [],
              encrypted_content: "fixture-encrypted-first-model",
            }),
          },
          { type: "text", text: "Thought." },
        ],
        stopReason: "stop",
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {},
        timestamp: 0,
      });
      const other = { ...modelStub, id: OTHER_MODEL.id, name: OTHER_MODEL.row.name };

      it("chains a next turn to the same model", async () => {
        const sent = await acrossModels(modelStub, modelStub, () => [
          userMsg("Think about it"),
          reasoningReply(modelStub),
          userMsg("and again"),
        ]);
        expect(sent.previous_response_id).toBe("resp_first");
        expect(sent.input).toEqual([{ type: "message", role: "user", content: "and again" }]);
      });

      it("does not chain a next turn to another model, and sends the whole transcript", async () => {
        const sent = await acrossModels(modelStub, other, () => [
          userMsg("Think about it"),
          reasoningReply(modelStub),
          userMsg("and again"),
        ]);
        expect(sent).not.toHaveProperty("previous_response_id");
        expect(sent.input).toEqual([
          { type: "message", role: "user", content: "Think about it" },
          { type: "message", role: "assistant", content: "Thought." },
          { type: "message", role: "user", content: "and again" },
        ]);
        expect(JSON.stringify(sent)).not.toContain("fixture-encrypted-first-model");
      });

      it("does not chain across another provider of the same model id", async () => {
        const sent = await acrossModels(modelStub, { ...modelStub, provider: "openai-codex" }, () => [
          userMsg("Think about it"),
          reasoningReply(modelStub),
          userMsg("and again"),
        ]);
        expect(sent).not.toHaveProperty("previous_response_id");
        expect(JSON.stringify(sent)).not.toContain("fixture-encrypted-first-model");
      });
    });

    it("sends a message steered in after the tool results, chained to the reply they answer", async () => {
      const sent = await secondRequest([
        userMsg("Run ls"),
        reply(),
        toolResultMsg("call_1", "file.txt"),
        userMsg("and the hidden files too"),
      ]);

      expect(sent.previous_response_id).toBe("resp_turn1");
      expect(sent.input).toEqual([
        expect.objectContaining({ type: "function_call_output", call_id: "call_1", output: "file.txt" }),
        { type: "message", role: "user", content: "and the hidden files too" },
      ]);
    });

    it("sends a message that follows a reply with no tool calls, chained to that reply", async () => {
      const sent = await secondRequest([userMsg("Run ls"), assistantMsg(["Done."]), userMsg("now count them")]);

      expect(sent.previous_response_id).toBe("resp_turn1");
      expect(sent.input).toEqual([{ type: "message", role: "user", content: "now count them" }]);
    });

    it("sends a whole request, unchained, when its new messages do not start with the reply", async () => {
      // The history was rewritten under the chain: what follows the first request is not its reply.
      const sent = await secondRequest([userMsg("a summary of the work"), userMsg("carry on")]);

      expect(sent).not.toHaveProperty("previous_response_id");
      expect(sent.input).toEqual([
        { type: "message", role: "user", content: "a summary of the work" },
        { type: "message", role: "user", content: "carry on" },
      ]);
    });

    it("sends a whole request, unchained, when a second reply follows the one the server holds", async () => {
      const sent = await secondRequest([
        userMsg("Run ls"),
        reply(),
        toolResultMsg("call_1", "file.txt"),
        assistantMsg(["a reply the server never sent"]),
        userMsg("go on"),
      ]);

      expect(sent).not.toHaveProperty("previous_response_id");
      expect(sent.input).toHaveLength(5);
    });
  });

  it("sends instructions (system prompt) in each request", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-tools");
    const ctx = {
      systemPrompt: "Be concise.",
      messages: [userMsg("Hello")] as Parameters<typeof convertMessagesToInputItems>[0],
      tools: [{ name: "exec", description: "run", parameters: {} }],
    };

    const stream = streamFn(modelStub as Parameters<typeof streamFn>[0], ctx as Parameters<typeof streamFn>[1]);

    await new Promise((r) => setImmediate(r));
    const manager = MockManager.lastInstance!;
    manager.simulateEvent({
      type: "response.completed",
      response: makeResponseObject("resp_x", "ok"),
    });

    for await (const _ of await resolveStream(stream)) {
      // consume
    }

    const sent = manager.sentEvents[0] as {
      instructions?: string;
      tools?: unknown[];
    };
    expect(sent.instructions).toBe("Be concise.");
    expect(Array.isArray(sent.tools)).toBe(true);
    expect((sent.tools ?? []).length).toBeGreaterThan(0);
  });

  it("resets session state and falls back to HTTP when send() throws", async () => {
    const sessionId = "sess-send-fail-reset";
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", sessionId);

    // 1. Run a successful first turn to populate the registry
    const stream1 = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
    );
    await new Promise<void>((resolve, reject) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          MockManager.lastInstance!.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp-ok", "OK"),
          });
          for await (const _ of await resolveStream(stream1)) {
            /* consume */
          }
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
    expect(hasWsSession(sessionId)).toBe(true);

    // 2. Arm send failure and record pre-call streamSimpleCalls count
    MockManager.lastInstance!.sendShouldFail = true;
    const callsBefore = streamSimpleCalls.length;

    // 3. Second call: send throws → must fall back to HTTP and clear registry
    const stream2 = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
    );
    for await (const _ of await resolveStream(stream2)) {
      /* consume */
    }

    // Registry cleared after send failure
    expect(hasWsSession(sessionId)).toBe(false);
    // HTTP fallback invoked
    expect(streamSimpleCalls.length).toBeGreaterThan(callsBefore);
  });

  it("forwards temperature and maxTokens to response.create", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-temp");
    const opts = { temperature: 0.3, maxTokens: 256 };
    const stream = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
      opts as Parameters<typeof streamFn>[2],
    );
    await new Promise<void>((resolve, reject) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          MockManager.lastInstance!.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp-temp", "Done"),
          });
          for await (const _ of await resolveStream(stream)) {
            /* consume */
          }
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
    const sent = MockManager.lastInstance!.sentEvents[0] as Record<string, unknown>;
    expect(sent.type).toBe("response.create");
    expect(sent.temperature).toBe(0.3);
    expect(sent.max_output_tokens).toBe(256);
  });

  it("forwards maxTokens: 0 to response.create as max_output_tokens", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-max-tokens-zero");
    const opts = { maxTokens: 0 };
    const stream = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
      opts as Parameters<typeof streamFn>[2],
    );
    await new Promise<void>((resolve, reject) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          MockManager.lastInstance!.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp-max-zero", "Done"),
          });
          for await (const _ of await resolveStream(stream)) {
            /* consume */
          }
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
    const sent = MockManager.lastInstance!.sentEvents[0] as Record<string, unknown>;
    expect(sent.type).toBe("response.create");
    expect(sent.max_output_tokens).toBe(0);
  });

  it("forwards reasoningEffort/reasoningSummary to response.create reasoning block", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-reason");
    const opts = { reasoningEffort: "high", reasoningSummary: "auto" };
    const stream = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
      opts as unknown as Parameters<typeof streamFn>[2],
    );
    await new Promise<void>((resolve, reject) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          MockManager.lastInstance!.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp-reason", "Deep thought"),
          });
          for await (const _ of await resolveStream(stream)) {
            /* consume */
          }
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
    const sent = MockManager.lastInstance!.sentEvents[0] as Record<string, unknown>;
    expect(sent.type).toBe("response.create");
    expect(sent.reasoning).toEqual({ effort: "high", summary: "auto" });
  });

  it("forwards topP and toolChoice to response.create", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-topp");
    const opts = { topP: 0.9, toolChoice: "auto" };
    const stream = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
      opts as unknown as Parameters<typeof streamFn>[2],
    );
    await new Promise<void>((resolve, reject) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          MockManager.lastInstance!.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp-topp", "Done"),
          });
          for await (const _ of await resolveStream(stream)) {
            /* consume */
          }
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
    const sent = MockManager.lastInstance!.sentEvents[0] as Record<string, unknown>;
    expect(sent.type).toBe("response.create");
    expect(sent.top_p).toBe(0.9);
    expect(sent.tool_choice).toBe("auto");
  });

  it("rejects promise when WebSocket drops mid-request", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-drop");
    const stream = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
      {} as Parameters<typeof streamFn>[2],
    );
    // Let the send go through, then simulate connection drop before response.completed
    await new Promise<void>((resolve) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          // Simulate a connection drop instead of sending response.completed
          MockManager.lastInstance!.simulateClose(1006, "connection lost");
          const events: unknown[] = [];
          for await (const ev of await resolveStream(stream)) {
            events.push(ev);
          }
          // Should have gotten an error event, not hung forever
          const hasError = events.some(
            (e) => typeof e === "object" && e !== null && (e as { type: string }).type === "error",
          );
          expect(hasError).toBe(true);
          resolve();
        } catch {
          // The error propagation is also acceptable — promise rejected
          resolve();
        }
      });
    });
  });

  // #851: the opt-in warm-up (a `generate: false` request straight before the
  // first real one, on the same socket, inside the same turn) could hide no
  // latency and, since #849, warmed nothing the request did not warm itself. It
  // is gone; an old `openaiWsWarmup` option is ignored.
  it("sends one request and no warm-up, whatever openaiWsWarmup says (#851)", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-no-warmup");
    const stream = streamFn(
      modelStub as Parameters<typeof streamFn>[0],
      contextStub as Parameters<typeof streamFn>[1],
      { openaiWsWarmup: true } as unknown as Parameters<typeof streamFn>[2],
    );
    await new Promise<void>((resolve, reject) => {
      queueMicrotask(async () => {
        try {
          await new Promise((r) => setImmediate(r));
          MockManager.lastInstance!.simulateEvent({
            type: "response.completed",
            response: makeResponseObject("resp-no-warmup", "Done"),
          });
          for await (const _ of await resolveStream(stream)) {
            // consume
          }
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
    const sent = MockManager.lastInstance!.sentEvents as Array<Record<string, unknown>>;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe("response.create");
    expect(sent[0]).not.toHaveProperty("generate");
    expect(sent[0]).not.toHaveProperty("openaiWsWarmup");
  });

  it("sends the same request with or without an openaiWsWarmup: true model param (#851)", async () => {
    // The whole path a config takes: model params, the extra-params stack, the
    // WebSocket stream. Plugin provider hooks and capability lookups are not
    // what this pins, and would load the plugin registry.
    extraParamsTesting.setProviderRuntimeDepsForTest({
      prepareProviderExtraParams: () => undefined,
      wrapProviderStreamFn: () => undefined,
    });
    providerCapabilitiesTesting.setResolveProviderCapabilitiesWithPluginForTest(() => undefined);
    const sessionId = "sess-851-param";
    const run = async (cfg: Parameters<typeof applyExtraParamsToAgent>[1]) => {
      const agent: { streamFn: StreamFn } = { streamFn: createOpenAIWebSocketStreamFn("sk-test", sessionId) };
      applyExtraParamsToAgent(agent, cfg, "openai", modelStub.id);
      try {
        const stream = agent.streamFn(
          modelStub as Parameters<StreamFn>[0],
          contextStub as Parameters<StreamFn>[1],
          { sessionId } as Parameters<StreamFn>[2],
        );
        await new Promise((resolve) => setImmediate(resolve));
        MockManager.lastInstance!.simulateEvent({
          type: "response.completed",
          response: makeResponseObject("resp-851", "ok"),
        });
        for await (const _ of await resolveStream(stream)) {
          // consume
        }
        return MockManager.lastInstance!.sentEvents;
      } finally {
        releaseWsSession(sessionId);
      }
    };
    try {
      const plain = await run(undefined);
      const withParam = await run({
        agents: { defaults: { models: { [`openai/${modelStub.id}`]: { params: { openaiWsWarmup: true } } } } },
      } as Parameters<typeof applyExtraParamsToAgent>[1]);
      expect(withParam).toHaveLength(1);
      expect(withParam).toEqual(plain);
    } finally {
      extraParamsTesting.resetProviderRuntimeDepsForTest();
      providerCapabilitiesTesting.resetDepsForTests();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("releaseWsSession / hasWsSession", () => {
  beforeEach(() => {
    MockManager.reset();
    openAIWsStreamTesting.setDepsForTest({
      createManager: (() => new MockManager()) as never,
      streamSimple: mockStreamSimple,
    });
  });

  afterEach(() => {
    releaseWsSession("registry-test");
    openAIWsStreamTesting.setDepsForTest();
  });

  it("hasWsSession returns false for unknown session", () => {
    expect(hasWsSession("nonexistent-session")).toBe(false);
  });

  it("hasWsSession returns true after a session is created", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "registry-test");
    const stream = streamFn(
      {
        api: "openai-responses",
        provider: "openai",
        id: MODEL.id,
        contextWindow: 128000,
        maxTokens: 4096,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: MODEL.row.name,
      } as Parameters<typeof streamFn>[0],
      {
        systemPrompt: "test",
        messages: [userMsg("Hi") as Parameters<typeof convertMessagesToInputItems>[0][number]],
        tools: [],
      } as Parameters<typeof streamFn>[1],
    );

    await new Promise((r) => setImmediate(r));
    // Session should be registered and connected
    expect(hasWsSession("registry-test")).toBe(true);

    // Clean up
    const manager = MockManager.lastInstance!;
    manager.simulateEvent({
      type: "response.completed",
      response: makeResponseObject("resp_z", "done"),
    });
    for await (const _ of await resolveStream(stream)) {
      // consume
    }
  });

  it("releaseWsSession closes the connection and removes the session", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "registry-test");
    const stream = streamFn(
      {
        api: "openai-responses",
        provider: "openai",
        id: MODEL.id,
        contextWindow: 128000,
        maxTokens: 4096,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        name: MODEL.row.name,
      } as Parameters<typeof streamFn>[0],
      {
        systemPrompt: "test",
        messages: [userMsg("Hi") as Parameters<typeof convertMessagesToInputItems>[0][number]],
        tools: [],
      } as Parameters<typeof streamFn>[1],
    );

    await new Promise((r) => setImmediate(r));
    const manager = MockManager.lastInstance!;
    manager.simulateEvent({
      type: "response.completed",
      response: makeResponseObject("resp_zz", "done"),
    });
    for await (const _ of await resolveStream(stream)) {
      // consume
    }

    releaseWsSession("registry-test");
    expect(hasWsSession("registry-test")).toBe(false);
    expect(manager.closeCallCount).toBe(1);
  });

  it("releaseWsSession is a no-op for unknown sessions", () => {
    expect(() => releaseWsSession("nonexistent-session")).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// In-flight WebSocket failures
//
// Regression cover for the defect a customer hit on 2026-08-23 (prod tenant
// 5e6f7082, session agent:main:aa:bf6dc9c5…, runtime v0.3.171 / bc11799cd):
// after `response.create` was sent, an OpenAI error frame ended the turn with
// `OpenAI WebSocket error: undefined (code=undefined)` — the payload was read
// from the wrong place, and auto mode never fell back to HTTP on this leg.
// ─────────────────────────────────────────────────────────────────────────────

describe("describeProviderErrorFrame", () => {
  it("reads the nested payload OpenAI actually sends", () => {
    expect(
      describeProviderErrorFrame({
        error: { type: "insufficient_quota", code: "insufficient_quota", message: "no credits" },
      }),
    ).toBe('{"type":"error","error":{"type":"insufficient_quota","code":"insufficient_quota","message":"no credits"}}');
  });

  it("tolerates a flat frame so a genuinely flat error still reads", () => {
    expect(describeProviderErrorFrame({ code: "bad_request", message: "flat" })).toBe(
      '{"type":"error","error":{"code":"bad_request","message":"flat"}}',
    );
  });

  it("returns null rather than rendering absence, for a frame carrying no detail", () => {
    // The exact 2026-08-23 shape read through the OLD flat accessors.
    expect(describeProviderErrorFrame({})).toBeNull();
    expect(describeProviderErrorFrame({ code: undefined, message: undefined })).toBeNull();
  });
});

describe("createOpenAIWebSocketStreamFn — in-flight failure (tenant 5e6f7082)", () => {
  const modelStub = {
    api: "openai-responses",
    provider: "openai",
    id: OTHER_MODEL.id,
    contextWindow: 128000,
    maxTokens: 4096,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    name: OTHER_MODEL.row.name,
  };
  const contextStub = {
    systemPrompt: "You are helpful.",
    messages: [
      userMsg("where is the pdf fear of loss chriss voss") as Parameters<typeof convertMessagesToInputItems>[0][number],
    ],
    tools: [],
  };

  /** The customer's frame: OpenAI nests the detail under `error`. */
  const QUOTA_FRAME = {
    type: "error",
    error: {
      type: "insufficient_quota",
      code: "insufficient_quota",
      message: "You exceeded your current quota, please check your plan and billing details.",
    },
  };

  /** An HTTP fallback that emits its own `start`, so duplicate starts are visible. */
  function startingStreamSimple() {
    return vi.fn(() => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: makeFakeAssistantMessage("") });
        stream.push({
          type: "done",
          reason: "stop",
          message: makeFakeAssistantMessage("http fallback response"),
        });
        stream.end();
      });
      return stream;
    });
  }

  beforeEach(() => {
    MockManager.reset();
    streamSimpleCalls.length = 0;
    openAIWsStreamTesting.setDepsForTest({
      createManager: (() => new MockManager()) as never,
      streamSimple: mockStreamSimple,
    });
  });

  afterEach(() => {
    openAIWsStreamTesting.setDepsForTest();
  });

  async function drive(params: {
    sessionId: string;
    frames: unknown[];
    options?: Parameters<ReturnType<typeof createOpenAIWebSocketStreamFn>>[2];
    signal?: AbortSignal;
    abortBeforeFrames?: AbortController;
  }): Promise<Array<Record<string, unknown>>> {
    const streamFn = createOpenAIWebSocketStreamFn(
      "sk-test",
      params.sessionId,
      params.signal ? { signal: params.signal } : {},
    );
    try {
      const stream = streamFn(
        modelStub as Parameters<typeof streamFn>[0],
        contextStub as Parameters<typeof streamFn>[1],
        params.options,
      );
      await new Promise((resolve) => setImmediate(resolve));
      params.abortBeforeFrames?.abort();
      for (const frame of params.frames) {
        MockManager.lastInstance!.simulateEvent(frame);
      }
      const events: Array<Record<string, unknown>> = [];
      for await (const ev of await resolveStream(stream)) {
        events.push(ev as Record<string, unknown>);
      }
      return events;
    } finally {
      releaseWsSession(params.sessionId);
    }
  }

  it("falls back to HTTP when the server errors after the send, and the turn completes", async () => {
    const events = await drive({ sessionId: "sess-inflight-error", frames: [QUOTA_FRAME] });

    // The turn is answered rather than killed.
    expect(streamSimpleCalls).toHaveLength(1);
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);
    // The stale WS session is torn down so the next turn cannot reuse a
    // previous_response_id the server never completed.
    expect(MockManager.lastInstance!.closeCallCount).toBeGreaterThanOrEqual(1);
    expect(hasWsSession("sess-inflight-error")).toBe(false);
  });

  it("falls back to HTTP when the socket drops mid-request", async () => {
    const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-inflight-close");
    try {
      const stream = streamFn(
        modelStub as Parameters<typeof streamFn>[0],
        contextStub as Parameters<typeof streamFn>[1],
      );
      await new Promise((resolve) => setImmediate(resolve));
      MockManager.lastInstance!.simulateClose(1006, "connection lost");
      const events: Array<Record<string, unknown>> = [];
      for await (const ev of await resolveStream(stream)) {
        events.push(ev as Record<string, unknown>);
      }
      expect(streamSimpleCalls).toHaveLength(1);
      expect(events.some((e) => e.type === "done")).toBe(true);
      expect(events.some((e) => e.type === "error")).toBe(false);
    } finally {
      releaseWsSession("sess-inflight-close");
    }
  });

  it("never renders the absence of a payload as 'undefined' (the customer's exact string)", async () => {
    // Forced websocket transport surfaces the error instead of falling back,
    // which is how we read what the terminal message would have said.
    const events = await drive({
      sessionId: "sess-inflight-nodetail",
      frames: [{ type: "error" }],
      options: { transport: "websocket" } as Parameters<ReturnType<typeof createOpenAIWebSocketStreamFn>>[2],
    });
    const serialised = JSON.stringify(events);
    expect(serialised).not.toContain("undefined");
    expect(serialised).toContain("no error detail");
  });

  it("carries the provider's own payload to the classifier when it does not fall back", async () => {
    const events = await drive({
      sessionId: "sess-inflight-forced",
      frames: [QUOTA_FRAME],
      options: { transport: "websocket" } as Parameters<ReturnType<typeof createOpenAIWebSocketStreamFn>>[2],
    });
    expect(streamSimpleCalls).toHaveLength(0);
    const serialised = JSON.stringify(events);
    // The bare JSON body form: what errors.ts already classifies and presents.
    expect(serialised).toContain("insufficient_quota");
    expect(serialised).toContain("You exceeded your current quota");
    expect(serialised).not.toContain("undefined");
  });

  it("carries code and type from a response.failed, not only the message", async () => {
    const events = await drive({
      sessionId: "sess-inflight-respfailed",
      frames: [
        {
          type: "response.failed",
          response: {
            id: "resp_x",
            object: "response",
            created_at: 0,
            status: "failed",
            model: OTHER_MODEL.id,
            output: [],
            error: { type: "invalid_request_error", code: "model_not_found", message: "no access" },
          },
        },
      ],
      options: { transport: "websocket" } as Parameters<ReturnType<typeof createOpenAIWebSocketStreamFn>>[2],
    });
    const serialised = JSON.stringify(events);
    expect(serialised).toContain("model_not_found");
    expect(serialised).toContain("invalid_request_error");
  });

  // ── Inversions: each guard must be load-bearing, not incidental ────────────

  it("does NOT fall back once content has already streamed (no duplicated answer)", async () => {
    const events = await drive({
      sessionId: "sess-inflight-partial",
      frames: [{ type: "response.output_text.delta", delta: "Half an answer" }, QUOTA_FRAME],
    });
    expect(streamSimpleCalls).toHaveLength(0);
    expect(events.filter((e) => e.type === "text_delta")).toHaveLength(1);
    const errorEvent = events.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    expect(JSON.stringify(errorEvent)).toContain("insufficient_quota");
  });

  it("does NOT fall back when the caller aborted (a user stop is not a transport fault)", async () => {
    const controller = new AbortController();
    const events = await drive({
      sessionId: "sess-inflight-abort",
      frames: [],
      signal: controller.signal,
      abortBeforeFrames: controller,
    });
    expect(streamSimpleCalls).toHaveLength(0);
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("suppresses the duplicate leading start on the in-flight fallback", async () => {
    const streamSimple = startingStreamSimple();
    openAIWsStreamTesting.setDepsForTest({
      createManager: (() => new MockManager()) as never,
      streamSimple: streamSimple as never,
    });
    const events = await drive({ sessionId: "sess-inflight-dupstart", frames: [QUOTA_FRAME] });
    // One start for the turn: the WS one already went out before the failure.
    expect(events.filter((e) => e.type === "start")).toHaveLength(1);
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  it("does NOT suppress the start when falling back BEFORE one was emitted (connect failure)", async () => {
    const streamSimple = startingStreamSimple();
    openAIWsStreamTesting.setDepsForTest({
      createManager: (() => new MockManager()) as never,
      streamSimple: streamSimple as never,
    });
    MockManager.globalConnectShouldFail = true;
    try {
      const streamFn = createOpenAIWebSocketStreamFn("sk-test", "sess-prestart-fallback");
      const stream = streamFn(
        modelStub as Parameters<typeof streamFn>[0],
        contextStub as Parameters<typeof streamFn>[1],
      );
      const events: Array<Record<string, unknown>> = [];
      for await (const ev of await resolveStream(stream)) {
        events.push(ev as Record<string, unknown>);
      }
      // The HTTP stream's own start must survive: nothing emitted one before it.
      expect(events.filter((e) => e.type === "start")).toHaveLength(1);
    } finally {
      MockManager.globalConnectShouldFail = false;
      releaseWsSession("sess-prestart-fallback");
    }
  });
});
