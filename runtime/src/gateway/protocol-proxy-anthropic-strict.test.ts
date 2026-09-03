import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

// Wire pins for the STRICT Anthropic endpoint (/proxy/anthropic).
//
// The whole claim of this endpoint is that it changes nothing, so the pins
// read the OUTBOUND request the upstream would have received and the bytes the
// caller got back, with only the model catalogue and `fetch` doubled.

const inference = vi.hoisted(() => ({ list: vi.fn() }));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: vi.fn(),
  runProtocolProxyModel: vi.fn(),
}));
vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logger }));

function anthropicModel(over: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
  return {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.example",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 64_000,
    ...over,
  } as Model<"anthropic-messages">;
}

function entry(model: Model<"anthropic-messages"> | Model<"openai-completions">) {
  return {
    id: `${model.provider}/${model.id}`,
    model,
    apiKey: "upstream-secret", // secret-scan-ok: test fixture
    stream: vi.fn(),
  };
}

const claude = entry(anthropicModel());
const openai = entry({
  ...anthropicModel(),
  provider: "openai",
  id: "gpt-5",
  api: "openai-completions",
} as unknown as Model<"openai-completions">);

function makeReq(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json", ...headers };
  req.push(typeof body === "string" ? body : JSON.stringify(body));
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

type UpstreamCall = { url: string; init: RequestInit };

function stubFetch(reply: { status?: number; headers?: Record<string, string>; body: string }): {
  calls: UpstreamCall[];
} {
  const calls: UpstreamCall[] = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const encoder = new TextEncoder();
    return Promise.resolve({
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      headers: new Headers({ "content-type": "application/json", ...reply.headers }),
      body: (async function* () {
        yield encoder.encode(reply.body);
      })(),
    } as unknown as Response);
  });
  return { calls };
}

async function runForward(body: unknown, headers: Record<string, string> = {}, apiKey?: { id: string; name: string }) {
  const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
  const req = makeReq(body, headers);
  const res = makeRes();
  await handleProtocolProxyAnthropicForwardRequest(req, res, { apiKey });
  if (res.writableEnded) {
    await res.settled;
  }
  return { res };
}

const MESSAGE_REPLY = JSON.stringify({
  id: "msg_upstream",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "from upstream" }],
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
});

let directory = "";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  directory = mkdtempSync(join(tmpdir(), "anthropic-strict-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  inference.list.mockResolvedValue([claude, openai]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  closeUsageDb();
  closeEasyDb();
  setUsageDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("strict Anthropic endpoint: forwarding", () => {
  it("sends the request body upstream byte for byte", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    // A body carrying a field this gateway has never heard of: exactly the
    // case an allow-listing proxy breaks, so it is what the pin sends.
    const raw =
      '{"model":"claude-sonnet-4-6","max_tokens":64,"messages":[{"role":"user","content":"hi"}],"context_management":{"edits":[]},"some_future_field":{"deep":[1,2]}}';
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq(raw);
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(req, res, {});
    await res.settled;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.anthropic.example/v1/messages");
    expect(calls[0]?.init.body).toBe(raw);
    expect(res.getHeader("x-easy-proxy-unsupported")).toBeUndefined();
  });

  it("forwards anthropic-version and anthropic-beta verbatim and never the caller's own key", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      {
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "context-management-2025-06-27,interleaved-thinking-2025-05-14",
        "anthropic-something-unreleased": "1",
        authorization: "Bearer ek_caller_key",
        "x-api-key": "ek_caller_key",
      },
    );
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["anthropic-beta"]).toBe("context-management-2025-06-27,interleaved-thinking-2025-05-14");
    // An open list, not an allow-list: an unknown anthropic-* header rides too.
    expect(headers["anthropic-something-unreleased"]).toBe("1");
    // The instance's provider credential replaces the caller's scoped key.
    expect(headers["x-api-key"]).toBe("upstream-secret");
    expect(Object.keys(headers)).not.toContain("authorization");
    expect(JSON.stringify(headers)).not.toContain("ek_caller_key");
  });

  it("lets the caller's anthropic-beta win over a header the model row carries", async () => {
    // A model row clobbering anthropic-beta would turn off a capability whose
    // body field is still on the wire, which is a 400 from the provider and a
    // mystery to the caller. The row's other headers still ride along.
    inference.list.mockResolvedValue([
      entry(
        anthropicModel({
          headers: { "anthropic-beta": "row-default", "x-routing-hint": "eu" },
        } as Partial<Model<"anthropic-messages">>),
      ),
    ]);
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      { "anthropic-beta": "caller-beta" },
    );
    const headers = calls[0]?.init.headers as Record<string, string> | undefined;
    expect(headers?.["anthropic-beta"]).toBe("caller-beta");
    expect(headers?.["x-routing-hint"]).toBe("eu");
    // And nothing displaces the instance's credential, which goes on last.
    expect(headers?.["x-api-key"]).toBe("upstream-secret");
  });

  it("supplies the current anthropic-version when a caller omits it", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    await runForward({ model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
    const headers = calls[0]?.init.headers as Record<string, string> | undefined;
    expect(headers?.["anthropic-version"]).toBe("2023-06-01");
  });

  it("relays the upstream status, content type and body unread", async () => {
    stubFetch({
      status: 400,
      headers: { "anthropic-ratelimit-requests-remaining": "12", "request-id": "req_9" },
      body: '{"type":"error","error":{"type":"invalid_request_error","message":"thinking.budget_tokens: too small"}}',
    });
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(400);
    // Verbatim: the client's retry logic reads the upstream's own wording to
    // decide which capability to turn off, and an envelope defeats it.
    expect(res.bodyText()).toBe(
      '{"type":"error","error":{"type":"invalid_request_error","message":"thinking.budget_tokens: too small"}}',
    );
    expect(res.getHeader("anthropic-ratelimit-requests-remaining")).toBe("12");
    expect(res.getHeader("request-id")).toBe("req_9");
  });

  it("pipes an SSE stream through unchanged, pings and all", async () => {
    const stream = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":5}}}\n\n',
      'event: ping\ndata: {"type":"ping"}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    stubFetch({ headers: { "content-type": "text/event-stream" }, body: stream });
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.bodyText()).toBe(stream);
  });

  it("counts tokens off the stream it forwarded, without touching it", async () => {
    const stream =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":5,"cache_creation_input_tokens":7}}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n';
    stubFetch({ headers: { "content-type": "text/event-stream" }, body: stream });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
      {},
      { id: "ak_1", name: "claude-code" },
    );
    const { listUsageEvents } = await import("./usage-db/store.js");
    const { events: rows } = listUsageEvents({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "proxy-call",
      subjectId: "ak_1",
      model: "anthropic/claude-sonnet-4-6",
      outcome: "ok",
      streaming: true,
      inputTokens: 100,
      outputTokens: 42,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
    });
    // Priced with the model's own rates, so a spend column is not all zeros.
    expect(Number(rows[0]?.costUsd)).toBeGreaterThan(0);
  });

  it("counts tokens off a non-streaming reply too", async () => {
    stubFetch({ body: MESSAGE_REPLY });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      {},
      { id: "ak_2", name: "claude-code" },
    );
    const { listUsageEvents } = await import("./usage-db/store.js");
    expect(listUsageEvents({ limit: 10 }).events[0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
      streaming: false,
    });
  });
});

