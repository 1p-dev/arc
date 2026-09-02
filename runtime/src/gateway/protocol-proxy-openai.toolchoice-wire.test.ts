import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import type { Api, Model, ProviderStreamOptions } from "@earendil-works/pi-ai";
import type { streamAnthropic } from "@earendil-works/pi-ai/compat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBuiltInApiProvider } from "../agents/pi-api-registry.js";

// Wire-payload pins for agency-agent#665: forced tool_choice on the
// Anthropic proxy path.
//
// Claude Fable 5.1 returns 400 invalid_request_error for both forced
// tool_choice shapes ({"type":"any"} and {"type":"tool","name":...}), while
// Opus 5 accepts them. The catalogue declares the refusal
// (forcedToolChoice: false on the claude-fable-5-1 row, read through
// curatedSupportsForcedToolChoice), and resolveToolChoiceForApi must consult
// it and degrade a forced or pinned choice to "auto" -- the
// moonshot-stream-wrappers precedent.
//
// These pins read the ACTUAL outbound payload, not the mapper's return value:
// the real handleProtocolProxyChatRequest drives the real
// runProtocolProxyModel into the real pi-ai anthropic-messages adapter, and
// only the Anthropic SDK client -- the outermost network boundary -- is
// doubled, capturing the exact body `messages.create` would put on the wire.
// Model resolution (disk credential discovery) is the one other double.

type AnthropicOptions = NonNullable<Parameters<typeof streamAnthropic>[2]>;
type AnthropicClient = NonNullable<AnthropicOptions["client"]>;

const inference = vi.hoisted(() => ({
  resolve: vi.fn(),
}));

vi.mock("./protocol-proxy-inference.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./protocol-proxy-inference.js")>();
  // runProtocolProxyModel stays REAL: the pin covers the join from the parsed
  // request through streamOptionsForRequest into the adapter.
  return { ...actual, resolveProtocolProxyModel: inference.resolve };
});

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

function sseEvent(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

// A minimal conforming Anthropic SSE text reply, so the proxy call completes
// and the pin proves the full round trip rather than an aborted dispatch.
function sseBody(modelId: string): string {
  return (
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_wire_pin",
        type: "message",
        role: "assistant",
        content: [],
        model: modelId,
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
    sseEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "ok" },
    }) +
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }) +
    sseEvent("message_stop", { type: "message_stop" })
  );
}

type WireCapture = { body?: Record<string, unknown> };

function anthropicModel(id: string): Model<"anthropic-messages"> {
  return {
    id,
    name: id,
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  };
}

// A resolved proxy entry whose stream is the REAL registered anthropic-messages
// adapter, with the SDK client doubled to capture the exact request body.
function resolveWireCapturedModel(id: string, capture: WireCapture) {
  const provider = getBuiltInApiProvider("anthropic-messages");
  if (!provider) {
    throw new Error("anthropic-messages built-in provider is not registered");
  }
  const client = {
    messages: {
      create: (params: unknown) => {
        capture.body = params as Record<string, unknown>;
        return {
          asResponse: async () =>
            new Response(sseBody(id), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        };
      },
    },
  } as unknown as AnthropicClient;
  const model = anthropicModel(id);
  inference.resolve.mockResolvedValue({
    id: `anthropic/${id}`,
    model,
    apiKey: "anthropic-secret", // secret-scan-ok: test fixture
    stream: (
      streamModel: Model<Api>,
      context: Parameters<(typeof provider)["stream"]>[1],
      options?: ProviderStreamOptions,
    ) => provider.stream(streamModel, context, { ...options, client } as ProviderStreamOptions),
  });
}

function makeReq(body: unknown): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

type FakeServerResponse = ServerResponse & {
  bodyText: () => string;
  settled: Promise<void>;
};

function makeRes(): FakeServerResponse {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, string | number | string[]>();
  let headersSent = false;
  let resolveFinished!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  writable.once("finish", resolveFinished);
  const res = writable as unknown as FakeServerResponse;
  res.statusCode = 200;
  res.settled = settled;
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    headerMap.set(name.toLowerCase(), value as string | number | string[]);
    return res;
  }) as unknown as FakeServerResponse["setHeader"];
  res.getHeader = (name: string) => headerMap.get(name.toLowerCase());
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.bodyText = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

