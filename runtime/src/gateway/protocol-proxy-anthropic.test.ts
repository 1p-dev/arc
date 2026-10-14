import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

// Wire pins for the TRANSLATING Anthropic endpoint (/proxy/anthropic-any):
// what a client actually receives, driven through the real handler with only
// model resolution and the provider stream doubled.

const inference = vi.hoisted(() => ({
  list: vi.fn(),
  resolve: vi.fn(),
  run: vi.fn(),
}));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: inference.resolve,
  runProtocolProxyModel: inference.run,
}));

vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logger }));

const rawModel: Model<"openai-completions"> = {
  provider: "test-provider",
  id: "test-model",
  name: "Test Model",
  api: "openai-completions",
  baseUrl: "https://provider.example/v1",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

const claudeModel = {
  ...rawModel,
  provider: "anthropic",
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
} as unknown as Model<"anthropic-messages">;

const resolved = {
  id: "test-provider/test-model",
  model: rawModel,
  apiKey: "provider-secret", // secret-scan-ok: test fixture
  stream: vi.fn(),
};

const claudeResolved = {
  id: "anthropic/claude-sonnet-4-6",
  model: claudeModel,
  apiKey: "provider-secret", // secret-scan-ok: test fixture
  stream: vi.fn(),
};

function assistant(content: AssistantMessage["content"] = [{ type: "text", text: "hello there" }]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: rawModel.api,
    provider: rawModel.provider,
    model: rawModel.id,
    stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
    timestamp: 2,
    usage: {
      input: 4,
      output: 3,
      cacheRead: 1,
      cacheWrite: 2,
      totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function eventStream(params: {
  result?: AssistantMessage;
  events?: AssistantMessageEvent[];
}): AssistantMessageEventStream {
  return {
    result: async () => params.result ?? assistant(),
    async *[Symbol.asyncIterator]() {
      for (const event of params.events ?? []) {
        yield event;
      }
    },
  } as unknown as AssistantMessageEventStream;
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
  headerMap: Map<string, string | number | string[]>;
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
  res.headerMap = headerMap;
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

async function runMessages(body: unknown, apiKey?: { id: string; name: string }) {
  const { handleProtocolProxyAnthropicMessagesRequest } = await import("./protocol-proxy-anthropic.js");
  const req = makeReq(body);
  const res = makeRes();
  await handleProtocolProxyAnthropicMessagesRequest(req, res, { apiKey });
  if (res.writableEnded) {
    await res.settled;
  }
  return { req, res };
}

/** Every SSE frame, as the pair a client reads: the event name and its data. */
function sseFrames(body: string): Array<{ event: string; data: Record<string, unknown> }> {
  return body
    .split("\n\n")
    .filter((block) => block.trim())
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((line) => line.startsWith("event: "))?.slice(7) ?? "";
      const data = lines.find((line) => line.startsWith("data: "))?.slice(6) ?? "{}";
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
}

let directory = "";

beforeEach(() => {
  vi.clearAllMocks();
  directory = mkdtempSync(join(tmpdir(), "anthropic-proxy-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  inference.resolve.mockResolvedValue(resolved);
  inference.list.mockResolvedValue([resolved, claudeResolved]);
  inference.run.mockReturnValue(eventStream({ result: assistant() }));
});

afterEach(() => {
  closeUsageDb();
  closePlayerOneDb();
  setUsageDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("translating Anthropic endpoint: non-streaming", () => {
  it("answers a Messages resource with the model the caller named", async () => {
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 128,
      system: "Be brief.",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.bodyText())).toMatchObject({
      type: "message",
      role: "assistant",
      model: "test-provider/test-model",
      content: [{ type: "text", text: "hello there" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 },
    });
    expect(String(JSON.parse(res.bodyText()).id)).toMatch(/^msg_/);
    // Every family, not only Anthropic's: this is the point of the endpoint.
    expect(inference.resolve).toHaveBeenCalledWith(expect.objectContaining({ requested: "test-provider/test-model" }));
  });

  it("passes max_tokens, temperature and the thinking effort into the provider call", async () => {
    await runMessages({
      model: resolved.id,
      max_tokens: 321,
      temperature: 0.2,
      thinking: { type: "enabled", budget_tokens: 30_000 },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(inference.run).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ maxTokens: 321, temperature: 0.2, reasoningEffort: "high" }),
      }),
    );
  });

  it("carries a tool round trip in both directions", async () => {
    inference.run.mockReturnValue(
      eventStream({
        result: assistant([{ type: "toolCall", id: "toolu_out", name: "grep", arguments: { q: "x" } }]),
      }),
    );
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 64,
      tools: [{ name: "grep", description: "search", input_schema: { type: "object", properties: {} } }],
      tool_choice: { type: "any" },
      messages: [
        { role: "user", content: "find it" },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_in", name: "grep", input: { q: "a" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_in", content: "found" }] },
      ],
    });
    // The request reached the provider as one assistant tool call plus one
    // tool result, and the reply came back as an Anthropic tool_use block.
    const context = inference.run.mock.calls[0]?.[0].context;
    expect(context.messages.map((message: { role: string }) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);
    expect(context.tools).toEqual([
      { name: "grep", description: "search", parameters: { type: "object", properties: {} } },
    ]);
    expect(inference.run.mock.calls[0]?.[0].options.toolChoice).toBe("required");
    const body = JSON.parse(res.bodyText());
    expect(body.content).toEqual([{ type: "tool_use", id: "toolu_out", name: "grep", input: { q: "x" } }]);
    expect(body.stop_reason).toBe("tool_use");
  });
});

