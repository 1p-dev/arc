import { createServer, type Server as HttpServer } from "node:http";
import net from "node:net";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isConnectionRefusedError,
  isLoopbackBaseUrl,
  LOOPBACK_CONNECT_RETRY_DELAYS_MS,
  wrapStreamFnLoopbackConnectRetry,
} from "./loopback-connect-retry.js";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeModel(baseUrl?: string): Model<"openai-completions"> {
  return {
    id: "claude-sonnet-4",
    name: "Local Router Model",
    api: "openai-completions",
    provider: "cliproxy",
    baseUrl: baseUrl ?? "http://127.0.0.1:8317/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16_000,
    maxTokens: 2_048,
  };
}

function makeAssistantMessage(
  model: Model<"openai-completions">,
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

function makeErrorStream(
  model: Model<"openai-completions">,
  errorMessage: string,
  content: AssistantMessage["content"] = [],
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({
    type: "error",
    reason: "error",
    error: makeAssistantMessage(model, {
      content,
      stopReason: "error",
      errorMessage,
    }),
  });
  stream.end();
  return stream;
}

function makeTextStream(model: Model<"openai-completions">, text: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial = makeAssistantMessage(model, { content: [{ type: "text", text }] });
  stream.push({ type: "start", partial: makeAssistantMessage(model) });
  stream.push({ type: "text_start", contentIndex: 0, partial: makeAssistantMessage(model) });
  stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
  stream.push({ type: "text_end", contentIndex: 0, content: text, partial });
  stream.push({ type: "done", reason: "stop", message: partial });
  stream.end();
  return stream;
}

async function collectEvents(stream: AssistantMessageEventStream | Promise<AssistantMessageEventStream>) {
  const events: AssistantMessageEvent[] = [];
  for await (const event of await stream) {
    events.push(event);
  }
  return events;
}

async function reserveClosedLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const openServers: HttpServer[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("isLoopbackBaseUrl", () => {
  it("accepts IPv4, localhost, and IPv6 loopback URLs", () => {
    expect(isLoopbackBaseUrl("http://127.0.0.1:8317/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://127.0.0.2:8317/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://localhost:8317/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://[::1]:8317/v1")).toBe(true);
    expect(isLoopbackBaseUrl("https://127.0.0.1:8317/v1")).toBe(true);
  });

  it("rejects remote, LAN, spoofing, and malformed URLs", () => {
    expect(isLoopbackBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://10.0.0.5:8317/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://192.168.1.20:8317/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://localhost.evil.com:8317/v1")).toBe(false);
    expect(isLoopbackBaseUrl("http://127.0.0.1.evil.com:8317/v1")).toBe(false);
    expect(isLoopbackBaseUrl("")).toBe(false);
    expect(isLoopbackBaseUrl(undefined)).toBe(false);
    expect(isLoopbackBaseUrl("not-a-url")).toBe(false);
  });
});

describe("isConnectionRefusedError", () => {
  it("detects direct ECONNREFUSED text, nested cause codes, and AggregateError entries", () => {
    expect(isConnectionRefusedError({ message: "connect ECONNREFUSED 127.0.0.1:8317" })).toBe(true);
    expect(
      isConnectionRefusedError({ message: "LLM request failed: connection refused by the provider endpoint." }),
    ).toBe(true);
    expect(
      isConnectionRefusedError({
        error: new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
        }),
        message: "fetch failed",
      }),
    ).toBe(true);
    expect(
      isConnectionRefusedError({
        error: new TypeError("fetch failed", {
          cause: new AggregateError(
            [
              Object.assign(new Error("connect ECONNREFUSED ::1:8317"), { code: "ECONNREFUSED" }),
              Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8317"), { code: "ECONNREFUSED" }),
            ],
            "All connections failed",
          ),
        }),
        message: "fetch failed",
      }),
    ).toBe(true);
  });

  it("rejects non-refused errors", () => {
    expect(isConnectionRefusedError({ message: "401 Unauthorized" })).toBe(false);
    expect(isConnectionRefusedError({ message: "429 Too Many Requests" })).toBe(false);
    expect(isConnectionRefusedError({ message: "500 Internal Server Error" })).toBe(false);
    expect(isConnectionRefusedError({ message: "408 Request timed out." })).toBe(false);
    expect(isConnectionRefusedError({ message: "connect ECONNRESET" })).toBe(false);
  });
});

describe("wrapStreamFnLoopbackConnectRetry", () => {
  it("retries with the bounded 500/1000/2000 ms schedule on loopback ECONNREFUSED and succeeds on the same model/provider", async () => {
    expect(LOOPBACK_CONNECT_RETRY_DELAYS_MS).toEqual([500, 1_000, 2_000]);
    const model = makeModel("http://127.0.0.1:8317/v1");
    const delays: number[] = [];
    const onRetry = vi.fn();
    let calls = 0;

    const baseFn: StreamFn = vi.fn((calledModel) => {
      calls += 1;
      expect(calledModel.provider).toBe("cliproxy");
      expect(calledModel.id).toBe("claude-sonnet-4");
      expect(calledModel.baseUrl).toBe("http://127.0.0.1:8317/v1");
      if (calls <= 2) {
        return makeErrorStream(model, "connect ECONNREFUSED 127.0.0.1:8317");
      }
      return makeTextStream(model, "router recovered");
    });

    const wrapped = wrapStreamFnLoopbackConnectRetry(baseFn, {
      sleep: async (ms) => {
        delays.push(ms);
      },
      onRetry,
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(calls).toBe(3);
    expect(delays).toEqual([500, 1_000]);
    expect(onRetry).toHaveBeenCalledTimes(2);
    const done = events.find((event) => event.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.message.content).toEqual([{ type: "text", text: "router recovered" }]);
    }
  });

  it("recovers across a real loopback TCP rebind window when the router binds mid-retry", async () => {
    const port = await reserveClosedLoopbackPort();
    const model = makeModel(`http://127.0.0.1:${port}/v1`);
    let attempts = 0;

    const baseFn: StreamFn = vi.fn(async (calledModel) => {
      attempts += 1;
      const stream = createAssistantMessageEventStream();
      void (async () => {
        try {
          const res = await fetch(`${calledModel.baseUrl}/chat/completions`, {
            method: "POST",
            body: "{}",
          });
          const body = await res.text();
          const msg = makeAssistantMessage(model, { content: [{ type: "text", text: body }] });
          stream.push({ type: "start", partial: makeAssistantMessage(model) });
          stream.push({ type: "text_delta", contentIndex: 0, delta: body, partial: msg });
          stream.push({ type: "done", reason: "stop", message: msg });
          stream.end();
        } catch (err) {
          // Simulate SDK error normalization where cause holds ECONNREFUSED and message is "Connection error."
          const msg = err instanceof Error ? err.message : String(err);
          stream.push({
            type: "error",
            reason: "error",
            error: makeAssistantMessage(model, {
              stopReason: "error",
              errorMessage: msg === "fetch failed" ? "Connection error." : msg,
            }),
          });
          stream.end();
        }
      })();
      return stream;
    });

    let bound = false;
    const wrapped = wrapStreamFnLoopbackConnectRetry(baseFn, {
      delaysMs: [20, 40, 80],
      sleep: async (ms) => {
        if (!bound && attempts === 1) {
          bound = true;
          const srv = createServer((_req, res) => {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("hello after rebind");
          });
          await new Promise<void>((resolve) => srv.listen(port, "127.0.0.1", resolve));
          openServers.push(srv);
        }
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(attempts).toBe(2);
    const done = events.find((event) => event.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.message.content).toEqual([{ type: "text", text: "hello after rebind" }]);
    }
  });

  it("does not retry SDK 'Connection error.' when the loopback port is actually listening", async () => {
    const model = makeModel("http://127.0.0.1:8317/v1");
    let calls = 0;
    const baseFn: StreamFn = vi.fn(() => {
      calls += 1;
      return makeErrorStream(model, "Connection error.");
    });

    const wrapped = wrapStreamFnLoopbackConnectRetry(baseFn, {
      delaysMs: [10, 20, 40],
      isPortListening: async () => true,
      sleep: async () => {},
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(calls).toBe(1);
    expect(events.at(-1)?.type).toBe("error");
  });

  it("fails fast after exhausting all 3 bounded retries when the local router stays down", async () => {
    const model = makeModel("http://127.0.0.1:8317/v1");
    const delays: number[] = [];
    const onRetryExhausted = vi.fn();
    let calls = 0;

    const baseFn: StreamFn = vi.fn(() => {
      calls += 1;
      return makeErrorStream(model, "connect ECONNREFUSED 127.0.0.1:8317");
    });

    const wrapped = wrapStreamFnLoopbackConnectRetry(baseFn, {
      sleep: async (ms) => {
        delays.push(ms);
      },
      onRetryExhausted,
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(calls).toBe(4); // 1 initial + 3 retries
    expect(delays).toEqual([500, 1_000, 2_000]);
    expect(onRetryExhausted).toHaveBeenCalledTimes(1);
    const errEvent = events.at(-1);
    expect(errEvent?.type).toBe("error");
    if (errEvent?.type === "error") {
      expect(errEvent.error.errorMessage).toContain("ECONNREFUSED");
    }
  });

  it("never retries ECONNREFUSED for non-loopback provider URLs", async () => {
    const model = makeModel("https://api.openai.com/v1");
    let calls = 0;
    const baseFn: StreamFn = vi.fn(() => {
      calls += 1;
      return makeErrorStream(model, "connect ECONNREFUSED 104.18.1.1:443");
    });

    const wrapped = wrapStreamFnLoopbackConnectRetry(baseFn, {
      sleep: async () => {},
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(calls).toBe(1);
    expect(events.at(-1)?.type).toBe("error");
  });

  it("never retries after any output or tool call has already been emitted", async () => {
    const model = makeModel("http://127.0.0.1:8317/v1");
    let calls = 0;
    const baseFn: StreamFn = vi.fn(() => {
      calls += 1;
      const stream = createAssistantMessageEventStream();
      const partial = makeAssistantMessage(model, { content: [{ type: "text", text: "partial" }] });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial });
      stream.push({
        type: "error",
        reason: "error",
        error: makeAssistantMessage(model, {
          content: [{ type: "text", text: "partial" }],
          stopReason: "error",
          errorMessage: "connect ECONNREFUSED 127.0.0.1:8317",
        }),
      });
      stream.end();
      return stream;
    });

    const wrapped = wrapStreamFnLoopbackConnectRetry(baseFn, {
      sleep: async () => {},
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(calls).toBe(1);
    expect(events.some((e) => e.type === "text_delta")).toBe(true);
    expect(events.at(-1)?.type).toBe("error");
  });

  it("aborts immediately during retry backoff when the run signal aborts", async () => {
    const model = makeModel("http://127.0.0.1:8317/v1");
    const controller = new AbortController();
    let calls = 0;
    const baseFn: StreamFn = vi.fn(() => {
      calls += 1;
      return makeErrorStream(model, "connect ECONNREFUSED 127.0.0.1:8317");
    });

    const wrapped = wrapStreamFnLoopbackConnectRetry(baseFn, {
      runAbortSignal: controller.signal,
      delaysMs: [5_000, 5_000, 5_000],
      sleep: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          queueMicrotask(() => controller.abort());
        }),
    });

    const events = await collectEvents(wrapped(model, { messages: [] }));
    expect(calls).toBe(1);
    const errEvent = events.at(-1);
    expect(errEvent?.type).toBe("error");
    if (errEvent?.type === "error") {
      expect(errEvent.reason).toBe("aborted");
    }
  });
});
