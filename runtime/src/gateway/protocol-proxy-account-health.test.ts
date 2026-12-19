/**
 * Fixture tests for translated protocol-proxy account health and cooldown reporting:
 * 429 with Retry-After, 429 burst threshold, 401 auth failure, 400 format no-op,
 * client abort no-op, and 5xx below threshold no-op.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { resetCooldownCoordinatorForTests } from "../agents/cooldown/on-failure.js";
import { resetRateLimitLogForTests } from "../agents/cooldown/rate-limit-log.js";
import { setAccountUsageProviderForTests } from "../agents/cooldown/usage-provider.js";
import { CommandLaneClearedError } from "../process/command-queue.js";
import type { HarnessPool } from "./harness-pool/pool.js";

const testState = vi.hoisted(() => ({
  agentDir: "",
  servingPool: undefined as HarnessPool | undefined,
}));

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

const providerRuntime = vi.hoisted(() => ({
  readAccountLimit: vi.fn((_params?: unknown): unknown => undefined),
  resolveResponsesForward: vi.fn(() => undefined),
}));

vi.mock("../agents/agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => testState.agentDir,
}));
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/provider-runtime.js")>();
  return {
    ...actual,
    readProviderAccountLimitWithPlugin: providerRuntime.readAccountLimit,
    resolveProviderResponsesForward: providerRuntime.resolveResponsesForward,
  };
});
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ ...logger, child: () => logger }),
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: vi.fn(() => true) }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: vi.fn() }));
vi.mock("./harness-pool/caller.js", () => ({ resolveHarnessCaller: vi.fn(() => undefined) }));
vi.mock("./harness-pool/translated.js", () => ({
  servedFromHarnessList: async ({ resolved, onPool }: { resolved: unknown; onPool?: (pool: HarnessPool) => void }) => {
    if (testState.servingPool) {
      onPool?.(testState.servingPool);
    }
    return resolved;
  },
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

const API_KEY = { id: "ak_kimi_health", name: "kimi-local" };
const UPSTREAM_SECRET = "sk-kimi-health-fixture-0123456789abcdef"; // secret-scan-ok: test fixture, not a credential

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

function makeHarnessPool() {
  const store = ensureAuthProfileStore(testState.agentDir, { allowKeychainPrompt: false });
  const limitMet = vi.fn();
  const accountRefused = vi.fn();
  const served = vi.fn(async () => {});
  const pool: HarnessPool = {
    caller: {
      keyId: API_KEY.id,
      harness: "kimi",
      sessionKey: "agent:kimi-local:acp:fixture",
    },
    onLimit: "fallover",
    store,
    walkOptions: { probeStatedRest: false, listed: ["kimi:default"] },
    limitMet,
    accountRefused,
    served,
    limitAtEnd: () => undefined,
    announce: async () => {},
  };
  return { pool, limitMet, accountRefused };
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

function readKimiStats() {
  const fresh = ensureAuthProfileStore(testState.agentDir, { allowKeychainPrompt: false });
  return fresh.usageStats?.["kimi:default"];
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
  setAccountUsageProviderForTests(() => null);
  testState.agentDir = mkdtempSync(join(tmpdir(), "arc-proxy-health-"));
  writeFileSync(
    join(testState.agentDir, "auth-profiles.json"),
    JSON.stringify(
      {
        version: 1,
        profiles: {
          "kimi:default": {
            type: "api_key",
            provider: "kimi",
            key: UPSTREAM_SECRET,
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  inference.run.mockReset();
  inference.resolve.mockResolvedValue(resolvedKimi());
  providerRuntime.readAccountLimit.mockReset();
  providerRuntime.readAccountLimit.mockReturnValue(undefined);
  testState.servingPool = undefined;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setAccountUsageProviderForTests(null);
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
  if (testState.agentDir) {
    rmSync(testState.agentDir, { recursive: true, force: true });
    testState.agentDir = "";
  }
});

describe("translated protocol proxy account health and cooldown reporting", () => {
  it("rests kimi:default until Retry-After and notifies servingPool.limitMet on upstream 429", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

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

    const before = Date.now();
    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });
    const after = Date.now();

    expect(res.statusCode).toBe(429);
    expect(res.getHeader("retry-after")).toBe("120");

    const stats = readKimiStats();
    expect(stats?.usageCooldownUntil).toBeGreaterThanOrEqual(before + 120_000);
    expect(stats?.usageCooldownUntil).toBeLessThanOrEqual(after + 120_000);
    expect(stats?.usageCooldownReason).toBe("retry-after");
    expect(limitMet).toHaveBeenCalledWith(
      "kimi:default",
      expect.objectContaining({ until: stats?.usageCooldownUntil, reason: "retry-after" }),
    );
  });

  it("matches the generic burst threshold on 429 without Retry-After (1 hit does not cool; 3rd hit cools)", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const failedMessage = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded: too many tokens per minute"}}`,
    );
    inference.run.mockImplementation(() => fakeEventStream({ result: failedMessage }));

    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "1" }] });
    expect(readKimiStats()?.usageCooldownUntil).toBeUndefined();
    expect(limitMet).toHaveBeenCalledWith("kimi:default", undefined);

    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "2" }] });
    expect(readKimiStats()?.usageCooldownUntil).toBeUndefined();

    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "3" }] });
    const stats = readKimiStats();
    expect(stats?.usageCooldownUntil).toBeGreaterThan(Date.now());
  });

  it("reports an auth failure and notifies servingPool.accountRefused on upstream 401", async () => {
    const { pool, accountRefused, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const failedMessage = errorAssistant(
      `401 {"type":"error","error":{"type":"authentication_error","message":"Invalid API key"}}`,
    );
    inference.run.mockReturnValue(fakeEventStream({ result: failedMessage }));

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(502);
    const stats = readKimiStats();
    expect(stats?.failureCounts?.auth).toBe(1);
    expect(stats?.cooldownUntil).toBeGreaterThan(Date.now());
    expect(accountRefused).toHaveBeenCalledWith("kimi:default");
    expect(limitMet).not.toHaveBeenCalled();
  });

  it("changes nothing on a 400 format error or a client abort", async () => {
    const { pool, accountRefused, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const formatMessage = errorAssistant(
      `400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens must be greater than 0"}}`,
    );
    inference.run.mockReturnValueOnce(fakeEventStream({ result: formatMessage }));

    const formatRes = await runChat({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(formatRes.statusCode).toBe(502);
    expect(readKimiStats()).toBeUndefined();
    expect(accountRefused).not.toHaveBeenCalled();
    expect(limitMet).not.toHaveBeenCalled();

    const abortErr = Object.assign(new Error("Request was aborted"), { name: "AbortError" });
    inference.run.mockReturnValueOnce(fakeEventStream({ error: abortErr }));
    const req = makeReq({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "abort" }],
    });
    const res = makeRes();
    req.emit("aborted");
    await handleProtocolProxyChatRequest(req, res, { apiKey: API_KEY });
    expect(readKimiStats()).toBeUndefined();
    expect(accountRefused).not.toHaveBeenCalled();
    expect(limitMet).not.toHaveBeenCalled();
  });

  it("changes nothing on a 5xx below threshold (matches strict/forwarded routes)", async () => {
    const { pool, accountRefused, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const err500 = errorAssistant(
      `500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}`,
    );
    const err503 = errorAssistant(`503 {"type":"error","error":{"type":"api_error","message":"Service unavailable"}}`);
    inference.run.mockReturnValueOnce(fakeEventStream({ result: err500 }));
    inference.run.mockReturnValueOnce(fakeEventStream({ result: err503 }));

    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "1" }] });
    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "2" }] });

    expect(readKimiStats()).toBeUndefined();
    expect(accountRefused).not.toHaveBeenCalled();
    expect(limitMet).not.toHaveBeenCalled();
  });

  it("ignores a bare transient throttle and a cancelled command lane", async () => {
    const { pool, accountRefused, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const throttle = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}`,
    );
    inference.run.mockReturnValueOnce(fakeEventStream({ result: throttle }));
    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "throttle" }] });
    expect(readKimiStats()).toBeUndefined();
    expect(limitMet).toHaveBeenCalledWith("kimi:default", undefined);
    expect(accountRefused).not.toHaveBeenCalled();

    limitMet.mockClear();
    inference.run.mockReturnValueOnce(fakeEventStream({ error: new CommandLaneClearedError("session") }));
    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "cancelled" }] });
    expect(readKimiStats()).toBeUndefined();
    expect(limitMet).not.toHaveBeenCalled();
    expect(accountRefused).not.toHaveBeenCalled();
  });

  it("rests kimi:default on sibling translated routes (OpenAI Responses and Anthropic Messages)", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const failed429 = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded. Retry-After: 90"}}`,
    );
    inference.run.mockImplementation(() =>
      fakeEventStream({
        events: [{ type: "error", reason: "error", error: failed429 }],
        result: failed429,
      }),
    );

    const before = Date.now();
    const responsesRes = await runResponses({ model: "kimi/k3.1-pro", stream: false, input: "hi" });
    expect(responsesRes.statusCode).toBe(429);
    expect(readKimiStats()?.usageCooldownUntil).toBeGreaterThanOrEqual(before + 90_000);
    expect(limitMet).toHaveBeenCalledTimes(1);

    const failed429Longer = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded. Retry-After: 180"}}`,
    );
    inference.run.mockImplementation(() =>
      fakeEventStream({
        events: [{ type: "error", reason: "error", error: failed429Longer }],
        result: failed429Longer,
      }),
    );
    const anthropicRes = await runAnthropic({
      model: "kimi/k3.1-pro",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(anthropicRes.statusCode).toBe(429);
    expect(readKimiStats()?.usageCooldownUntil).toBeGreaterThanOrEqual(before + 180_000);
    expect(limitMet).toHaveBeenCalledTimes(2);
  });
});
