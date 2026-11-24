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
import { resetCooldownCoordinatorForTests } from "../../agents/cooldown/on-failure.js";
import { resetRateLimitLogForTests } from "../../agents/cooldown/rate-limit-log.js";
import { setAccountUsageProviderForTests } from "../../agents/cooldown/usage-provider.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { credentialIdentity } from "./credential-identity.js";
import { openHarnessPool } from "./pool.js";
import { forgetStickyAccountsForTests } from "./sticky.js";

// A harness's pool on the strict Anthropic endpoint, end to end: the real account walk, the real selector and the real
// resting mark, with the model catalogue, the credential bytes, the caller's key, the routing rule and the session
// record doubled and `fetch` scripted. How a provider words a usage limit is its plugin's own reading, so that is
// doubled too, with two headers of the test's own (Anthropic's are pinned in extensions/anthropic). Each case is one
// rule of the pool.

const HOUR = 60 * 60 * 1000;
const inference = vi.hoisted(() => ({ list: vi.fn() }));
const world = vi.hoisted(() => ({
  store: undefined as unknown as AuthProfileStore,
  caller: undefined as undefined | Record<string, unknown>,
  onLimit: "fallover" as "fallover" | "wait",
  waiting: [] as Array<{ sessionKey: string; until: number }>,
  cleared: [] as string[],
  /** The session row's account pin, as the pool wrote it (`session-pin.ts`). */
  standingFails: false,
  pinned: [] as Array<{ sessionKey: string; provider: string; profileId: string | undefined }>,
  /** The harness's stored list (`list.ts`); absent: its defaults, the family's plan accounts. */
  list: undefined as unknown,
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
vi.mock("../../agents/routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/store.js")>()),
  readHarnessPoolValue: () => {
    if (world.list === "unreadable") {
      throw new Error("routing store fault");
    }
    return world.list;
  },
}));
vi.mock("./limit-option.js", () => ({ readHarnessOnLimit: () => world.onLimit }));
vi.mock("./waiting.js", () => ({
  recordSessionWaiting: async (params: { sessionKey: string; limit: { until: number } }) => {
    world.waiting.push({ sessionKey: params.sessionKey, until: params.limit.until });
  },
  clearSessionWaiting: async (params: { sessionKey: string; until: number }) => {
    world.cleared.push(params.sessionKey);
  },
}));
vi.mock("./standing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./standing.js")>();
  return {
    ...actual,
    readPoolStanding: (params: Parameters<typeof actual.readPoolStanding>[0]) => {
      if (world.standingFails) {
        throw new Error("standing unread");
      }
      return actual.readPoolStanding(params);
    },
  };
});
vi.mock("./session-pin.js", () => ({
  recordSessionAccount: async (params: { sessionKey: string; provider: string; profileId: string }) => {
    world.pinned.push({ sessionKey: params.sessionKey, provider: params.provider, profileId: params.profileId });
  },
  clearSessionAccount: async (params: { sessionKey: string; provider: string }) => {
    world.pinned.push({ sessionKey: params.sessionKey, provider: params.provider, profileId: undefined });
  },
}));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  // Claude sign-ins are Claude Code's family, as the Anthropic plugin says (pinned in plugins/contracts).
  readProviderFamilyHarnessesWithPlugin: (params: { provider: string }) =>
    params.provider === "anthropic" ? ["claude"] : [],
  readProviderAccountLimitWithPlugin: (params: { context: { status: number; headers: Headers; now: number } }) => {
    const window = params.context.headers.get("x-test-limit-window");
    if (params.context.status !== 429 || !window) {
      return undefined;
    }
    if (window === "one-model") {
      return { kind: "model" };
    }
    return { kind: "account", until: Number(params.context.headers.get("x-test-limit-reset")), reason: window };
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
  return {
    type: "oauth" as const,
    provider: "anthropic",
    access: `tok-${name}`,
    refresh: "r",
    expires: Date.now() + HOUR,
  };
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

/** A usage-limit refusal that states its window and the window's reset, in the test provider's own headers. */
function planLimit(resetsInMs: number, window = "5h-limit"): Reply {
  return {
    status: 429,
    body: MIN_LIMIT_BODY,
    headers: { "x-test-limit-window": window, "x-test-limit-reset": String(Date.now() + resetsInMs) },
  };
}

/** A genuine rate limit that states no window: the runtime's burst rule decides what it means for the account. */
const BURST: Reply = {
  status: 429,
  body: JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: "Rate limit exceeded: 30000 input tokens per minute" },
  }),
};
/** The provider's passing throttle: a rate limit that says nothing about the account's usage. */
const THROTTLE: Reply = {
  status: 429,
  body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limited" } }),
};
/** A refusal for a model this account's plan cannot serve: not a limit, and time does not change it. */
const MODEL_UNAVAILABLE: Reply = {
  status: 403,
  body: JSON.stringify({
    type: "error",
    error: { type: "permission_error", message: "This model is not available on your current plan." },
  }),
};
const UNAUTHORIZED: Reply = {
  status: 401,
  body: JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
};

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

