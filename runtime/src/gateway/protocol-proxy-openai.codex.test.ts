import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import type { AssistantMessage, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";

/**
 * A Responses request the way Codex CLI builds it, pointed at a custom
 * provider with `wire_api = "responses"`.
 *
 * The shapes below come from the Codex source (`codex-rs/codex-api/src/common.rs`,
 * `codex-rs/protocol/src/models.rs`, `codex-rs/tools/src/tool_spec.rs`): every
 * request is streamed, carries `store: false`, an `include` list, a
 * `parallel_tool_calls` flag, `tool_choice: "auto"` and, by default, a hosted
 * `web_search` tool beside its function tools.
 */

const inference = vi.hoisted(() => ({ list: vi.fn(), resolve: vi.fn(), run: vi.fn() }));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: inference.resolve,
  runProtocolProxyModel: inference.run,
}));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: vi.fn() }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: vi.fn() }));

const model = {
  provider: "test-provider",
  id: "test-model",
  name: "Test Model",
  api: "openai-responses",
  baseUrl: "https://provider.example/v1",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
} as Model<"openai-responses">;

const resolved = { id: "test-provider/test-model", model, apiKey: "k", stream: vi.fn() }; // secret-scan-ok: test fixture

const answer = {
  role: "assistant",
  content: [{ type: "text", text: "done" }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  stopReason: "stop",
  timestamp: 1,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
} as unknown as AssistantMessage;

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function makeReq(body: unknown): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

function makeRes() {
  const chunks: Buffer[] = [];
  const headers = new Map<string, unknown>();
  let headersSent = false;
  let finished!: () => void;
  const settled = new Promise<void>((resolve) => (finished = resolve));
  const res = new Writable({
    write(chunk, _encoding, callback) {
      headersSent = true;
      chunks.push(Buffer.from(chunk));
      callback();
    },
  }) as unknown as ServerResponse & { text: () => string; headers: Map<string, unknown>; settled: Promise<void> };
  res.once("finish", finished);
  res.statusCode = 200;
  res.headers = headers;
  res.settled = settled;
  res.setHeader = ((name: string, value: unknown) => {
    headers.set(name.toLowerCase(), value);
    return res;
  }) as never;
  res.getHeader = (name: string) => headers.get(name.toLowerCase()) as never;
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.text = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

const KEY_A = { id: "key-a", name: "Key A" };
const KEY_B = { id: "key-b", name: "Key B" };

async function post(body: Record<string, unknown>, apiKey: { id: string; name: string } | null = KEY_A) {
  const { handleProtocolProxyResponsesRequest } = await import("./protocol-proxy-openai.js");
  const res = makeRes();
  await handleProtocolProxyResponsesRequest(makeReq({ model: resolved.id, ...body }), res, {
    apiKey: apiKey ?? undefined,
  });
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

const lastRun = () => inference.run.mock.calls.at(-1)?.[0] as { context: Context; options: Record<string, unknown> };

const execTool = {
  type: "function",
  name: "exec_command",
  description: "Runs a command",
  strict: false,
  parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
};

beforeEach(() => {
  vi.clearAllMocks();
  inference.resolve.mockResolvedValue(resolved);
  inference.run.mockReturnValue({
    result: async () => answer,
    async *[Symbol.asyncIterator]() {
      yield { type: "done", reason: "stop", message: answer };
    },
  } as unknown as AssistantMessageEventStream);
});

describe("Responses requests as Codex CLI sends them", () => {
  it("answers the whole request Codex builds for a custom provider", async () => {
    const res = await post({
      stream: true,
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "base instructions" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "fix the bug" }] },
        { type: "function_call", name: "exec_command", arguments: '{"cmd":"ls"}', call_id: "call_1" },
        { type: "function_call_output", call_id: "call_1", output: "a.ts\nb.ts" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }], phase: "commentary" },
      ],
      tools: [execTool, { type: "web_search", external_web_access: false }],
      tool_choice: "auto",
      parallel_tool_calls: false,
      reasoning: { summary: "auto" },
      store: false,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "019a1c0e-6f4b-7c3a-9d2e-5b8a4c7e1f20",
      text: { verbosity: "low" },
      client_metadata: { "x-codex-installation-id": "abc" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.text()).toContain("response.completed");
    expect(lastRun().context.systemPrompt).toBe("base instructions");
    expect(lastRun().context.tools?.map((tool) => tool.name)).toEqual(["exec_command"]);
  });

  it("accepts a request whose reasoning field is null", async () => {
    const res = await post({ stream: true, input: "hi", reasoning: null, store: false });

    expect(res.statusCode).toBe(200);
  });

  it("accepts the hosted web_search tool Codex sends by default and names it as left out", async () => {
    const res = await post({
      input: "hi",
      tools: [{ type: "web_search", external_web_access: false }, execTool],
    });

    expect(res.statusCode).toBe(200);
    expect(lastRun().context.tools?.map((tool) => tool.name)).toEqual(["exec_command"]);
    expect(res.headers.get(PROXY_UNSUPPORTED_HEADER)).toBe("web-search");
  });

  it("still refuses a tool kind it can neither run nor leave out", async () => {
    const res = await post({
      input: "hi",
      tools: [{ type: "custom", name: "apply_patch", description: "", format: { type: "grammar" } }],
    });

    expect(res.statusCode).toBe(400);
    expect(inference.run).not.toHaveBeenCalled();
  });

  it("names nothing when a request carries nothing it leaves out", async () => {
    const res = await post({ input: "hi", tools: [execTool] });

    expect(res.headers.has(PROXY_UNSUPPORTED_HEADER)).toBe(false);
  });

  it("carries a function_call_output whose output is a content array with an image", async () => {
    const res = await post({
      input: [
        { type: "message", role: "user", content: "look" },
        { type: "function_call", name: "view_image", arguments: "{}", call_id: "call_img" },
        {
          type: "function_call_output",
          call_id: "call_img",
          output: [
            { type: "input_text", text: "image attached" },
            { type: "input_image", image_url: `data:image/png;base64,${PNG_1X1}` },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    const result = lastRun().context.messages.find((message) => message.role === "toolResult");
    expect(result?.content).toEqual([
      { type: "text", text: "image attached" },
      { type: "image", data: PNG_1X1, mimeType: "image/png" },
    ]);
  });

  it("carries a function_call_output that is an empty string", async () => {
    const res = await post({
      input: [
        { type: "message", role: "user", content: "run it" },
        { type: "function_call", name: "exec_command", arguments: '{"cmd":"true"}', call_id: "call_empty" },
        { type: "function_call_output", call_id: "call_empty", output: "" },
      ],
    });

    expect(res.statusCode).toBe(200);
    const result = lastRun().context.messages.find((message) => message.role === "toolResult");
    expect(result?.content).toEqual([{ type: "text", text: "" }]);
  });

  it("carries the text parts of a function_call_output array as sent, empty and with their whitespace", async () => {
    // RED before: an empty part was a 400, and the others were trimmed, while
    // the plain-string form of the same output was carried untouched.
    const res = await post({
      input: [
        { type: "message", role: "user", content: "run it" },
        { type: "function_call", name: "exec_command", arguments: '{"cmd":"true"}', call_id: "call_parts" },
        {
          type: "function_call_output",
          call_id: "call_parts",
          output: [
            { type: "input_text", text: "" },
            { type: "input_text", text: "  indented\n" },
          ],
        },
      ],
    });

    expect(res.statusCode).toBe(200);
    const result = lastRun().context.messages.find((message) => message.role === "toolResult");
    expect(result?.content).toEqual([
      { type: "text", text: "" },
      { type: "text", text: "  indented\n" },
    ]);
  });

  it("still refuses a function_call_output text part that has no text", async () => {
    const res = await post({
      input: [
        { type: "message", role: "user", content: "run it" },
        { type: "function_call", name: "exec_command", arguments: "{}", call_id: "call_bad_part" },
        { type: "function_call_output", call_id: "call_bad_part", output: [{ type: "input_text" }] },
      ],
    });

    expect(res.statusCode).toBe(400);
  });

  it("carries the text parts of a Chat Completions tool message as sent too", async () => {
    const { handleProtocolProxyChatRequest } = await import("./protocol-proxy-openai.js");
    const res = makeRes();
    await handleProtocolProxyChatRequest(
      makeReq({
        model: resolved.id,
        messages: [
          { role: "user", content: "run it" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "exec_command", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "" }] },
        ],
      }),
      res,
      { apiKey: KEY_A },
    );

    expect(res.statusCode).toBe(200);
    const result = lastRun().context.messages.find((message) => message.role === "toolResult");
    expect(result?.content).toEqual([{ type: "text", text: "" }]);
  });

  it("refuses a function_call_output that is neither text nor a content array", async () => {
    const res = await post({
      input: [
        { type: "message", role: "user", content: "run it" },
        { type: "function_call", name: "exec_command", arguments: "{}", call_id: "call_bad" },
        { type: "function_call_output", call_id: "call_bad", output: { ok: true } },
      ],
    });

    expect(res.statusCode).toBe(400);
  });

  it("leaves out a replayed reasoning item and names it", async () => {
    const res = await post({
      input: [
        { type: "message", role: "user", content: "think" },
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
        { type: "message", role: "user", content: "again" },
      ],
    });

    expect(res.statusCode).toBe(200);
    expect(lastRun().context.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(res.headers.get(PROXY_UNSUPPORTED_HEADER)).toBe("reasoning-items");
  });

  it("still refuses an item reference, which has nothing to refer to", async () => {
    const res = await post({ input: [{ type: "item_reference", id: "msg_1" }] });

    expect(res.statusCode).toBe(400);
  });

  it("names a structured-output request it cannot enforce", async () => {
    const res = await post({
      input: "hi",
      text: { format: { type: "json_schema", name: "codex_output_schema", strict: true, schema: {} } },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers.get(PROXY_UNSUPPORTED_HEADER)).toBe("text-format");
  });

  it("does not name a plain verbosity setting, which changes nothing it was asked for", async () => {
    const res = await post({ input: "hi", text: { verbosity: "low" } });

    expect(res.headers.has(PROXY_UNSUPPORTED_HEADER)).toBe(false);
  });

  it("names every left-out feature once, sorted", async () => {
    const res = await post({
      input: [
        { type: "message", role: "user", content: "x" },
        { type: "reasoning", summary: [], encrypted_content: "opaque" },
      ],
      tools: [{ type: "web_search" }, { type: "web_search_preview" }, { type: "image_generation" }],
      text: { format: { type: "json_schema", schema: {} } },
    });

    expect(res.headers.get(PROXY_UNSUPPORTED_HEADER)).toBe("image-generation,reasoning-items,text-format,web-search");
  });

  it("carries prompt_cache_key to the engine as a session id scoped to the calling key, the same one every time", async () => {
    const callerValue = "019a1c0e-6f4b-7c3a-9d2e-5b8a4c7e1f20";
    await post({ input: "hi", prompt_cache_key: callerValue });
    const first = lastRun().options.sessionId as string;
    await post({ input: "again", prompt_cache_key: callerValue });
    const second = lastRun().options.sessionId as string;

    expect(first).toBe(second);
    expect(first).toMatch(/^p1-[0-9a-f]{40}$/);
    expect(first).not.toContain(callerValue);
  });

  it("gives two keys that send the same prompt_cache_key two different upstream ids", async () => {
    // RED before scoping: the caller's value went upstream as it was sent, so
    // two key holders shared provider cache routing and session headers.
    await post({ input: "hi", prompt_cache_key: "shared-session" }, KEY_A);
    const forA = lastRun().options.sessionId;
    await post({ input: "hi", prompt_cache_key: "shared-session" }, KEY_B);
    const forB = lastRun().options.sessionId;

    expect(forA).toBeTruthy();
    expect(forB).toBeTruthy();
    expect(forA).not.toBe(forB);
  });

  it("gives one key two different upstream ids for two different values", async () => {
    await post({ input: "hi", prompt_cache_key: "session-1" });
    const one = lastRun().options.sessionId;
    await post({ input: "hi", prompt_cache_key: "session-2" });

    expect(lastRun().options.sessionId).not.toBe(one);
  });

  it("scopes the Chat Completions prompt_cache_key to the calling key as well", async () => {
    const { handleProtocolProxyChatRequest } = await import("./protocol-proxy-openai.js");
    const sessions: unknown[] = [];
    for (const apiKey of [KEY_A, KEY_B]) {
      const res = makeRes();
      await handleProtocolProxyChatRequest(
        makeReq({
          model: resolved.id,
          messages: [{ role: "user", content: "hi" }],
          prompt_cache_key: "shared-session",
        }),
        res,
        { apiKey },
      );
      sessions.push(lastRun().options.sessionId);
    }

    expect(sessions[0]).toMatch(/^p1-[0-9a-f]{40}$/);
    expect(sessions[1]).toMatch(/^p1-[0-9a-f]{40}$/);
    expect(sessions[0]).not.toBe(sessions[1]);
  });

  it("sends no session id when the call carries no key identity to scope it to", async () => {
    await post({ input: "hi", prompt_cache_key: "019a1c0e-6f4b-7c3a-9d2e-5b8a4c7e1f20" }, null);

    expect(lastRun().options.sessionId).toBeUndefined();
  });

  it.each([["has spaces"], ["line\nbreak"], ["x".repeat(129)], [42], [""]])(
    "ignores a prompt_cache_key that is not a plain identifier: %j",
    async (key) => {
      const res = await post({ input: "hi", prompt_cache_key: key });

      expect(res.statusCode).toBe(200);
      expect(lastRun().options.sessionId).toBeUndefined();
    },
  );
});
