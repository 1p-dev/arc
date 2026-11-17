import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { __testing as usageTesting } from "../../agents/auth-profiles/usage.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { forgetStickyAccountsForTests } from "./sticky.js";

// A harness's pool on the strict Anthropic endpoint, end to end: the real account walk, the real selector, the real
// resting mark and the real limit reading, with the model catalogue, the credential bytes, the caller's key, the
// routing rule and the session record doubled and `fetch` scripted. Each case is one rule of the pool.

const HOUR = 60 * 60 * 1000;
const inference = vi.hoisted(() => ({ list: vi.fn() }));
const world = vi.hoisted(() => ({
  store: undefined as unknown as AuthProfileStore,
  caller: undefined as undefined | Record<string, unknown>,
  onLimit: "fallover" as "fallover" | "wait",
  waiting: [] as Array<{ sessionKey: string; until: number }>,
  cleared: [] as string[],
}));

vi.mock("../protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: vi.fn(),
  runProtocolProxyModel: vi.fn(),
}));
vi.mock("../../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../../agents/auth-profiles.js", () => ({ ensureAuthProfileStore: () => world.store }));
vi.mock("../../agents/model-auth.js", () => ({
  resolveApiKeyForProvider: async (params: { profileId?: string }) => ({
    apiKey: `sk-ant-oat-${params.profileId}`, // secret-scan-ok: test fixture
    profileId: params.profileId,
  }),
}));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));
vi.mock("./caller.js", () => ({ resolveHarnessCaller: () => world.caller }));
vi.mock("./limit-option.js", () => ({ readHarnessOnLimit: () => world.onLimit }));
vi.mock("./waiting.js", () => ({
  recordSessionWaiting: async (sessionKey: string, limit: { until: number }) => {
    world.waiting.push({ sessionKey, until: limit.until });
  },
  clearSessionWaiting: async (sessionKey: string) => {
    world.cleared.push(sessionKey);
  },
}));

function claudeModel(): Model<"anthropic-messages"> {
  return {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.example",
    reasoning: true,
    input: ["text"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 64_000,
  } as Model<"anthropic-messages">;
}

function oauth(name: string) {
  return { type: "oauth", provider: "anthropic", access: `tok-${name}`, refresh: "r", expires: Date.now() + HOUR };
}

function makeStore(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: { "anthropic-a": oauth("a"), "anthropic-b": oauth("b") },
    order: { anthropic: ["anthropic-a", "anthropic-b"] },
    ...over,
  } as AuthProfileStore;
}

function makeReq(): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }));
  req.complete = true;
  req.push(null);
  return req;
}

type FakeRes = ServerResponse & { headerMap: Map<string, unknown>; bodyText: () => string; settled: Promise<void> };

function makeRes(): FakeRes {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, unknown>();
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  writable.once("finish", finish);
  const res = writable as unknown as FakeRes;
  res.statusCode = 200;
  res.headerMap = headerMap;
  res.settled = settled;
  res.setHeader = ((name: string, value: unknown) => {
    headerMap.set(name.toLowerCase(), value);
    return res;
  }) as unknown as FakeRes["setHeader"];
  res.getHeader = (name: string) => headerMap.get(name.toLowerCase()) as never;
  Object.defineProperty(res, "headersSent", { get: () => false });
  res.bodyText = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

type Reply = { status: number; headers?: Record<string, string>; body: string };

const OK: Reply = { status: 200, body: JSON.stringify({ type: "message", content: [], usage: {} }) };
const MIN_LIMIT_BODY = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } });

/** A subscription's usage-limit refusal, as Anthropic words it: plan-limit headers with the window's reset. */
function planLimit(resetsInMs: number, claim = "five_hour"): Reply {
  return {
    status: 429,
    body: MIN_LIMIT_BODY,
    headers: {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": claim,
      "anthropic-ratelimit-unified-reset": String(Math.floor((Date.now() + resetsInMs) / 1000)),
    },
  };
}

/** Each upstream call answered by the reply for the account it was made with. */
function stubUpstream(byAccount: Record<string, Reply>): { accounts: string[] } {
  const accounts: string[] = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const account = String(headers.authorization ?? "").replace("Bearer sk-ant-oat-", "");
    accounts.push(account);
    const reply = byAccount[account] ?? OK;
    return Promise.resolve({
      ok: reply.status < 400,
      status: reply.status,
      headers: new Headers({ "content-type": "application/json", ...reply.headers }),
      text: () => Promise.resolve(reply.body),
      body: (async function* () {
        yield new TextEncoder().encode(reply.body);
      })(),
    } as unknown as Response);
  });
  return { accounts };
}

async function call() {
  const { handleProtocolProxyAnthropicForwardRequest } = await import("../protocol-proxy-anthropic-strict.js");
  const res = makeRes();
  await handleProtocolProxyAnthropicForwardRequest(makeReq(), res, { apiKey: { id: "ak_seat", name: "seat" } });
  await res.settled;
  return res;
}