describe("translating Anthropic endpoint: streaming", () => {
  it("emits the Anthropic event grammar and no [DONE] sentinel", async () => {
    const partial = assistant([]);
    inference.run.mockReturnValue(
      eventStream({
        events: [
          { type: "text_start", contentIndex: 0, partial },
          { type: "text_delta", contentIndex: 0, delta: "Hi", partial },
          { type: "text_end", contentIndex: 0, content: "Hi", partial },
          { type: "done", reason: "stop", message: assistant([{ type: "text", text: "Hi" }]) },
        ],
      }),
    );
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    const frames = sseFrames(res.bodyText());
    expect(frames.map((frame) => frame.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(res.getHeader("content-type")).toContain("text/event-stream");
    expect(res.bodyText()).not.toContain("[DONE]");
    expect(frames.at(-2)?.data).toMatchObject({
      usage: { input_tokens: 4, output_tokens: 3 },
      delta: { stop_reason: "end_turn" },
    });
  });

  it("reports a mid-stream provider failure as an Anthropic error frame", async () => {
    const partial = assistant([]);
    inference.run.mockReturnValue(
      eventStream({
        events: [
          { type: "text_start", contentIndex: 0, partial },
          { type: "error", reason: "error", error: { ...assistant([]), stopReason: "error", errorMessage: "boom" } },
        ],
      }),
    );
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    const frames = sseFrames(res.bodyText());
    expect(frames.at(-1)).toMatchObject({ event: "error", data: { type: "error", error: { type: "api_error" } } });
  });
});

describe("translating Anthropic endpoint: what the model's row refuses (fixture)", () => {
  useFixtureCatalogue();

  function shapedResolved(name: string) {
    const row = fixtureModel(name);
    return {
      id: row.ref,
      model: { ...claudeModel, provider: row.provider, id: row.id },
      apiKey: "provider-secret", // secret-scan-ok: test fixture
      stream: vi.fn(),
    };
  }

  const tools = [
    { name: "lookup", input_schema: { type: "object", properties: {} } },
    { name: "other", input_schema: { type: "object", properties: {} } },
  ];

  it("names a refused temperature and forced tool choice, and narrows the tools to the one named", async () => {
    const refusing = shapedResolved("shape-between");
    inference.resolve.mockResolvedValue(refusing);
    const { res } = await runMessages({
      model: refusing.id,
      max_tokens: 64,
      temperature: 0.3,
      tool_choice: { type: "tool", name: "lookup" },
      tools,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBe("temperature,tool-choice");
    const sent = inference.run.mock.calls[0]?.[0] as {
      context: { tools?: Array<{ name: string }> };
      options: { toolChoice?: unknown };
    };
    expect(sent.context.tools?.map((tool) => tool.name)).toEqual(["lookup"]);
    expect(sent.options.toolChoice).toBe("auto");
  });

  it("names nothing for a row that takes them, and sends every tool", async () => {
    const taking = shapedResolved("shape-budget");
    inference.resolve.mockResolvedValue(taking);
    const { res } = await runMessages({
      model: taking.id,
      max_tokens: 64,
      temperature: 0.3,
      tool_choice: { type: "tool", name: "lookup" },
      tools,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBeUndefined();
    const sent = inference.run.mock.calls[0]?.[0] as { context: { tools?: unknown[] } };
    expect(sent.context.tools).toHaveLength(2);
  });
});

describe("translating Anthropic endpoint: what it cannot carry", () => {
  it("names dropped features in the response header rather than dropping them silently", async () => {
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 64,
      top_p: 0.5,
      stop_sequences: ["END"],
      messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBe("cache-control,stop-sequences,top-p");
    // The control: a request with nothing to drop carries no such header.
    const plain = await runMessages({
      model: resolved.id,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(plain.res.getHeader("x-player-one-proxy-unsupported")).toBeUndefined();
  });

  it("announces the drop on a streaming reply too, before the stream starts", async () => {
    inference.run.mockReturnValue(eventStream({ events: [{ type: "done", reason: "stop", message: assistant() }] }));
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 64,
      stream: true,
      top_k: 40,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBe("top-k");
  });

  it("refuses a server-side tool in the Anthropic error shape", async () => {
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 64,
      tools: [{ type: "web_search_20250305", name: "web_search" }],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.bodyText());
    expect(body).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
    expect(String(body.error.message)).toContain("web_search_20250305");
    // No provider call was made for a request that could not be honoured.
    expect(inference.run).not.toHaveBeenCalled();
  });

  it("refuses an unqualified model id, which is ambiguous across providers", async () => {
    const { res } = await runMessages({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.bodyText())).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
  });

  it("says why token counting is unavailable rather than 404ing anonymously", async () => {
    const { handleProtocolProxyAnthropicCountTokensUnsupported } = await import("./protocol-proxy-anthropic.js");
    const res = makeRes();
    handleProtocolProxyAnthropicCountTokensUnsupported(res);
    await res.settled;
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.bodyText());
    expect(body.error.type).toBe("not_found_error");
    expect(String(body.error.message)).toContain("strict Anthropic endpoint");
  });
});

describe("a client that puts a system role in `messages`", () => {
  // Claude Code does exactly this when it does not recognise the model id
  // (#696): the roster of sub-agents arrives as a trailing `system`-role
  // message rather than in the top-level `system`.
  it("answers 200 and hands the model one system prompt", async () => {
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 128,
      system: [{ type: "text", text: "Be brief." }],
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: [{ type: "text", text: "House rules." }] },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(inference.run).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ systemPrompt: "Be brief.\n\nHouse rules." }),
      }),
    );
  });
});

