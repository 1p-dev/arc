/**
 * Fixture tests for upstream failure preservation on the protocol proxy raw-call path:
 * upstream HTTP status, semantic reason, provider error code, and 429 + Retry-After passthrough. The
 * failure line never carries the upstream's own error text, which can quote what a person sent.
 */
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const inference = vi.hoisted(() => ({
  list: vi.fn(),
  resolve: vi.fn(),
  run: vi.fn(),
}));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ ...logger, child: () => logger }),
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: vi.fn(() => true) }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: vi.fn() }));
vi.mock("./harness-pool/caller.js", () => ({ resolveHarnessCaller: vi.fn(() => undefined) }));
vi.mock("./harness-pool/translated.js", () => ({
  servedFromHarnessList: async ({ resolved }: { resolved: unknown }) => resolved,
}));
vi.mock("./protocol-proxy-inference.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./protocol-proxy-inference.js")>();
  return {
    ...actual,
    listProtocolProxyModels: inference.list,
    resolveProtocolProxyModel: inference.resolve,
    runProtocolProxyModel: (...args: Parameters<typeof actual.runProtocolProxyModel>) =>
      inference.run.getMockImplementation() ? inference.run(...args) : actual.runProtocolProxyModel(...args),
  };
});

const { handleProtocolProxyChatRequest, handleProtocolProxyResponsesRequest } =
  await import("./protocol-proxy-openai.js");
const { handleProtocolProxyAnthropicMessagesRequest } = await import("./protocol-proxy-anthropic.js");
const { recordProxyCall } = await import("./protocol-proxy-shared.js");

const API_KEY = { id: "ak_kimi_fixture", name: "kimi-local" };
const UPSTREAM_SECRET = "sk-kimi-fixture-secret-0123456789abcdef"; // secret-scan-ok: test fixture, not a credential