let directory = "";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  forgetStickyAccountsForTests();
  directory = mkdtempSync(join(tmpdir(), "harness-pool-strict-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  usageTesting.setDepsForTest({ updateAuthProfileStoreWithLock: async () => null });
  const entry = { id: "anthropic/claude-sonnet-4-6", model: claudeModel(), apiKey: "x", stream: vi.fn() };
  inference.list.mockResolvedValue([entry]);
  world.store = makeStore();
  world.caller = { keyId: "ak_seat", sessionKey: "agent:main:acp:claude-1", harness: "claude" };
  world.onLimit = "fallover";
  world.waiting = [];
  world.cleared = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  usageTesting.setDepsForTest(null);
  closeUsageDb();
  closePlayerOneDb();
  setUsageDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("a harness's pool on the strict endpoint", () => {
  it("keeps a session on the account it is on, though the order puts another first", async () => {
    const upstream = stubUpstream({});
    world.store = makeStore({ order: { anthropic: ["anthropic-b", "anthropic-a"] } });
    await call();
    // The order's first account serves the first request, and the next ones follow it even when the order moves.
    world.store.order = { anthropic: ["anthropic-a", "anthropic-b"] };
    await call();
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-b", "anthropic-b"]);
  });

  it("marks an account resting at a usage limit, until the reset the provider stated", async () => {
    stubUpstream({ "anthropic-a": planLimit(3 * HOUR), "anthropic-b": OK });
    const before = Date.now();
    await call();
    const stats = world.store.usageStats?.["anthropic-a"];
    expect(stats?.usageCooldownReason).toBe("5h-limit");
    expect(stats?.usageCooldownUntil).toBeGreaterThan(before + 3 * HOUR - 5_000);
    expect(stats?.usageCooldownUntil).toBeLessThan(before + 3 * HOUR + 5_000);
  });

  it("falls over to the next account in the same request, and stays on it", async () => {
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR), "anthropic-b": OK });
    const first = await call();
    const second = await call();
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    // One call paid the limit; the next request went straight to the account that served.
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b", "anthropic-b"]);
  });

  it("skips a resting account on the next request, without a call to it", async () => {
    world.store = makeStore({
      usageStats: { "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
    });
    const upstream = stubUpstream({});
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
  });

  it("answers 429 with Retry-After from the earliest reset when every account is resting, and never calls out", async () => {
    world.store = makeStore({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + 3 * HOUR, usageCooldownReason: "5h-limit" },
        "anthropic-b": { usageCooldownUntil: Date.now() + 2 * HOUR, usageCooldownReason: "weekly-limit" },
      },
    });
    const upstream = stubUpstream({});
    const res = await call();
    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).toBe(429);
    const retryAfter = Number(res.getHeader("retry-after"));
    expect(retryAfter).toBeGreaterThan(2 * 3600 - 10);
    expect(retryAfter).toBeLessThanOrEqual(2 * 3600);
    expect(JSON.parse(res.bodyText())).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });
    // The session is recorded as waiting for that reset.
    expect(world.waiting).toEqual([{ sessionKey: "agent:main:acp:claude-1", until: expect.any(Number) }]);
    expect(world.waiting[0]?.until).toBeGreaterThan(Date.now() + 2 * HOUR - 10_000);
  });

  it("answers the limit when the walk itself finds the last account resting, naming the earliest reset of the pool", async () => {
    stubUpstream({ "anthropic-a": planLimit(5 * HOUR), "anthropic-b": planLimit(HOUR) });
    const res = await call();
    expect(res.statusCode).toBe(429);
    const retryAfter = Number(res.getHeader("retry-after"));
    expect(retryAfter).toBeGreaterThan(3600 - 10);
    expect(retryAfter).toBeLessThanOrEqual(3600);
  });

  it("waits on its own account when the harness's routing says wait: no walk to the next account", async () => {
    world.onLimit = "wait";
    const upstream = stubUpstream({ "anthropic-a": planLimit(2 * HOUR), "anthropic-b": OK });
    const first = await call();
    // The first request met the limit on account a and was answered it, with account b healthy and unused.
    expect(first.statusCode).toBe(429);
    expect(upstream.accounts).toEqual(["anthropic-a"]);
    expect(world.waiting).toHaveLength(1);
    const second = await call();
    // The next request finds its account resting and is answered without a call.
    expect(second.statusCode).toBe(429);
    expect(upstream.accounts).toEqual(["anthropic-a"]);
    expect(Number(second.getHeader("retry-after"))).toBeGreaterThan(2 * 3600 - 10);
  });

  it("clears a waiting session's record when its key is served again", async () => {
    world.caller = {
      keyId: "ak_seat",
      sessionKey: "agent:main:acp:claude-1",
      harness: "claude",
      waitingUntil: Date.now() - 1000,
    };
    stubUpstream({});
    await call();
    expect(world.cleared).toEqual(["agent:main:acp:claude-1"]);
  });

  it("rests nothing for a limit on one model: the account still serves the others", async () => {
    stubUpstream({ "anthropic-a": planLimit(3 * HOUR, "seven_day_opus"), "anthropic-b": OK });
    await call();
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeUndefined();
  });

  it("rests the account for a caller that is not a harness too, and gives it the plain answer", async () => {
    world.caller = undefined;
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR), "anthropic-b": planLimit(2 * HOUR) });
    const res = await call();
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeGreaterThan(Date.now());
    // Every account refused: the last refusal is relayed as it came, with no pool answer and no waiting record.
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(res.statusCode).toBe(429);
    expect(world.waiting).toEqual([]);
  });
});