describe("a reply whose budget went on thinking", () => {
  const reasoningResolved = { ...resolved, model: { ...rawModel, reasoning: true } };

  function truncatedEmpty(): AssistantMessage {
    return { ...assistant([]), stopReason: "length" };
  }

  it("names the reasoning budget rather than answering an empty 200 silently", async () => {
    inference.resolve.mockResolvedValue(reasoningResolved);
    inference.run.mockReturnValue(eventStream({ result: truncatedEmpty() }));
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 24,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.bodyText())).toMatchObject({
      stop_reason: "max_tokens",
      content: [{ type: "text", text: "" }],
    });
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBe("reasoning-budget");
  });

  it("keeps the name beside whatever else the request lost", async () => {
    inference.resolve.mockResolvedValue(reasoningResolved);
    inference.run.mockReturnValue(eventStream({ result: truncatedEmpty() }));
    const { res } = await runMessages({
      model: resolved.id,
      max_tokens: 24,
      top_p: 0.5,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBe("reasoning-budget,top-p");
  });

  it("says nothing when the reply arrived, or when the model does not reason", async () => {
    // A truncated reply that actually said something is not this.
    inference.resolve.mockResolvedValue(reasoningResolved);
    inference.run.mockReturnValue(
      eventStream({ result: { ...assistant([{ type: "text", text: "half a sen" }]), stopReason: "length" } }),
    );
    const spoke = await runMessages({
      model: resolved.id,
      max_tokens: 24,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(spoke.res.getHeader("x-player-one-proxy-unsupported")).toBeUndefined();
    // And a model that does no thinking simply ran out of tokens.
    inference.resolve.mockResolvedValue(resolved);
    inference.run.mockReturnValue(eventStream({ result: truncatedEmpty() }));
    const plain = await runMessages({
      model: resolved.id,
      max_tokens: 24,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(plain.res.getHeader("x-player-one-proxy-unsupported")).toBeUndefined();
  });
});

describe("Anthropic model listing", () => {
  it("lists provider/model on the translating endpoint and bare ids on the strict one", async () => {
    const { anthropicModelRows } = await import("./protocol-proxy-anthropic.js");
    const { protocolProxyEndpointById } = await import("./protocol-proxy-endpoints.js");
    const models = [resolved, claudeResolved] as never;
    expect(anthropicModelRows(models, protocolProxyEndpointById("anthropic-any"))).toEqual([
      { type: "model", id: "test-provider/test-model", display_name: "Test Model" },
      { type: "model", id: "anthropic/claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
    ]);
    // Strict serves Anthropic-wire models only, under the id the upstream
    // knows -- which is what Claude Code will send back as `model`.
    expect(anthropicModelRows(models, protocolProxyEndpointById("anthropic"))).toEqual([
      { type: "model", id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
    ]);
  });

  it("serves the listing in Anthropic's envelope", async () => {
    const { handleProtocolProxyAnthropicModelsRequest } = await import("./protocol-proxy-anthropic.js");
    const { protocolProxyEndpointById } = await import("./protocol-proxy-endpoints.js");
    const res = makeRes();
    await handleProtocolProxyAnthropicModelsRequest(res, { endpoint: protocolProxyEndpointById("anthropic-any") });
    await res.settled;
    expect(JSON.parse(res.bodyText())).toEqual({
      data: [
        { type: "model", id: "test-provider/test-model", display_name: "Test Model" },
        { type: "model", id: "anthropic/claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
      ],
      has_more: false,
      first_id: "test-provider/test-model",
      last_id: "anthropic/claude-sonnet-4-6",
    });
  });
});