async function call(route: "messages" | "count_tokens" = "messages") {
  const strict = await import("../protocol-proxy-anthropic-strict.js");
  const handle =
    route === "messages"
      ? strict.handleProtocolProxyAnthropicForwardRequest
      : strict.handleProtocolProxyAnthropicCountTokensRequest;
  const res = makeRes();
  await handle(makeReq(), res, { apiKey: { id: "ak_seat", name: "seat" } });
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
  // No usage meter to read: a limit with no stated window goes to the burst rule alone.
  setAccountUsageProviderForTests(() => null);
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
  const entry = { id: "anthropic/claude-sonnet-4-6", model: claudeModel(), apiKey: "x", stream: vi.fn() };
  inference.list.mockResolvedValue([entry]);
  world.store = makeStore();
  world.caller = { keyId: "ak_seat", sessionKey: "agent:main:acp:claude-1", harness: "claude" };
  world.onLimit = "fallover";
  world.waiting = [];
  world.cleared = [];
  world.pinned = [];
  world.standingFails = false;
  world.list = undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
  usageTesting.setDepsForTest(null);
  setAccountUsageProviderForTests(null);
  closeUsageDb();
  closePlayerOneDb();
  setUsageDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("openHarnessPool", () => {
  it("withholds a pool-wide limit when the account that refused is still ready, and says so", () => {
    world.store = makeStore({
      usageStats: { "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
    });
    const pool = openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic" });

    pool.accountRefused("anthropic-b");

    expect(pool.limitAtEnd("limit", true)).toEqual({ refusedReady: true });
  });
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

  it("relays a ready account's model refusal when the next account hits its weekly limit", async () => {
    const upstream = stubUpstream({
      "anthropic-a": MODEL_UNAVAILABLE,
      "anthropic-b": planLimit(3 * HOUR, "weekly-limit"),
    });

    const res = await call();

    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(res.statusCode).toBe(403);
    expect(res.bodyText()).toBe(MODEL_UNAVAILABLE.body);
    expect(res.getHeader("retry-after")).toBeUndefined();
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeUndefined();
    expect(world.store.usageStats?.["anthropic-b"]?.usageCooldownReason).toBe("weekly-limit");
    expect(world.waiting).toEqual([]);
  });

  it("relays the next account's passing throttle, not a ready account's model refusal: the throttled one serves soon", async () => {
    const upstream = stubUpstream({ "anthropic-a": MODEL_UNAVAILABLE, "anthropic-b": THROTTLE });

    const res = await call();

    // Claude Code backs off and retries a 429 with no Retry-After, and b serves it once the throttle passes.
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(res.statusCode).toBe(429);
    expect(res.bodyText()).toBe(THROTTLE.body);
    expect(res.getHeader("retry-after")).toBeUndefined();
    expect(world.store.usageStats?.["anthropic-b"]?.usageCooldownUntil).toBeUndefined();
    expect(world.waiting).toEqual([]);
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
    expect(JSON.parse(res.bodyText())).toMatchObject({
      type: "error",
      error: {
        type: "rate_limit_error",
        message: expect.stringMatching(/Every .* account this harness may use is resting/),
      },
    });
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
    expect(JSON.parse(second.bodyText()).error.message).toMatch(
      /account this harness is on reached its 5-hour usage limit/,
    );
  });

  it("keeps a waiting harness on the account that served it: a limit there is waited out, not walked past", async () => {
    world.onLimit = "wait";
    const replies: Record<string, Reply> = {};
    const upstream = stubUpstream(replies);
    await call();
    replies["anthropic-a"] = planLimit(2 * HOUR);
    const res = await call();
    expect(res.statusCode).toBe(429);
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-a"]);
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

  it("rests nothing for a limit on one model: the account still serves the others, and the next one serves this request", async () => {
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR, "one-model"), "anthropic-b": OK });
    const res = await call();
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeUndefined();
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(res.statusCode).toBe(200);
  });

  it("moves a waiting harness off an account the operator parked: that account does not come back with time", async () => {
    world.onLimit = "wait";
    const upstream = stubUpstream({});
    await call();
    world.store.operatorDisabled = { "anthropic-a": { setAt: Date.now() } };
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
  });

  it("moves a waiting harness off an account that refuses it for something that is not a limit", async () => {
    world.onLimit = "wait";
    const replies: Record<string, Reply> = {};
    const upstream = stubUpstream(replies);
    await call();
    replies["anthropic-a"] = UNAUTHORIZED;
    const second = await call();
    const third = await call();
    // The refusal sent the same request on to the next account, and the key stays there.
    expect(second.statusCode).toBe(200);
    expect(third.statusCode).toBe(200);
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-a", "anthropic-b", "anthropic-b"]);
  });

  it("rests no account and sets no session waiting for a token count that is refused", async () => {
    stubUpstream({ "anthropic-a": planLimit(3 * HOUR), "anthropic-b": planLimit(2 * HOUR) });
    const res = await call("count_tokens");
    expect(res.statusCode).toBe(429);
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeUndefined();
    expect(world.store.usageStats?.["anthropic-b"]?.usageCooldownUntil).toBeUndefined();
    expect(world.waiting).toEqual([]);
  });

  it("counts a harness's rate limits toward the burst rule, and still relays the provider's refusal: that rest is a guess", async () => {
    stubUpstream({ "anthropic-a": BURST, "anthropic-b": BURST });
    await call();
    await call();
    // Two are under the rule's three: nothing rests.
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeUndefined();
    const third = await call();
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownReason).toBe("rate-limit-burst");
    expect(world.store.usageStats?.["anthropic-b"]?.usageCooldownReason).toBe("rate-limit-burst");
    // The harness rides the throttle out inside its turn: no hour-long Retry-After of the pool's, and no wait.
    expect(third.statusCode).toBe(429);
    expect(third.bodyText()).toBe(BURST.body);
    expect(third.getHeader("retry-after")).toBeUndefined();
    expect(world.waiting).toEqual([]);
  });

  it("lets a window the provider states stand in for a rest the runtime had only inferred", async () => {
    world.store = makeStore({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
        "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
      },
    });
    stubUpstream({ "anthropic-a": planLimit(3 * HOUR) });
    await call();
    const stats = world.store.usageStats?.["anthropic-a"];
    expect(stats?.usageCooldownReason).toBe("5h-limit");
    expect(stats?.usageCooldownUntil).toBeGreaterThan(Date.now() + 2 * HOUR);
  });

  it("keeps a waiting harness on its account through a passing throttle, with the provider's refusal as the answer", async () => {
    world.onLimit = "wait";
    const replies: Record<string, Reply> = {};
    const upstream = stubUpstream(replies);
    await call();
    replies["anthropic-a"] = THROTTLE;
    const throttled = await call();
    expect(throttled.statusCode).toBe(429);
    expect(throttled.bodyText()).toBe(THROTTLE.body);
    delete replies["anthropic-a"];
    await call();
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-a", "anthropic-a"]);
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeUndefined();
  });

  it("relays an account's auth refusal when it has no rest and the other account is at its limit", async () => {
    const upstream = stubUpstream({ "anthropic-a": UNAUTHORIZED, "anthropic-b": planLimit(2 * HOUR) });
    const res = await call();
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(res.statusCode).toBe(401);
    expect(res.bodyText()).toBe(UNAUTHORIZED.body);
    expect(world.waiting).toEqual([]);
  });

  it("answers a seat key that is not a harness's with the pool's limit, not a ready account's refusal", async () => {
    world.caller = { keyId: "ak_seat", sessionKey: "agent:main:main" };
    const upstream = stubUpstream({
      "anthropic-a": MODEL_UNAVAILABLE,
      "anthropic-b": planLimit(3 * HOUR, "weekly-limit"),
    });

    const res = await call();

    // Only a harness's model call relays the ready account's refusal; this caller gets the pool's answer, as before.
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(res.statusCode).toBe(429);
    expect(Number(res.getHeader("retry-after"))).toBeGreaterThan(3 * 3600 - 10);
    expect(JSON.parse(res.bodyText()).error.message).toMatch(/Every .* account this harness may use is resting/);
    expect(world.waiting).toEqual([]);
  });

  it("answers a harness's token count with the pool's limit, not a ready account's refusal", async () => {
    // c rests until a reset its provider stated, so it is not called; b rests on the runtime's guess, so it is the probe.
    world.store = makeStore({
      profiles: { "anthropic-a": oauth("a"), "anthropic-b": oauth("b"), "anthropic-c": oauth("c") },
      order: { anthropic: ["anthropic-a", "anthropic-b", "anthropic-c"] },
      usageStats: {
        "anthropic-b": { usageCooldownUntil: Date.now() + 3 * HOUR, usageCooldownReason: "rate-limit-burst" },
        "anthropic-c": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "weekly-limit" },
      },
    });
    const upstream = stubUpstream({
      "anthropic-a": MODEL_UNAVAILABLE,
      "anthropic-b": planLimit(3 * HOUR, "weekly-limit"),
    });

    const res = await call("count_tokens");

    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(res.statusCode).toBe(429);
    expect(Number(res.getHeader("retry-after"))).toBeGreaterThan(3600 - 10);
    expect(Number(res.getHeader("retry-after"))).toBeLessThanOrEqual(3600);
    expect(JSON.parse(res.bodyText()).error.message).toMatch(/Every .* account this harness may use is resting/);
    // A token count sets no session waiting.
    expect(world.waiting).toEqual([]);
  });

  it("leaves a waiting session's record alone when only a token count is served", async () => {
    world.caller = { ...world.caller, waitingUntil: Date.now() + HOUR };
    stubUpstream({});
    await call("count_tokens");
    expect(world.cleared).toEqual([]);
  });

  it("records no wait for a key whose session is not a harness: it has no record to hold one", async () => {
    world.caller = { keyId: "ak_seat", sessionKey: "agent:main:main" };
    world.store = makeStore({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + 3 * HOUR, usageCooldownReason: "5h-limit" },
        "anthropic-b": { usageCooldownUntil: Date.now() + 2 * HOUR, usageCooldownReason: "weekly-limit" },
      },
    });
    stubUpstream({});
    const res = await call();
    expect(res.statusCode).toBe(429);
    expect(world.waiting).toEqual([]);
  });

  it("probes a pool that rests only on the runtime's own inference, since that reset is a guess", async () => {
    world.store = makeStore({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
        "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
      },
    });
    const upstream = stubUpstream({});
    const res = await call();
    expect(upstream.accounts).toEqual(["anthropic-a"]);
    expect(res.statusCode).toBe(200);
  });

  it("does not count the rate limits of a caller that is not a harness toward the burst rule", async () => {
    world.caller = undefined;
    stubUpstream({ "anthropic-a": BURST, "anthropic-b": BURST });
    for (let i = 0; i < 4; i += 1) {
      await call();
    }
    expect(world.store.usageStats?.["anthropic-a"]?.usageCooldownUntil).toBeUndefined();
    expect(world.store.usageStats?.["anthropic-b"]?.usageCooldownUntil).toBeUndefined();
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

  it("serves only the accounts in the harness's own list, in its order and not the operator's chat order", async () => {
    world.store = makeStore({ order: { anthropic: ["anthropic-a", "anthropic-b"] } });
    world.list = { accounts: [{ profileId: "anthropic-b" }], out: ["anthropic-a"] };
    const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });

    const res = await call();

    // The account taken out is never called, though the operator's order puts it first and the listed one is spent.
    expect(upstream.accounts).toEqual(["anthropic-b"]);
    expect(res.statusCode).toBe(429);
  });

  it("calls no account and no key from elsewhere when the list holds none for the provider", async () => {
    world.list = { accounts: [], out: ["anthropic-a", "anthropic-b"] };
    const upstream = stubUpstream({});

    const res = await call();

    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).not.toBe(200);
  });

  it("serves a key that bills only once the operator's yes is in the list beside it", async () => {
    world.store = makeStore({
      profiles: { "anthropic-key": { type: "api_key", provider: "anthropic", key: "sk-test" } }, // secret-scan-ok: test fixture
      order: { anthropic: ["anthropic-key"] },
    } as never);
    world.list = { accounts: [{ profileId: "anthropic-key" }] };
    const held = stubUpstream({});
    await call();
    expect(held.accounts).toEqual([]);

    world.list = {
      accounts: [
        {
          profileId: "anthropic-key",
          yes: {
            at: Date.now(),
            via: "card",
            phrase: "pay_per_use",
            fingerprint: credentialIdentity(world.store, "anthropic-key"),
          },
        },
      ],
    };
    const upstream = stubUpstream({});
    const res = await call();
    expect(upstream.accounts).toEqual(["anthropic-key"]);
    expect(res.statusCode).toBe(200);
  });

  it("holds a harness's key to its family's plan accounts when its list cannot be read, never a key that bills", async () => {
    world.store = makeStore({
      profiles: {
        ...makeStore().profiles,
        "anthropic-key": { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok: test fixture
      },
      // The operator's chat order puts the key first.
      order: { anthropic: ["anthropic-key", "anthropic-a", "anthropic-b"] },
    } as never);
    world.list = "unreadable";
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR), "anthropic-b": planLimit(3 * HOUR) });

    await call();

    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
  });
});

