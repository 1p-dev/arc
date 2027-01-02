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
  Context,
  Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

const inference = vi.hoisted(() => ({
  list: vi.fn(),
  resolve: vi.fn(),
  run: vi.fn(),
}));
const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: inference.resolve,
  runProtocolProxyModel: inference.run,
}));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => logger,
}));

// Which harness session a key belongs to, read from its seat-key row in the real module; a double here, so a case can
// make a key a harness session's without a seat store.
const harnessCaller = vi.hoisted(() => ({ of: vi.fn((_keyId: string | undefined): unknown => undefined) }));
vi.mock("./harness-pool/caller.js", () => ({ resolveHarnessCaller: harnessCaller.of }));
// Which account of a harness's list serves it is `translated.test.ts`'s; here every call is served as it resolved, as
// the real one serves any key that is no harness session's.
vi.mock("./harness-pool/translated.js", () => ({
  servedFromHarnessList: async ({ resolved: model }: { resolved: unknown }) => model,
}));

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => ({
    version: 1,
    profiles: { "anthropic:plan": { type: "oauth", provider: "anthropic", expires: 0 } },
  }),
}));
// What a failure does to the account's health is `protocol-proxy-account-health.ts`'s own.
vi.mock("./protocol-proxy-account-health.js", () => ({ reportTranslatedProxyFailure: vi.fn(async () => {}) }));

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

const resolved = {
  id: "test-provider/test-model",
  model: rawModel,
  apiKey: "provider-secret", // secret-scan-ok: test fixture
  stream: vi.fn(),
};

