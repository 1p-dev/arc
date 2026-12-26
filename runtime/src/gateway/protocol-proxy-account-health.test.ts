/**
 * Fixture tests for translated protocol-proxy account health and cooldown reporting:
 * - B1: outside client keys never rest on bursts or Retry-After unless provider reader states a window;
 *       harness callers rest from a real HTTP Retry-After header (never message text) or 3-in-2m burst;
 * - B2: statusless rate_limit_error never trips bursts/probe-floor for outside keys;
 * - 401 auth failure benches and calls accountRefused;
 * - 400 format, client abort, 5xx below threshold, bare throttle, and cancelled lane change nothing;
 * - Mutation pins: exact bench-reason set, !forwarded guard, :via:/router per-model cooldown branch.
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
import { createCliProxyVirtualAccountAdapter } from "../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../extensions/cliproxy/src/virtual-account-errors.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { clearRestingAccountsForTests, isAccountResting } from "../agents/auth-profiles/account-rest.js";
import { resetCooldownCoordinatorForTests } from "../agents/cooldown/on-failure.js";
import { resetRateLimitLogForTests } from "../agents/cooldown/rate-limit-log.js";
import { setAccountUsageProviderForTests } from "../agents/cooldown/usage-provider.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { CommandLaneClearedError } from "../process/command-queue.js";
import type { HarnessPool } from "./harness-pool/pool.js";
import { TRANSLATED_PROXY_BENCH_REASONS } from "./protocol-proxy-account-health.js";

const testState = vi.hoisted(() => ({
  agentDir: "",
  servingPool: undefined as HarnessPool | undefined,
  forwardThrow: undefined as Error | undefined,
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
  resolveResponsesForward: vi.fn((_params?: unknown): unknown => undefined),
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
vi.mock("./protocol-proxy-responses-forward.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./protocol-proxy-responses-forward.js")>();
  return {
    ...actual,
    forwardResponsesToOpenAi: async (...args: Parameters<typeof actual.forwardResponsesToOpenAi>) => {
      if (testState.forwardThrow) {
        throw testState.forwardThrow;
      }
      return await actual.forwardResponsesToOpenAi(...args);
    },
  };
});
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

function resolvedKimi(streamImpl?: ReturnType<typeof vi.fn>, profileId = "kimi:default") {
  return {
    id: "kimi/k3.1-pro",
    model: kimiModel,
    apiKey: UPSTREAM_SECRET,
    profileId,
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

function fetchBackedErrorStream(status: number, body: string, headers: Record<string, string>) {
  globalThis.fetch = vi.fn(
    async () =>
      new Response(body, {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
  ) as unknown as typeof fetch;

  return vi.fn(() => {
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

function readStats(profileId = "kimi:default") {
  const fresh = ensureAuthProfileStore(testState.agentDir, { allowKeychainPrompt: false });
  return fresh.usageStats?.[profileId];
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
  setAccountUsageProviderForTests(() => null);
  testState.agentDir = mkdtempSync(join(tmpdir(), "arc-proxy-health-"));
  testState.forwardThrow = undefined;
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
          "cliproxy:default": {
            type: "api_key",
            provider: "cliproxy",
            key: UPSTREAM_SECRET,
          },
          "kimi:via:cliproxy:a1": {
            type: "api_key",
            provider: "kimi",
            key: UPSTREAM_SECRET,
            accountKind: "subscription",
            servedModels: ["k3.1-pro"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "auth-a1",
              label: "CLIProxyAPI",
            },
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
  providerRuntime.resolveResponsesForward.mockReset();
  providerRuntime.resolveResponsesForward.mockReturnValue(undefined);
  testState.servingPool = undefined;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setAccountUsageProviderForTests(null);
  clearVirtualAccountAdaptersForTests();
  clearCliProxyConnectionHealth();
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
  clearRestingAccountsForTests();
  if (testState.agentDir) {
    rmSync(testState.agentDir, { recursive: true, force: true });
    testState.agentDir = "";
  }
});

describe("translated protocol proxy account health and cooldown reporting", () => {
  it("pins TRANSLATED_PROXY_BENCH_REASONS to the exact non-limit allowlist", () => {
    expect([...TRANSLATED_PROXY_BENCH_REASONS].toSorted()).toEqual([
      "auth",
      "auth_permanent",
      "billing",
      "session_expired",
      "suspended",
    ]);
  });

  it("rests kimi:default until a real HTTP Retry-After header for a harness caller and notifies servingPool.limitMet", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const body = JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "5-hour usage quota exceeded" },
    });
    inference.resolve.mockResolvedValue(resolvedKimi(fetchBackedErrorStream(429, body, { "retry-after": "120" })));

    const before = Date.now();
    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });
    const after = Date.now();

    expect(res.statusCode).toBe(429);
    expect(res.getHeader("retry-after")).toBe("120");

    const stats = readStats();
    expect(stats?.usageCooldownUntil).toBeGreaterThanOrEqual(before + 120_000);
    expect(stats?.usageCooldownUntil).toBeLessThanOrEqual(after + 120_000);
    expect(stats?.usageCooldownReason).toBe("retry-after");
    expect(limitMet).toHaveBeenCalledWith(
      "kimi:default",
      expect.objectContaining({ until: stats?.usageCooldownUntil, reason: "retry-after" }),
    );
  });

  it("does not promote Retry-After parsed only from message text to an account rest, even for a harness caller", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const failedMessage = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded: too many tokens per minute. Retry-After: 3600"}}`,
    );
    inference.run.mockReturnValue(fakeEventStream({ result: failedMessage }));

    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(res.statusCode).toBe(429);
    // Still a burst (1 < 3), never promoted to an account rest from message text alone.
    expect(readStats()?.usageCooldownUntil).toBeUndefined();
    expect(limitMet).toHaveBeenCalledWith("kimi:default", undefined);
  });

  it("never rests an account on 429 bursts or Retry-After for an outside client key unless the provider reader states a window", async () => {
    // Outside client key: no harness servingPool.
    testState.servingPool = undefined;

    const body = JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message: "Rate limit exceeded: too many tokens per minute. Retry-After: 3600",
      },
    });
    inference.resolve.mockResolvedValue(resolvedKimi(fetchBackedErrorStream(429, body, { "retry-after": "3600" })));

    // Even 3 hits with both a real Retry-After header and Retry-After text must not rest kimi:default for an outside key.
    for (let i = 0; i < 3; i += 1) {
      const res = await runChat({
        model: "kimi/k3.1-pro",
        stream: true,
        messages: [{ role: "user", content: `outside-${i}` }],
      });
      expect(res.statusCode).toBe(429);
    }
    expect(readStats()).toBeUndefined();

    // When the provider's own readAccountLimit reader states an account window, an outside key DOES rest it.
    const statedUntil = Date.now() + 3_600_000;
    providerRuntime.readAccountLimit.mockReturnValue({
      kind: "account",
      until: statedUntil,
      reason: "5h-limit",
    });
    await runChat({
      model: "kimi/k3.1-pro",
      stream: true,
      messages: [{ role: "user", content: "outside-stated" }],
    });
    expect(readStats()?.usageCooldownUntil).toBe(statedUntil);
    expect(readStats()?.usageCooldownReason).toBe("5h-limit");
  });

  it("never trips bursts or writes probe floors on statusless rate_limit_error for outside client keys", async () => {
    testState.servingPool = undefined;

    const statuslessRateLimit = errorAssistant(
      JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Rate limit exceeded: too many tokens per minute. Retry-After: 300",
        },
      }),
    );
    inference.run.mockImplementation(() => fakeEventStream({ result: statuslessRateLimit }));

    for (let i = 0; i < 3; i += 1) {
      await runChat({
        model: "kimi/k3.1-pro",
        stream: false,
        messages: [{ role: "user", content: `statusless-outside-${i}` }],
      });
    }
    expect(readStats()).toBeUndefined();

    // Harness callers still count statusless rate limits through the 3-in-2m burst rule.
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;
    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "h1" }] });
    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "h2" }] });
    expect(readStats()?.usageCooldownUntil).toBeUndefined();
    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "h3" }] });
    expect(readStats()?.usageCooldownUntil).toBeGreaterThan(Date.now());
    expect(limitMet).toHaveBeenCalledTimes(3);
  });

  it("matches the generic burst threshold on 429 without Retry-After for a harness caller (1 hit does not cool; 3rd hit cools)", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const failedMessage = errorAssistant(
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded: too many tokens per minute"}}`,
    );
    inference.run.mockImplementation(() => fakeEventStream({ result: failedMessage }));

    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "1" }] });
    expect(readStats()?.usageCooldownUntil).toBeUndefined();
    expect(limitMet).toHaveBeenCalledWith("kimi:default", undefined);

    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "2" }] });
    expect(readStats()?.usageCooldownUntil).toBeUndefined();

    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "3" }] });
    const stats = readStats();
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
    const stats = readStats();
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
    expect(readStats()).toBeUndefined();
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
    expect(readStats()).toBeUndefined();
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

    expect(readStats()).toBeUndefined();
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
    expect(readStats()).toBeUndefined();
    expect(limitMet).toHaveBeenCalledWith("kimi:default", undefined);
    expect(accountRefused).not.toHaveBeenCalled();

    limitMet.mockClear();
    inference.run.mockReturnValueOnce(fakeEventStream({ error: new CommandLaneClearedError("session") }));
    await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "cancelled" }] });
    expect(readStats()).toBeUndefined();
    expect(limitMet).not.toHaveBeenCalled();
    expect(accountRefused).not.toHaveBeenCalled();
  });

  it("does not double-report when forwardResponsesToOpenAi throws before recording", async () => {
    providerRuntime.resolveResponsesForward.mockReturnValue({
      forwards: () => true,
    });
    testState.forwardThrow = Object.assign(
      new Error(`401 {"type":"error","error":{"type":"authentication_error","message":"Invalid API key"}}`),
      { status: 401 },
    );

    const res = await runResponses({ model: "kimi/k3.1-pro", stream: false, input: "forwarded" });
    expect(res.statusCode).toBe(502);
    expect(readStats()).toBeUndefined();
  });

  it("cools only the model (not the whole profile) on a client-key router 429 model_cooldown", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;
    inference.resolve.mockResolvedValue(resolvedKimi(undefined, "cliproxy:default"));

    const routerCooldown = errorAssistant(
      `429 {"error":{"code":"model_cooldown","message":"Model in cooldown","reset_seconds":90}}`,
    );
    inference.run.mockReturnValue(fakeEventStream({ result: routerCooldown }));

    const before = Date.now();
    const res = await runChat({
      model: "kimi/k3.1-pro",
      stream: false,
      messages: [{ role: "user", content: "router" }],
    });

    expect(res.statusCode).toBe(429);
    const stats = readStats("cliproxy:default");
    expect(stats?.modelCooldowns?.["k3.1-pro"]?.until).toBeGreaterThanOrEqual(before + 90_000);
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(stats?.cooldownUntil).toBeUndefined();
    expect(limitMet).toHaveBeenCalledWith(
      "cliproxy:default",
      expect.objectContaining({ until: stats?.modelCooldowns?.["k3.1-pro"]?.until, modelId: "k3.1-pro" }),
    );
  });

  it.each(["fallover", "wait"] as const)(
    "cools nothing when the router quotes a provider overload, and a harness set to wait stays on its account (%s)",
    async (onLimit) => {
      const { pool, limitMet, accountRefused } = makeHarnessPool();
      limitMet.mockReturnValue(onLimit === "wait" ? {} : undefined);
      testState.servingPool = { ...pool, onLimit };
      inference.resolve.mockResolvedValue(resolvedKimi(undefined, "cliproxy:default"));
      inference.run.mockReturnValue(
        fakeEventStream({
          result: errorAssistant(
            `503 {"error":{"message":"auth_unavailable: no auth available (last upstream error: engine_overloaded_error: The engine is currently overloaded)","type":"server_error"}}`,
          ),
        }),
      );

      await runChat({ model: "kimi/k3.1-pro", stream: false, messages: [{ role: "user", content: "router" }] });

      const stats = readStats("cliproxy:default");
      expect(stats?.modelCooldowns).toBeUndefined();
      expect(stats?.cooldownUntil).toBeUndefined();
      expect(limitMet).toHaveBeenCalledExactlyOnceWith("cliproxy:default", undefined, "paused");
      // The call cannot change account, so the next one is what passes this account over.
      expect(isAccountResting("cliproxy:default", "k3.1-pro")).toBe(true);
      expect(accountRefused).toHaveBeenCalledTimes(onLimit === "wait" ? 0 : 1);
    },
  );

  it("never rests, cools, or bursts a client-key router account on statusless rate-limit errors for outside client keys", async () => {
    testState.servingPool = undefined;
    inference.resolve.mockResolvedValue(resolvedKimi(undefined, "cliproxy:default"));

    const statuslessRateLimit = errorAssistant(
      JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Rate limit exceeded: too many tokens per minute",
        },
      }),
    );
    inference.run.mockImplementation(() => fakeEventStream({ result: statuslessRateLimit }));

    for (let i = 0; i < 3; i += 1) {
      await runChat({
        model: "kimi/k3.1-pro",
        stream: false,
        messages: [{ role: "user", content: `router-outside-statusless-${i}` }],
      });
    }
    expect(readStats("cliproxy:default")).toBeUndefined();
  });

  it("never rests, cools, or bursts a :via: virtual account on statusless rate-limit errors for outside client keys", async () => {
    testState.servingPool = undefined;
    inference.resolve.mockResolvedValue(resolvedKimi(undefined, "kimi:via:cliproxy:a1"));

    const statuslessRateLimit = errorAssistant(
      JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Rate limit exceeded: too many tokens per minute",
        },
      }),
    );
    inference.run.mockImplementation(() => fakeEventStream({ result: statuslessRateLimit }));

    for (let i = 0; i < 3; i += 1) {
      await runChat({
        model: "kimi/k3.1-pro",
        stream: false,
        messages: [{ role: "user", content: `via-outside-statusless-${i}` }],
      });
    }
    expect(readStats("kimi:via:cliproxy:a1")).toBeUndefined();
  });

  it("cools only the model (never benches the whole router profile) for a harness caller on statusless rate-limit errors", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;
    inference.resolve.mockResolvedValue(resolvedKimi(undefined, "cliproxy:default"));

    const statuslessRateLimit = errorAssistant(
      JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Rate limit exceeded: too many tokens per minute",
        },
      }),
    );
    inference.run.mockImplementation(() => fakeEventStream({ result: statuslessRateLimit }));

    const before = Date.now();
    for (let i = 0; i < 3; i += 1) {
      await runChat({
        model: "kimi/k3.1-pro",
        stream: false,
        messages: [{ role: "user", content: `router-harness-statusless-${i}` }],
      });
    }

    const stats = readStats("cliproxy:default");
    expect(stats?.modelCooldowns?.["k3.1-pro"]?.until).toBeGreaterThanOrEqual(before + 60_000);
    expect(stats?.cooldownUntil).toBeUndefined();
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(stats?.failureCounts).toBeUndefined();
    expect(limitMet).toHaveBeenCalledTimes(3);
    expect(limitMet).toHaveBeenLastCalledWith(
      "cliproxy:default",
      expect.objectContaining({ until: stats?.modelCooldowns?.["k3.1-pro"]?.until, modelId: "k3.1-pro" }),
    );
  });

  it("does not fall through to the burst reporter on statusless rate-limit errors when readAccountLimit returns none", async () => {
    testState.servingPool = undefined;
    // `kind: "recheck"` from the provider plugin causes `readAccountLimit` to return `{ kind: "none" }`.
    providerRuntime.readAccountLimit.mockReturnValue({ kind: "recheck" });

    const statuslessRateLimit = errorAssistant(
      JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "Rate limit exceeded: too many tokens per minute",
        },
      }),
    );
    inference.run.mockImplementation(() => fakeEventStream({ result: statuslessRateLimit }));

    for (let i = 0; i < 3; i += 1) {
      await runChat({
        model: "kimi/k3.1-pro",
        stream: false,
        messages: [{ role: "user", content: `statusless-none-${i}` }],
      });
    }
    expect(readStats("kimi:default")).toBeUndefined();
  });

  it("rests kimi:default on sibling translated routes (OpenAI Responses and Anthropic Messages) from real Retry-After headers", async () => {
    const { pool, limitMet } = makeHarnessPool();
    testState.servingPool = pool;

    const body = JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "Rate limit exceeded" },
    });
    inference.resolve.mockResolvedValue(resolvedKimi(fetchBackedErrorStream(429, body, { "retry-after": "90" })));

    const before = Date.now();
    const responsesRes = await runResponses({ model: "kimi/k3.1-pro", stream: false, input: "hi" });
    expect(responsesRes.statusCode).toBe(429);
    expect(readStats()?.usageCooldownUntil).toBeGreaterThanOrEqual(before + 90_000);
    expect(limitMet).toHaveBeenCalledTimes(1);

    inference.resolve.mockResolvedValue(resolvedKimi(fetchBackedErrorStream(429, body, { "retry-after": "180" })));
    const anthropicRes = await runAnthropic({
      model: "kimi/k3.1-pro",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(anthropicRes.statusCode).toBe(429);
    expect(readStats()?.usageCooldownUntil).toBeGreaterThanOrEqual(before + 180_000);
    expect(limitMet).toHaveBeenCalledTimes(2);
  });
});