describe("a harness session's account, on its session row", () => {
  // Account placement part 3: the endpoint's memory of a session's account is lost on a restart and on a key renewal,
  // so the account goes on the session's row, keyed by the session, and the memory is only a cache of it.
  const SESSION = "agent:main:acp:claude-1";

  it("records the account that served on the session row, once while it stays", async () => {
    stubUpstream({});
    world.store = makeStore({ order: { anthropic: ["anthropic-b", "anthropic-a"] } });
    await call();
    world.caller = { ...world.caller, accounts: { anthropic: "anthropic-b" } };
    await call();
    expect(world.pinned).toEqual([{ sessionKey: SESSION, provider: "anthropic", profileId: "anthropic-b" }]);
  });

  it("keeps the session on its account after a restart, though the order puts another first", async () => {
    const upstream = stubUpstream({});
    world.store = makeStore({ order: { anthropic: ["anthropic-a", "anthropic-b"] } });
    // A restart: the in-memory sticky is empty (beforeEach), and only the row remembers.
    world.caller = { ...world.caller, accounts: { anthropic: "anthropic-b" } };
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
  });

  it("keeps the session on its account after its key is renewed", async () => {
    const upstream = stubUpstream({});
    world.store = makeStore({ order: { anthropic: ["anthropic-b", "anthropic-a"] } });
    await call();
    const written = world.pinned.at(-1);
    expect(written?.profileId).toBe("anthropic-b");
    // A renewal: a new key for the same session, and the order has moved since.
    world.store.order = { anthropic: ["anthropic-a", "anthropic-b"] };
    world.caller = { ...world.caller, keyId: "ak_renewed", accounts: { anthropic: written?.profileId } };
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-b"]);
  });

  it("moves the row's account at a limit to the one that served, and drops one that left the pool", async () => {
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR), "anthropic-b": OK });
    world.caller = { ...world.caller, accounts: { anthropic: "anthropic-a" } };
    await call();
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(world.pinned).toEqual([{ sessionKey: SESSION, provider: "anthropic", profileId: "anthropic-b" }]);

    // After a restart, the row's account has left the pool.
    forgetStickyAccountsForTests();
    world.pinned = [];
    world.caller = { ...world.caller, accounts: { anthropic: "anthropic-gone" } };
    const pool = openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic" });
    expect(pool.walkOptions.preferredProfile).toBeUndefined();
    expect(world.pinned).toEqual([{ sessionKey: SESSION, provider: "anthropic", profileId: undefined }]);
  });

  it("keeps the row's account when the pool's standing cannot be read, and the next request goes back to it", async () => {
    const upstream = stubUpstream({});
    world.store = makeStore({ order: { anthropic: ["anthropic-a", "anthropic-b"] } });
    world.caller = { ...world.caller, accounts: { anthropic: "anthropic-b" } };
    world.standingFails = true;
    openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic" });
    world.standingFails = false;
    // The unread standing cleared nothing on the row...
    expect(world.pinned).toEqual([]);
    // ...so the next request, after a restart, still lands on the session's account though the order puts a first.
    forgetStickyAccountsForTests();
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
  });

  it("clears the row of an account it recorded in the same request, once that account refuses", () => {
    world.onLimit = "wait";
    world.caller = { ...world.caller, accounts: { anthropic: "anthropic-a" } };
    const pool = openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic" });
    pool.limitMet("anthropic-b", undefined);
    pool.accountRefused("anthropic-b");
    expect(world.pinned).toEqual([
      { sessionKey: SESSION, provider: "anthropic", profileId: "anthropic-b" },
      { sessionKey: SESSION, provider: "anthropic", profileId: undefined },
    ]);
  });
});