function assistant(content: AssistantMessage["content"] = [{ type: "text", text: "raw answer" }]): AssistantMessage {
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
  error?: Error;
}): AssistantMessageEventStream {
  return {
    result: async () => {
      if (params.error) {
        throw params.error;
      }
      return params.result ?? assistant();
    },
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
  // A real HTTP parser marks a fully received request complete before the
  // endpoint starts model resolution. The synthetic IncomingMessage does not.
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

async function runChat(
  body: unknown,
  maxBodyBytes?: number,
  apiKey?: { id: string; name: string; storePreview?: boolean },
) {
  const { handleProtocolProxyChatRequest } = await import("./protocol-proxy-openai.js");
  const req = makeReq(body);
  const res = makeRes();
  await handleProtocolProxyChatRequest(req, res, { maxBodyBytes, apiKey });
  if (res.writableEnded) {
    await res.settled;
  }
  return { req, res };
}

async function runResponses(body: unknown, apiKey?: { id: string; name: string }) {
  const { handleProtocolProxyResponsesRequest } = await import("./protocol-proxy-openai.js");
  const req = makeReq(body);
  const res = makeRes();
  await handleProtocolProxyResponsesRequest(req, res, { apiKey });
  if (res.writableEnded) {
    await res.settled;
  }
  return { req, res };
}

function parseSseData(body: string): Array<Record<string, unknown>> {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
}

beforeEach(() => {
  vi.clearAllMocks();
  harnessCaller.of.mockReturnValue(undefined);
  inference.resolve.mockResolvedValue(resolved);
  inference.list.mockResolvedValue([resolved]);
  inference.run.mockReturnValue(eventStream({ result: assistant() }));
});

describe("raw OpenAI protocol translation", () => {
  it("serves Fold's non-streaming Chat shape without any Player One context", async () => {
    const { res } = await runChat({
      model: resolved.id,
      messages: [{ role: "user", content: "fold-marker" }],
      max_tokens: 120,
      temperature: 0.3,
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.bodyText())).toMatchObject({
      model: resolved.id,
      choices: [{ message: { role: "assistant", content: "raw answer" } }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    });
    const call = inference.run.mock.calls[0]?.[0] as {
      context: Context;
      options: Record<string, unknown>;
    };
    expect(call.context).toEqual({
      messages: [{ role: "user", content: "fold-marker", timestamp: expect.any(Number) }],
    });
    expect(call.options).toMatchObject({ maxTokens: 120, temperature: 0.3, maxRetries: 0 });
    expect(JSON.stringify(call.context)).not.toMatch(/workspace|AGENTS\.md|Player One|owner|session|plugin/i);
  });

  it("passes caller tool schemas only and returns every tool call unexecuted", async () => {
    inference.run.mockReturnValue(
      eventStream({
        result: assistant([
          { type: "text", text: "calling" },
          { type: "toolCall", id: "call_1", name: "lookup", arguments: { q: "a" } },
          { type: "toolCall", id: "call_2", name: "lookup", arguments: { q: "b" } },
        ]),
      }),
    );
    const { res } = await runChat({
      model: resolved.id,
      messages: [
        { role: "system", content: "caller-system-only" },
        { role: "user", content: "search twice" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "lookup", description: "Lookup", parameters: {} },
        },
      ],
      tool_choice: "required",
    });

    const call = inference.run.mock.calls[0]?.[0] as {
      context: Context;
      options: Record<string, unknown>;
    };
    expect(call.context.systemPrompt).toBe("caller-system-only");
    expect(call.context.tools).toEqual([
      {
        name: "lookup",
        description: "Lookup",
        parameters: { type: "object", properties: {} },
      },
    ]);
    expect(call.context.tools?.[0]).not.toHaveProperty("execute");
    expect(call.options.toolChoice).toBe("required");
    const body = JSON.parse(res.bodyText()) as {
      choices: Array<{ message: { tool_calls: unknown[] }; finish_reason: string }>;
    };
    expect(body.choices[0]?.message.tool_calls).toHaveLength(2);
    expect(body.choices[0]?.finish_reason).toBe("tool_calls");
  });

  describe("a custom tool, as GitHub Copilot CLI sends apply_patch to a GPT model", () => {
    const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\n";
    const customCall = { id: "call_1", type: "custom", custom: { name: "apply_patch", input: patch } };
    const request = {
      model: resolved.id,
      messages: [{ role: "user", content: "add a.txt" }],
      tools: [
        { type: "custom", custom: { name: "apply_patch", description: "Edits files", format: { type: "text" } } },
      ],
    };
    const answer = assistant([{ type: "toolCall", id: "call_1", name: "apply_patch", arguments: { input: patch } }]);
    const sentContext = () => (inference.run.mock.calls[0]?.[0] as { context: Context } | undefined)?.context;

    it("reaches the model as a function, and its call returns as a custom call", async () => {
      inference.run.mockReturnValue(eventStream({ result: answer }));
      const { res } = await runChat(request);

      expect(res.statusCode).toBe(200);
      expect(sentContext()?.tools).toMatchObject([{ name: "apply_patch", parameters: { required: ["input"] } }]);
      const body = JSON.parse(res.bodyText()) as { choices: Array<{ message: { tool_calls: unknown[] } }> };
      expect(body.choices[0]?.message.tool_calls).toEqual([customCall]);
    });

    it("returns the custom call when streaming too", async () => {
      inference.run.mockReturnValue(
        eventStream({
          events: [
            {
              type: "toolcall_end",
              contentIndex: 0,
              toolCall: answer.content[0] as Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
              partial: answer,
            },
            { type: "done", reason: "toolUse", message: answer },
          ],
        }),
      );
      const { res } = await runChat({ ...request, stream: true });

      const calls = parseSseData(res.bodyText()).flatMap((event) =>
        (event.choices as Array<{ delta?: { tool_calls?: unknown[] } }>).flatMap(
          (choice) => choice.delta?.tool_calls ?? [],
        ),
      );
      expect(calls).toEqual([{ index: 0, ...customCall }]);
    });

    it("carries the call and its output in the next request", async () => {
      inference.run.mockReturnValue(eventStream({}));
      const { res } = await runChat({
        ...request,
        messages: [
          ...request.messages,
          { role: "assistant", content: null, tool_calls: [customCall] },
          { role: "tool", tool_call_id: "call_1", content: "Added 1 file" },
        ],
      });

      expect(res.statusCode).toBe(200);
      expect(sentContext()?.messages.slice(1)).toMatchObject([
        { role: "assistant", content: [{ type: "toolCall", name: "apply_patch", arguments: { input: patch } }] },
        { role: "toolResult", toolCallId: "call_1", toolName: "apply_patch" },
      ]);
    });
  });

  it("rejects remote Chat images before provider dispatch", async () => {
    const { res } = await runChat({
      model: resolved.id,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "inspect" },
            { type: "image_url", image_url: { url: "https://internal.example/secret.png" } },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.bodyText())).toMatchObject({
      error: { message: "Remote image URLs are not accepted." },
    });
    expect(inference.run).not.toHaveBeenCalled();
  });

  it("accepts a bounded inline image and preserves it as caller input", async () => {
    const data = Buffer.from("image bytes").toString("base64");
    const { res } = await runChat({
      model: resolved.id,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "inspect" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    const call = inference.run.mock.calls[0]?.[0] as { context: Context };
    expect(call.context.messages[0]).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: "inspect" },
        { type: "image", data, mimeType: "image/png" },
      ],
    });
  });

  it("keeps Responses stateless and rejects URL/file references", async () => {
    for (const body of [
      { model: resolved.id, input: "next", previous_response_id: "resp_previous" },
      { model: resolved.id, input: "store", store: true },
      {
        model: resolved.id,
        input: [{ type: "item_reference", id: "item_previous" }],
      },
      {
        model: resolved.id,
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_image",
                source: { type: "url", url: "https://internal.example/image.png" },
              },
            ],
          },
        ],
      },
      {
        model: resolved.id,
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_file",
                source: { type: "url", url: "https://internal.example/file.txt" },
              },
            ],
          },
        ],
      },
    ]) {
      inference.run.mockClear();
      const { res } = await runResponses(body);
      expect(res.statusCode).toBe(400);
      expect(inference.run).not.toHaveBeenCalled();
    }
  });

  it("serves a stateless non-streaming Responses result", async () => {
    const { res } = await runResponses({
      model: resolved.id,
      instructions: "caller instruction",
      input: "response-marker",
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.bodyText())).toMatchObject({
      object: "response",
      status: "completed",
      model: resolved.id,
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "raw answer" }],
        },
      ],
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    });
    const call = inference.run.mock.calls[0]?.[0] as { context: Context };
    expect(call.context).toEqual({
      systemPrompt: "caller instruction",
      messages: [{ role: "user", content: "response-marker", timestamp: expect.any(Number) }],
    });
  });

  it("marks a truncated non-streaming Responses result incomplete", async () => {
    const final = {
      ...assistant([{ type: "text", text: "partial" }]),
      stopReason: "length",
    } satisfies AssistantMessage;
    inference.run.mockReturnValue(eventStream({ result: final }));

    const { res } = await runResponses({ model: resolved.id, input: "short limit" });

    expect(JSON.parse(res.bodyText())).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "message", status: "incomplete" }],
    });
  });

  it("preserves function names across a Responses tool continuation", async () => {
    const { res } = await runResponses({
      model: resolved.id,
      input: [
        {
          type: "function_call",
          call_id: "call_lookup",
          name: "lookup",
          arguments: '{"q":"player one"}',
        },
        {
          type: "function_call_output",
          call_id: "call_lookup",
          output: '{"result":"found"}',
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    const call = inference.run.mock.calls[0]?.[0] as { context: Context };
    expect(call.context.messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: [
          expect.objectContaining({
            type: "toolCall",
            id: "call_lookup",
            name: "lookup",
          }),
        ],
      }),
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "call_lookup",
        toolName: "lookup",
      }),
    ]);
  });

  it("maps raw streaming text, tool calls, usage, and completion", async () => {
    const final = assistant([
      { type: "text", text: "hello" },
      { type: "toolCall", id: "call_stream_1", name: "lookup", arguments: { q: "x" } },
      { type: "toolCall", id: "call_stream_2", name: "lookup", arguments: { q: "y" } },
    ]);
    inference.run.mockReturnValue(
      eventStream({
        result: final,
        events: [
          { type: "text_delta", contentIndex: 0, delta: "hello", partial: final },
          {
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: final.content[1] as Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
            partial: final,
          },
          {
            type: "toolcall_end",
            contentIndex: 2,
            toolCall: final.content[2] as Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
            partial: final,
          },
          { type: "done", reason: "toolUse", message: final },
        ],
      }),
    );
    const { res } = await runChat({
      model: resolved.id,
      stream: true,
      messages: [{ role: "user", content: "stream" }],
    });

    expect(res.statusCode).toBe(200);
    expect(res.getHeader("content-type")).toContain("text/event-stream");
    expect(res.bodyText()).toContain('"content":"hello"');
    expect(res.bodyText()).toContain('"name":"lookup"');
    expect(res.bodyText()).toContain('"finish_reason":"tool_calls"');
    expect(res.bodyText()).toContain('"prompt_tokens":7');
    expect(res.bodyText()).toContain("data: [DONE]");
    const toolIndexes = parseSseData(res.bodyText()).flatMap((event) => {
      const choices = event.choices as Array<{ delta?: { tool_calls?: Array<{ index: number }> } }> | undefined;
      return choices?.flatMap((choice) => choice.delta?.tool_calls?.map((call) => call.index) ?? []) ?? [];
    });
    expect(toolIndexes).toEqual([0, 1]);
  });

  it("emits ordered Responses events when a tool call arrives before text", async () => {
    const final = assistant([
      { type: "toolCall", id: "call_first", name: "lookup", arguments: { q: "x" } },
      { type: "text", text: "after tool" },
    ]);
    inference.run.mockReturnValue(
      eventStream({
        result: final,
        events: [
          {
            type: "toolcall_end",
            contentIndex: 0,
            toolCall: final.content[0] as Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
            partial: final,
          },
          { type: "text_delta", contentIndex: 1, delta: "after tool", partial: final },
          { type: "done", reason: "toolUse", message: final },
        ],
      }),
    );

    const { res } = await runResponses({
      model: resolved.id,
      stream: true,
      input: "stream response",
    });

    const events = parseSseData(res.bodyText());
    expect(events.map((event) => event.sequence_number)).toEqual(events.map((_event, index) => index + 1));
    expect(
      events.filter((event) => event.type === "response.output_item.added").map((event) => event.output_index),
    ).toEqual([0, 1]);
    expect(
      events.find((event) => event.type === "response.output_item.added" && event.output_index === 0),
    ).toMatchObject({ item: { type: "function_call", arguments: "" } });
    expect(events.find((event) => event.type === "response.function_call_arguments.done")).toMatchObject({
      output_index: 0,
      name: "lookup",
    });
    const completed = events.find((event) => event.type === "response.completed") as {
      response?: { output?: Array<{ type: string }> };
    };
    expect(completed.response?.output?.map((item) => item.type)).toEqual(["function_call", "message"]);
  });

  it("keeps one timestamp and emits response.incomplete at a streamed length limit", async () => {
    const final = {
      ...assistant([{ type: "text", text: "partial" }]),
      stopReason: "length",
    } satisfies AssistantMessage;
    inference.run.mockReturnValue(
      eventStream({
        events: [
          { type: "text_delta", contentIndex: 0, delta: "partial", partial: final },
          { type: "done", reason: "length", message: final },
        ],
      }),
    );
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000));

    const { res } = await runResponses({
      model: resolved.id,
      stream: true,
      input: "short stream limit",
    }).finally(() => nowSpy.mockRestore());

    const events = parseSseData(res.bodyText());
    const created = events.find((event) => event.type === "response.created") as {
      response?: { created_at?: number };
    };
    const incomplete = events.find((event) => event.type === "response.incomplete") as {
      response?: {
        created_at?: number;
        status?: string;
        incomplete_details?: { reason?: string };
        output?: Array<{ status?: string }>;
      };
    };
    expect(events.some((event) => event.type === "response.completed")).toBe(false);
    expect(incomplete.response).toMatchObject({
      created_at: created.response?.created_at,
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ status: "incomplete" }],
    });
  });

  it("keeps one response identity across a streamed failure", async () => {
    const failedMessage = {
      ...assistant(),
      stopReason: "error",
      errorMessage: "private upstream detail",
    } satisfies AssistantMessage;
    inference.run.mockReturnValue(
      eventStream({
        events: [{ type: "error", reason: "error", error: failedMessage }],
      }),
    );

    const { res } = await runResponses({
      model: resolved.id,
      stream: true,
      input: "fail",
    });
    const events = parseSseData(res.bodyText());
    const created = events.find((event) => event.type === "response.created") as {
      response?: { id?: string };
    };
    const failed = events.find((event) => event.type === "response.failed") as {
      response?: { id?: string; error?: { message?: string } };
    };
    expect(failed.response?.id).toBe(created.response?.id);
    expect(failed.response?.error?.message).toBe("Upstream inference failed.");
    expect(res.bodyText()).not.toContain("private upstream detail");
  });

  it("rejects Azure Responses tool choice instead of silently ignoring it", async () => {
    const azureResolved = {
      ...resolved,
      id: "azure/test-model",
      model: {
        ...rawModel,
        provider: "azure",
        api: "azure-openai-responses",
      } as Model<"azure-openai-responses">,
    };
    inference.resolve.mockResolvedValueOnce(azureResolved);

    const { res } = await runChat({
      model: azureResolved.id,
      messages: [{ role: "user", content: "do not call" }],
      tools: [{ type: "function", function: { name: "lookup", parameters: {} } }],
      tool_choice: "none",
    });

    expect(res.statusCode).toBe(400);
    expect(res.bodyText()).toContain("tool_choice");
    expect(inference.run).not.toHaveBeenCalled();
  });

  it("does not start inference after the client aborts during model resolution", async () => {
    let release!: (value: typeof resolved) => void;
    inference.resolve.mockReturnValueOnce(
      new Promise<typeof resolved>((resolvePromise) => {
        release = resolvePromise;
      }),
    );
    const { handleProtocolProxyChatRequest } = await import("./protocol-proxy-openai.js");
    const req = makeReq({
      model: resolved.id,
      messages: [{ role: "user", content: "abort" }],
    });
    const res = makeRes();
    const pending = handleProtocolProxyChatRequest(req, res, {});
    await vi.waitFor(() => expect(inference.resolve).toHaveBeenCalled());

    req.emit("aborted");
    release(resolved);
    await pending;

    expect(inference.run).not.toHaveBeenCalled();
  });

  it("says to switch Chat on when the only account that could serve is used only when picked", async () => {
    inference.resolve.mockImplementationOnce(async (params: { onKeptForPick?: () => void }) => {
      params.onKeptForPick?.();
      return undefined;
    });
    const { res } = await runChat({ model: "openai/gpt-test", messages: [{ role: "user", content: "hi" }] });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.bodyText()).error.message).toBe(
      "The account that could serve this request is used only when picked, so nothing was sent. Switch Chat on for that account in its Used for panel (Admin, Accounts & Pools). Arc's own chats can then use it by themselves too.",
    );
    expect(inference.run).not.toHaveBeenCalled();
  });

  it("sanitizes model and provider failures", async () => {
    inference.resolve.mockResolvedValueOnce(undefined);
    const unavailable = await runChat({
      model: "private/missing",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(unavailable.res.statusCode).toBe(404);
    expect(unavailable.res.bodyText()).not.toContain("/test/agent");

    inference.resolve.mockResolvedValue(resolved);
    inference.run.mockReturnValue(eventStream({ error: new Error("secret provider detail /data/auth-profiles.json") }));
    const failed = await runChat({
      model: resolved.id,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(failed.res.statusCode).toBe(502);
    expect(failed.res.bodyText()).toContain("Upstream inference failed.");
    expect(failed.res.bodyText()).not.toContain("auth-profiles");
    expect(failed.res.bodyText()).not.toContain("provider-secret");
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("auth-profiles");
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("provider-secret");
  });

  // #155: OpenCode's turns on a Claude model failed as "Upstream inference failed" with nothing in the log to say the
  // provider refused the request; its own status is logged beside the caller's, its words are not.
  it("logs the provider's own status when it refused the request", async () => {
    inference.resolve.mockResolvedValue(resolved);
    const refused = Object.assign(new Error("provider words /data/auth-profiles.json"), { status: 400 });
    inference.run.mockReturnValue(eventStream({ error: refused }));
    logger.warn.mockClear();
    const failed = await runChat({ model: resolved.id, messages: [{ role: "user", content: "hi" }] });
    expect(failed.res.statusCode).toBe(502);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("(status 502, upstream 400)"));
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("auth-profiles");
  });

  it("enforces the configured body limit before model resolution", async () => {
    const { res } = await runChat(
      {
        model: resolved.id,
        messages: [{ role: "user", content: "larger than limit" }],
      },
      8,
    );
    expect(res.statusCode).toBe(413);
    expect(inference.resolve).not.toHaveBeenCalled();
    expect(inference.run).not.toHaveBeenCalled();
  });

  it("lists exactly the raw callable model ids", async () => {
    const { handleProtocolProxyModelsRequest } = await import("./protocol-proxy-openai.js");
    const res = makeRes();
    await handleProtocolProxyModelsRequest(res, {});
    await res.settled;

    expect(JSON.parse(res.bodyText())).toEqual({
      object: "list",
      data: [
        {
          id: resolved.id,
          object: "model",
          created: 0,
          owned_by: rawModel.provider,
        },
      ],
    });
  });
});

// #427: proxy calls billed a provider and appeared in no usage surface. Both
// stores have to see every completed call. #430 added the per-call log beside
// the totals, so a failed call is now visible without ever becoming spend.
describe("raw proxy spend attribution", () => {
  const key = { id: "ak_test", name: "Partner app" };
  let directory = "";

  function priced(message = assistant()): AssistantMessage {
    return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: 0.25 } } };
  }

  async function ledgerRows() {
    const { listUsageRollups } = await import("./usage-db/store.js");
    return listUsageRollups({
      startMs: Date.now() - 86_400_000,
      endMs: Date.now() + 86_400_000,
      source: "proxy-call",
    });
  }

  async function loggedEvents() {
    const { listUsageEvents } = await import("./usage-db/store.js");
    return listUsageEvents({ source: "proxy-call" }).events;
  }

  async function ringStats() {
    const { getClientUsageStats } = await import("./client-usage-store.js");
    return getClientUsageStats().clients;
  }

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "player-one-db-proxy-usage-"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    setUsageDbPathForTests(join(directory, "usage.db"));
    migratePlayerOneDb(getPlayerOneDb());
    const { resetClientUsageForTest } = await import("./client-usage-store.js");
    resetClientUsageForTest();
  });

  afterEach(async () => {
    const { resetClientUsageForTest } = await import("./client-usage-store.js");
    resetClientUsageForTest();
    closePlayerOneDb();
    closeUsageDb();
    setPlayerOneDbPathForTests(null);
    setUsageDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  it("records a completed chat call against the key that paid for it", async () => {
    inference.run.mockReturnValue(eventStream({ result: priced() }));

    const { res } = await runChat(
      { model: resolved.id, messages: [{ role: "user", content: "bill me" }] },
      undefined,
      key,
    );

    expect(res.statusCode).toBe(200);
    // The ledger keeps the raw split the provider reported.
    expect(await ledgerRows()).toEqual([
      expect.objectContaining({
        subjectId: key.id,
        model: resolved.id,
        calls: 1,
        inputTokens: 4,
        outputTokens: 3,
        cacheReadTokens: 1,
        cacheWriteTokens: 2,
        costUsd: 0.25,
      }),
    ]);
    // The live ring mirrors the prompt-token rollup the caller was shown.
    expect(await ringStats()).toEqual([
      expect.objectContaining({
        tag: key.name,
        kind: "api-key",
        day: expect.objectContaining({ calls: 1, inputTokens: 7, outputTokens: 3 }),
      }),
    ]);
  });

  it("records Anthropic's refusal of a Claude sign-in by its code, and answers as for any other 400", async () => {
    const model = "anthropic/claude-opus-5-5";
    inference.resolve.mockResolvedValue({
      ...resolved,
      id: model,
      model: { ...rawModel, provider: "anthropic", id: "claude-opus-5-5" },
      profileId: "anthropic:plan",
    });
    const answersTo = async (words: string) => {
      const error = Object.assign(new Error(words), { status: 400 });
      inference.run.mockReturnValue(eventStream({ error }));
      const chat = await runChat({ model, messages: [{ role: "user", content: "hi" }] }, undefined, key);
      const responses = await runResponses({ model, input: "hi" }, key);
      return [chat.res, responses.res].map((res) => ({ status: res.statusCode, body: JSON.parse(res.bodyText()) }));
    };
    const refused = await answersTo("Third-party apps now draw from your extra usage, not your plan limits.");
    const { summarizeUsageEventOutcomes } = await import("./usage-db/store.js");
    expect(summarizeUsageEventOutcomes({ source: "proxy-call" })).toMatchObject({
      error: 2,
      lastError: { upstreamStatus: 400, errorReason: "claude_sign_in_extra_usage" },
    });
    expect(refused[0]).toEqual({
      status: 502,
      body: { error: { message: "Upstream inference failed.", type: "api_error" } },
    });
    expect(refused).toEqual(await answersTo("max_tokens is too large"));
  });

  it("records a streamed chat call exactly once", async () => {
    const final = priced();
    inference.run.mockReturnValue(
      eventStream({
        result: final,
        events: [
          { type: "text_delta", contentIndex: 0, delta: "raw answer", partial: final },
          { type: "done", reason: "stop", message: final },
        ],
      }),
    );

    await runChat(
      { model: resolved.id, stream: true, messages: [{ role: "user", content: "stream" }] },
      undefined,
      key,
    );

    expect(await ledgerRows()).toMatchObject([{ calls: 1, outputTokens: 3, costUsd: 0.25 }]);
    expect(await ringStats()).toMatchObject([{ day: { calls: 1 } }]);
  });

  it("records a non-streaming Responses call", async () => {
    inference.run.mockReturnValue(eventStream({ result: priced() }));

    await runResponses({ model: resolved.id, input: "bill me" }, key);

    expect(await ledgerRows()).toMatchObject([{ calls: 1, inputTokens: 4, costUsd: 0.25 }]);
  });

  it("records a streamed Responses call exactly once", async () => {
    const final = priced();
    inference.run.mockReturnValue(
      eventStream({
        events: [
          { type: "text_delta", contentIndex: 0, delta: "raw answer", partial: final },
          { type: "done", reason: "stop", message: final },
        ],
      }),
    );

    await runResponses({ model: resolved.id, stream: true, input: "stream" }, key);

    expect(await ledgerRows()).toMatchObject([{ calls: 1, costUsd: 0.25 }]);
  });

  it("accumulates repeat calls into one row per key, day and model", async () => {
    inference.run.mockReturnValue(eventStream({ result: priced() }));
    const body = { model: resolved.id, messages: [{ role: "user", content: "again" }] };

    await runChat(body, undefined, key);
    await runChat(body, undefined, key);

    expect(await ledgerRows()).toMatchObject([{ calls: 2, inputTokens: 8, costUsd: 0.5 }]);
  });

  it("bills nothing when the provider fails", async () => {
    inference.run.mockReturnValue(eventStream({ error: new Error("upstream down") }));

    const { res } = await runChat(
      { model: resolved.id, messages: [{ role: "user", content: "fails" }] },
      undefined,
      key,
    );

    expect(res.statusCode).toBe(502);
    expect(await ledgerRows()).toEqual([]);
    expect(await ringStats()).toEqual([]);
    // The call is still inspectable: that is the whole point of the log.
    expect(await loggedEvents()).toMatchObject([
      { subjectId: key.id, outcome: "error", costUsd: 0, inputTokens: 0, outputTokens: 0 },
    ]);
  });

  it("records enough of the prompt to recognise the call, and none of the answer", async () => {
    inference.run.mockReturnValue(eventStream({ result: priced() }));

    await runChat(
      {
        model: resolved.id,
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "  summarise this   invoice for me " },
        ],
      },
      undefined,
      key,
    );

    const [event] = await loggedEvents();
    expect(event).toMatchObject({
      preview: "summarise this invoice for me",
      promptMsgs: 2,
      promptChars: "be brief".length + "  summarise this   invoice for me ".length,
    });
    expect(event?.promptSha).toMatch(/^[0-9a-f]{16}$/);
    // The completion is never stored: this is accounting, not a transcript.
    expect(JSON.stringify(event)).not.toContain("raw answer");
  });

  it("keeps the counts but drops the excerpt for a key with previews turned off", async () => {
    inference.run.mockReturnValue(eventStream({ result: priced() }));

    await runChat({ model: resolved.id, messages: [{ role: "user", content: "confidential request" }] }, undefined, {
      ...key,
      storePreview: false,
    });

    const [event] = await loggedEvents();
    expect(event?.preview).toBeNull();
    expect(event?.promptChars).toBe("confidential request".length);
    expect(event?.promptSha).toMatch(/^[0-9a-f]{16}$/);
  });

  it("serves the call even when the ledger write throws", async () => {
    inference.run.mockReturnValue(eventStream({ result: priced() }));
    // A metering fault must degrade the numbers, never the request. Parent the
    // store on a regular file so opening it genuinely cannot succeed.
    closeUsageDb();
    setUsageDbPathForTests(join(directory, "1p.db", "usage.db"));

    const { res } = await runChat(
      { model: resolved.id, messages: [{ role: "user", content: "still works" }] },
      undefined,
      key,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.bodyText())).toMatchObject({
      choices: [{ message: { content: "raw answer" } }],
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("usage accounting failed"));
    // The numbers are what degrades: the call was served in full and only the
    // accounting was lost.
    setUsageDbPathForTests(join(directory, "usage.db"));
    expect(await ledgerRows()).toEqual([]);
  });
});