describe("strict Anthropic endpoint: which models it serves", () => {
  it("refuses a model from another family and points at the translating endpoint", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const { res } = await runForward({
      model: "gpt-5",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.bodyText());
    expect(body).toMatchObject({ type: "error", error: { type: "not_found_error" } });
    expect(String(body.error.message)).toContain("translating endpoint");
    expect(calls).toHaveLength(0);
  });

  it("says plainly that a subscription alone cannot serve this endpoint", async () => {
    // The eligibility filter yields no Anthropic-wire row when the only
    // credential is OAuth, which is the July 2026 decision, not a fault.
    inference.list.mockResolvedValue([openai]);
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(404);
    expect(String(JSON.parse(res.bodyText()).error.message)).toContain("subscription");
  });

  it("accepts a qualified id, rewrites only that field, and says it did", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const { res } = await runForward({
      model: "anthropic/claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(200);
    const sent = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(sent.model).toBe("claude-sonnet-4-6");
    expect(sent.max_tokens).toBe(64);
    expect(res.getHeader("x-easy-proxy-unsupported")).toBe("model-id-rewritten");
  });

  it("asks the caller to disambiguate when two providers serve one id", async () => {
    const zai = entry(anthropicModel({ provider: "zai" } as Partial<Model<"anthropic-messages">>));
    inference.list.mockResolvedValue([
      entry(anthropicModel({ provider: "openrouter" } as Partial<Model<"anthropic-messages">>)),
      zai,
    ]);
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(400);
    const message = String(JSON.parse(res.bodyText()).error.message);
    expect(message).toContain("openrouter, zai");
    expect(message).toContain("provider/model");
    // The control: with the canonical provider present there is no ambiguity.
    inference.list.mockResolvedValue([claude, zai]);
    stubFetch({ body: MESSAGE_REPLY });
    const resolvedCall = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(resolvedCall.res.statusCode).toBe(200);
  });
});

describe("strict Anthropic endpoint: bad requests", () => {
  it("calls an oversized body the caller's fault, not the upstream's", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "x".repeat(4096) }],
    });
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(req, res, { maxBodyBytes: 128 });
    await res.settled;
    // 413, not the 502 an unmapped throw would have produced and sent whoever
    // is debugging it to the provider's status page.
    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.bodyText())).toMatchObject({ type: "error", error: { type: "request_too_large" } });
    expect(calls).toHaveLength(0);
  });

  it("refuses a body that is not a JSON object", async () => {
    stubFetch({ body: MESSAGE_REPLY });
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq("not json at all");
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(req, res, {});
    await res.settled;
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.bodyText())).toMatchObject({ error: { type: "invalid_request_error" } });
  });
});

describe("strict Anthropic endpoint: token counting", () => {
  it("forwards a count to the upstream counting route and bills nothing", async () => {
    const { calls } = stubFetch({ body: '{"input_tokens":2095}' });
    const { handleProtocolProxyAnthropicCountTokensRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] });
    const res = makeRes();
    await handleProtocolProxyAnthropicCountTokensRequest(req, res, { apiKey: { id: "ak_3", name: "cc" } });
    await res.settled;
    expect(calls[0]?.url).toBe("https://api.anthropic.example/v1/messages/count_tokens");
    expect(res.bodyText()).toBe('{"input_tokens":2095}');
    // Counting runs no inference, so it is not a call in the spend log.
    const { listUsageEvents } = await import("./usage-db/store.js");
    expect(listUsageEvents({ limit: 10 }).events).toHaveLength(0);
  });
});