const kimiModel: Model<"anthropic-messages"> = {
  provider: "kimi",
  id: "k3.1-pro",
  name: "Kimi K3.1 Pro",
  api: "anthropic-messages",
  baseUrl: "https://api.kimi.com/coding/",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

function resolvedKimi(streamImpl?: ReturnType<typeof vi.fn>) {
  return {
    id: "kimi/k3.1-pro",
    model: kimiModel,
    apiKey: UPSTREAM_SECRET,
    profileId: "kimi:default",
    stream: streamImpl ?? vi.fn(),
  };
}

function errorAssistant(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: kimiModel.api,
    provider: kimiModel.provider,
    model: kimiModel.id,
    stopReason: "error",
    errorMessage,
    timestamp: 1,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function fakeEventStream(params: {
  result?: AssistantMessage;
  events?: AssistantMessageEvent[];
  error?: Error;
}): AssistantMessageEventStream {
  return {
    result: async () => {
      if (params.error) {
        throw params.error;
      }
      return params.result ?? errorAssistant("provider failed");
    },
    async *[Symbol.asyncIterator]() {
      if (params.error) {
        throw params.error;
      }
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

type FakeRes = ServerResponse & {
  headerMap: Map<string, string | number | string[]>;
  bodyText: () => string;
  settled: Promise<void>;
};

function makeRes(): FakeRes {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, string | number | string[]>();
  let headersSent = false;
  let resolveFinished!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      headersSent = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  writable.once("finish", resolveFinished);
  const res = writable as unknown as FakeRes;
  res.statusCode = 200;
  res.headerMap = headerMap;
  res.settled = settled;
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    headerMap.set(name.toLowerCase(), value as string | number | string[]);
    return res;
  }) as unknown as FakeRes["setHeader"];
  res.getHeader = (name: string) => headerMap.get(name.toLowerCase());
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.bodyText = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

async function runChat(body: unknown) {
  const req = makeReq(body);
  const res = makeRes();
  await handleProtocolProxyChatRequest(req, res, { apiKey: API_KEY });
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

async function runResponses(body: unknown) {
  const req = makeReq(body);
  const res = makeRes();
  await handleProtocolProxyResponsesRequest(req, res, { apiKey: API_KEY });
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

async function runAnthropic(body: unknown) {
  const req = makeReq(body);
  const res = makeRes();
  await handleProtocolProxyAnthropicMessagesRequest(req, res, { apiKey: API_KEY });
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

function failedCallLines(): string[] {
  return logger.warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("raw proxy call failed"));
}

/** Words an upstream might quote back from the person's message. */
const QUOTED_MESSAGE = "please book the zanzibar trip for my sister";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  inference.run.mockReset();
  inference.resolve.mockResolvedValue(resolvedKimi());
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("protocol proxy upstream failure preservation (fixtures)", () => {
  it("passes upstream 429 through as 429 with Retry-After and logs upstreamStatus + rate_limit reason", async () => {
    const rawBody = JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message: `Too many requests for Bearer ${UPSTREAM_SECRET}: "${QUOTED_MESSAGE}". Retry-After: 45`,
      },
    });
    const failedMessage = errorAssistant(`429 ${rawBody}`);
    inference.run.mockReturnValue(
      fakeEventStream({
        events: [{ type: "error", reason: "error", error: failedMessage }],
        result: failedMessage,
      }),
    );

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(429);
    expect(res.getHeader("retry-after")).toBe("45");
    expect(JSON.parse(res.bodyText())).toMatchObject({
      error: { type: "rate_limit_error" },
    });

    const [line] = failedCallLines();
    expect(line).toBeDefined();
    expect(line).toContain("model=kimi/k3.1-pro");
    expect(line).toContain("profile=kimi:default");
    expect(line).toContain("upstreamStatus=429");
    expect(line).toContain("reason=rate_limit");
    expect(line).toContain("code=rate_limit_error");
    expect(line).not.toContain("reason=unknown");
    expect(line).not.toContain(UPSTREAM_SECRET);
    expect(line).not.toContain("Too many requests");
    expect(line).not.toContain(QUOTED_MESSAGE);
  });

  it("captures HTTP Retry-After header from live fetch on upstream 429 even when pi-ai drops headers", async () => {
    const body = JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "5-hour usage quota exceeded" },
    });
    globalThis.fetch = vi.fn(
      async () =>
        new Response(body, {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "120" },
        }),
    ) as unknown as typeof fetch;

    const realStyleStream = vi.fn(() => {
      const resultPromise = (async () => {
        const response = await globalThis.fetch("https://api.kimi.com/coding/v1/messages", { method: "POST" });
        const text = await response.text();
        return errorAssistant(`${response.status} ${text}`);
      })();
      return {
        result: () => resultPromise,
        async *[Symbol.asyncIterator]() {
          const msg = await resultPromise;
          yield { type: "error", reason: "error", error: msg } as AssistantMessageEvent;
        },
      } as unknown as AssistantMessageEventStream;
    });

    inference.resolve.mockResolvedValue(resolvedKimi(realStyleStream));

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(429);
    expect(res.getHeader("retry-after")).toBe("120");
    const [line] = failedCallLines();
    expect(line).toBeDefined();
    expect(line).toContain("upstreamStatus=429");
    expect(line).toContain("reason=quota");
    expect(line).toContain("destination=https://api.kimi.com");
    expect(line).not.toContain("reason=unknown");
  });

  it("logs upstream 401 as upstreamStatus=401 reason=auth, leaves out the error text, and keeps 502 client status", async () => {
    const failedMessage = errorAssistant(
      `401 {"type":"error","error":{"type":"authentication_error","message":"Invalid API key ${UPSTREAM_SECRET} for: ${QUOTED_MESSAGE}"}}`,
    );
    inference.run.mockReturnValue(fakeEventStream({ result: failedMessage }));

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(502);
    const [line] = failedCallLines();
    expect(line).toBeDefined();
    expect(line).toContain("upstreamStatus=401");
    expect(line).toContain("reason=auth");
    expect(line).not.toContain("reason=unknown");
    expect(line).not.toContain(UPSTREAM_SECRET);
    expect(line).toContain("code=authentication_error");
    expect(line).not.toContain("Invalid API key");
    expect(line).not.toContain(QUOTED_MESSAGE);
    expect(line).not.toContain("body=");
  });

  it("logs upstream 500 as upstreamStatus=500 reason=upstream_5xx and keeps 502 client status", async () => {
    const failedMessage = errorAssistant(
      `500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}`,
    );
    inference.run.mockReturnValue(fakeEventStream({ result: failedMessage }));

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(502);
    const [line] = failedCallLines();
    expect(line).toBeDefined();
    expect(line).toContain("upstreamStatus=500");
    expect(line).toContain("reason=upstream_5xx");
    expect(line).toContain("code=api_error");
    expect(line).not.toContain("Internal server error");
    expect(line).not.toContain("reason=unknown");
  });

  it("logs a network error without an upstream status as upstreamStatus=- and reason=network_error", async () => {
    const netErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    inference.run.mockReturnValue(fakeEventStream({ error: netErr }));

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(502);
    const [line] = failedCallLines();
    expect(line).toBeDefined();
    expect(line).toContain("upstreamStatus=-");
    expect(line).toContain("reason=network_error:ECONNRESET");
    expect(line).not.toContain("fetch failed");
    expect(line).not.toContain("read ECONNRESET");
    expect(line).not.toContain("reason=unknown");
  });

  it("covers sibling translating surfaces (OpenAI Responses and Anthropic Messages) on upstream 429", async () => {
    const failedMessage = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached. Retry-After: 30"}}`,
    );
    inference.run.mockReturnValue(
      fakeEventStream({
        events: [{ type: "error", reason: "error", error: failedMessage }],
        result: failedMessage,
      }),
    );

    const responsesRes = await runResponses({
      model: "kimi/k3.1-pro",
      stream: false,
      input: "hello",
    });
    expect(responsesRes.statusCode).toBe(429);
    expect(responsesRes.getHeader("retry-after")).toBe("30");

    const anthropicRes = await runAnthropic({
      model: "kimi/k3.1-pro",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(anthropicRes.statusCode).toBe(429);
    expect(anthropicRes.getHeader("retry-after")).toBe("30");
    expect(JSON.parse(anthropicRes.bodyText())).toMatchObject({
      type: "error",
      error: { type: "rate_limit_error" },
    });

    const lines = failedCallLines();
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain("upstreamStatus=429");
      expect(line).toContain("reason=rate_limit");
    }
  });

  it("keeps a direct recordProxyCall failure body out of the line, tokens and words alike", () => {
    const failureBody = `${QUOTED_MESSAGE} Bearer sk-ant-api03-secretvalue1234567890abcdef`; // secret-scan-ok: test fixture, not a credential
    recordProxyCall({
      apiKey: API_KEY,
      resolved: resolvedKimi() as unknown as Parameters<typeof recordProxyCall>[0]["resolved"],
      outcome: "error",
      streaming: false,
      startedAt: Date.now(),
      failure: {
        status: 429,
        destination: "https://api.kimi.com",
        profileId: "kimi:default",
        body: failureBody,
      },
    });
    const [line] = failedCallLines();
    expect(line).toContain("upstreamStatus=429");
    expect(line).toContain("reason=rate_limit");
    expect(line).not.toContain("secretvalue1234567890abcdef");
    expect(line).not.toContain(QUOTED_MESSAGE);
  });

  it("never lets an error's own name or code carry text into the reason", () => {
    const failWith = (error: Error) =>
      recordProxyCall({
        apiKey: API_KEY,
        resolved: resolvedKimi() as unknown as Parameters<typeof recordProxyCall>[0]["resolved"],
        outcome: "error",
        streaming: false,
        startedAt: Date.now(),
        failure: { profileId: "kimi:default", error },
      });
    failWith(Object.assign(new Error("failed"), { name: "ProviderError", code: QUOTED_MESSAGE }));
    failWith(Object.assign(new Error("failed"), { name: QUOTED_MESSAGE }));
    failWith(Object.assign(new Error("failed"), { name: "ProviderError", code: "stream_closed" }));
    // Refused before anything was sent: the same check holds.
    failWith(Object.assign(new Error("failed"), { name: "ProtocolRequestError", code: QUOTED_MESSAGE }));

    const lines = failedCallLines();
    expect(lines.map((line) => /reason=(.*)$/.exec(line)?.[1])).toEqual([
      "ProviderError:[redacted]",
      "[redacted]",
      "ProviderError:stream_closed",
      "ProtocolRequestError:[redacted]",
    ]);
    expect(lines.join("\n")).not.toContain("zanzibar");
  });

  it("redacts API keys placed in error.code, and leaves out the message beside it", () => {
    const fiftyOneCharKey = "sk-kimi-1234567890abcdef1234567890abcdef12345678901"; // secret-scan-ok: test fixture, not a credential
    expect(fiftyOneCharKey.length).toBe(51);

    recordProxyCall({
      apiKey: API_KEY,
      resolved: resolvedKimi() as unknown as Parameters<typeof recordProxyCall>[0]["resolved"],
      outcome: "error",
      streaming: false,
      startedAt: Date.now(),
      failure: {
        status: 401,
        destination: "https://api.kimi.com",
        profileId: "kimi:default",
        body: JSON.stringify({ error: { code: UPSTREAM_SECRET, message: "invalid key" } }),
      },
    });
    recordProxyCall({
      apiKey: API_KEY,
      resolved: resolvedKimi() as unknown as Parameters<typeof recordProxyCall>[0]["resolved"],
      outcome: "error",
      streaming: false,
      startedAt: Date.now(),
      failure: {
        status: 401,
        destination: "https://api.kimi.com",
        profileId: "kimi:default",
        body: JSON.stringify({ error: { code: fiftyOneCharKey, message: "invalid key" } }),
      },
    });

    const lines = failedCallLines();
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain("upstreamStatus=401");
      expect(line).toContain("reason=auth");
      expect(line).toContain("code=[redacted]");
      expect(line).not.toContain(UPSTREAM_SECRET);
      expect(line).not.toContain(fiftyOneCharKey);
      expect(line).not.toContain("1234567890abcdef");
      expect(line).not.toContain("invalid key");
    }
  });

  it("writes an SSE rate_limit_error frame when a 429 occurs after the first event", async () => {
    const failedMessage = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}`,
    );
    inference.run.mockReturnValue(
      fakeEventStream({
        events: [
          { type: "text_delta", contentIndex: 0, delta: "hello", partial: errorAssistant("") },
          { type: "error", reason: "error", error: failedMessage },
        ],
      }),
    );

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(200);
    expect(res.bodyText()).toContain('"content":"hello"');
    expect(res.bodyText()).toContain('"type":"rate_limit_error"');
    expect(res.bodyText()).toContain("data: [DONE]");

    const [line] = failedCallLines();
    expect(line).toContain("upstreamStatus=429");
    expect(line).toContain("reason=rate_limit");
  });

  it("aborts cleanly and logs outcome=aborted when the client disconnects while SSE headers are deferred", async () => {
    let capturedSignal: AbortSignal | undefined;
    inference.run.mockImplementation(({ options }: { options?: { signal?: AbortSignal } }) => {
      capturedSignal = options?.signal;
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await new Promise<void>((resolve) => {
              capturedSignal?.addEventListener("abort", () => resolve(), { once: true });
            });
            throw Object.assign(new Error("Request was aborted"), { name: "AbortError" });
          },
        }),
      } as unknown as AssistantMessageEventStream;
    });

    const req = makeReq({
      model: "kimi/k3.1-pro",
      stream: true,
      messages: [{ role: "user", content: "disconnect" }],
    });
    const res = makeRes();
    const pending = handleProtocolProxyChatRequest(req, res, { apiKey: API_KEY });
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(res.headersSent).toBe(false);

    req.emit("aborted");
    await pending;

    expect(capturedSignal?.aborted).toBe(true);
    const infoLines = logger.info.mock.calls.map((c) => String(c[0]));
    expect(infoLines.some((line) => line.includes("raw proxy call failed") && line.includes("outcome=aborted"))).toBe(
      true,
    );
  });
});