describe("a harness session's key on the chat-completions route", () => {
  // Kimi Code and OpenCode speak chat completions (2026-11-18): an id the endpoint does not serve, named by a harness
  // session's key on its session model's provider, is served as the session's model, as on the Responses route.
  afterEach(async () => {
    const { resetHarnessSessionKeysForTests } = await import("../seat-keys/harness-session-registry.js");
    resetHarnessSessionKeysForTests();
  });

  it("serves an unserved id as the session's model, and leaves any other key's 404 standing", async () => {
    const { holdHarnessSessionKey } = await import("../seat-keys/harness-session-registry.js");
    holdHarnessSessionKey({
      keyId: "ak_harness",
      sessionKey: "agent:kimi:acp:s1",
      harness: "kimi",
      access: {
        token: "ek_harness", // secret-scan-ok: a test fixture
        endpoints: {},
        models: { main: "test-model", provider: "test-provider", served: [{ id: "test-model", names: {} }] },
      },
    });
    inference.resolve.mockImplementation(async ({ requested }: { requested: string }) =>
      requested === resolved.id ? resolved : undefined,
    );
    const body = { model: "test-provider/old-model", messages: [{ role: "user", content: "hi" }] };

    harnessCaller.of.mockReturnValue({ keyId: "ak_harness", sessionKey: "agent:kimi:acp:s1", harness: "kimi" });
    const routed = await runChat(body, undefined, { id: "ak_harness", name: "Harness key" });
    expect(routed.res.statusCode).toBe(200);
    expect(inference.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ requested: resolved.id }));

    harnessCaller.of.mockReturnValue(undefined);
    const other = await runChat(body, undefined, { id: "ak_app", name: "An app's key" });
    expect(other.res.statusCode).toBe(404);
  });
});