async function runChat(body: unknown) {
  const { handleProtocolProxyChatRequest } = await import("./protocol-proxy-openai.js");
  const req = makeReq(body);
  const res = makeRes();
  await handleProtocolProxyChatRequest(req, res, {});
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

function chatBody(model: string, toolChoice: unknown) {
  return {
    model: `anthropic/${model}`,
    messages: [{ role: "user", content: "Look up the answer." }],
    tools: [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Look things up",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ],
    tool_choice: toolChoice,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("forced tool_choice on the Anthropic wire (#665)", () => {
  it('degrades tool_choice "required" to auto on the wire for claude-fable-5-1', async () => {
    const capture: WireCapture = {};
    resolveWireCapturedModel("claude-fable-5-1", capture);
    const res = await runChat(chatBody("claude-fable-5-1", "required"));

    expect(res.statusCode).toBe(200);
    // The refused shape {"type":"any"} must not reach the wire; the degrade
    // target is auto (the moonshot-stream-wrappers precedent).
    expect(capture.body?.tool_choice).toEqual({ type: "auto" });
  });

  it("degrades a pinned tool_choice to auto on the wire for claude-fable-5-1", async () => {
    const capture: WireCapture = {};
    resolveWireCapturedModel("claude-fable-5-1", capture);
    const res = await runChat(
      chatBody("claude-fable-5-1", { type: "function", function: { name: "lookup" } }),
    );

    expect(res.statusCode).toBe(200);
    // The refused shape {"type":"tool","name":...} must not reach the wire.
    expect(capture.body?.tool_choice).toEqual({ type: "auto" });
  });

  it("keeps the full toolset and the real payload when degrading", async () => {
    // Positive control on the same fixture: the captured body is the real
    // adapter-built payload (model + converted tools), and degrading the
    // choice does not drop the tools the caller sent.
    const capture: WireCapture = {};
    resolveWireCapturedModel("claude-fable-5-1", capture);
    const res = await runChat(chatBody("claude-fable-5-1", "required"));

    expect(res.statusCode).toBe(200);
    expect(capture.body?.model).toBe("claude-fable-5-1");
    const tools = capture.body?.tools as Array<{ name?: string }>;
    expect(tools?.map((tool) => tool.name)).toEqual(["lookup"]);
    const reply = JSON.parse(res.bodyText()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(reply.choices[0]?.message.content).toBe("ok");
  });

  it('passes tool_choice "auto" and "none" through unchanged for claude-fable-5-1', async () => {
    for (const [choice, wire] of [
      ["auto", '{"type":"auto"}'],
      ["none", '{"type":"none"}'],
    ] as const) {
      const capture: WireCapture = {};
      resolveWireCapturedModel("claude-fable-5-1", capture);
      const res = await runChat(chatBody("claude-fable-5-1", choice));
      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(capture.body?.tool_choice)).toBe(wire);
    }
  });

  it('keeps "required" -> {"type":"any"} byte-for-byte for claude-opus-5', async () => {
    // Control: a model that accepts forced tool use keeps the exact current
    // wire shape. If this ever fails, the fix over-reached.
    const capture: WireCapture = {};
    resolveWireCapturedModel("claude-opus-5", capture);
    const res = await runChat(chatBody("claude-opus-5", "required"));

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(capture.body?.tool_choice)).toBe('{"type":"any"}');
  });

  it('keeps a pinned choice -> {"type":"tool","name"} byte-for-byte for claude-opus-5', async () => {
    const capture: WireCapture = {};
    resolveWireCapturedModel("claude-opus-5", capture);
    const res = await runChat(
      chatBody("claude-opus-5", { type: "function", function: { name: "lookup" } }),
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(capture.body?.tool_choice)).toBe('{"type":"tool","name":"lookup"}');
  });

  it("keeps forced tool_choice for an uncurated anthropic-messages model", async () => {
    // Opt-out semantics: absence from the catalogue must never downgrade a
    // caller's explicit tool_choice (curatedSupportsForcedToolChoice returns
    // true for unknown ids).
    const capture: WireCapture = {};
    resolveWireCapturedModel("claude-experimental-uncurated", capture);
    const res = await runChat(chatBody("claude-experimental-uncurated", "required"));

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(capture.body?.tool_choice)).toBe('{"type":"any"}');
  });
});
