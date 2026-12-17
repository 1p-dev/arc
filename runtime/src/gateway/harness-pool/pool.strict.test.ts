import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { Model } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { __testing as usageTesting } from "../../agents/auth-profiles/usage.js";
import { resetCooldownCoordinatorForTests } from "../../agents/cooldown/on-failure.js";
import { resetRateLimitLogForTests } from "../../agents/cooldown/rate-limit-log.js";
import { setAccountUsageProviderForTests } from "../../agents/cooldown/usage-provider.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { credentialIdentity } from "./credential-identity.js";
import { setHarnessPlacerForTests, type HarnessPlacer } from "./place.js";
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
  /** Callers by key, for a case with more than one session; a key not here is `caller`'s. */
  callers: {} as Record<string, Record<string, unknown>>,
  /** Each session row's harness pins as the pool last wrote them: provider to account and conversation. */
  rows: new Map<string, Record<string, { profileId: string; conversation?: string }>>(),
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
vi.mock("./caller.js", () => ({
  resolveHarnessCaller: (keyId: string | undefined) => {
    const caller = (keyId ? world.callers[keyId] : undefined) ?? world.caller;
    // Each request reads its session's row afresh, as the real caller does; a case that sets the row's accounts on the
    // caller itself keeps them.
    const pins = caller && !caller.accounts ? world.rows.get(String(caller.sessionKey)) : undefined;
    if (!caller || !pins) {
      return caller;
    }
    const entries = Object.entries(pins);
    return {
      ...caller,
      accounts: Object.fromEntries(entries.map(([provider, pin]) => [provider, pin.profileId])),
      accountConversations: Object.fromEntries(
        entries.flatMap(([provider, pin]) => (pin.conversation ? [[provider, pin.conversation]] : [])),
      ),
    };
  },
}));
vi.mock("../../agents/routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/store.js")>()),
  readHarnessPoolValue: () => {
    if (world.list === "unreadable") {
      throw new Error("routing store fault");
    }
    return world.list;
  },
  readHarnessPoolValueStrict: () => {
    if (world.list === "unreadable") {
      return { status: "unavailable" as const, error: "routing store fault" };
    }
    return world.list === undefined ? { status: "absent" as const } : { status: "present" as const, value: world.list };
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
  recordSessionAccount: async (params: {
    sessionKey: string;
    provider: string;
    profileId: string;
    conversation?: string;
  }) => {
    world.pinned.push({ sessionKey: params.sessionKey, provider: params.provider, profileId: params.profileId });
    const row = world.rows.get(params.sessionKey) ?? {};
    row[params.provider.toLowerCase()] = {
      profileId: params.profileId,
      ...(params.conversation ? { conversation: params.conversation } : {}),
    };
    world.rows.set(params.sessionKey, row);
  },
  clearSessionAccount: async (params: { sessionKey: string; provider: string }) => {
    world.pinned.push({ sessionKey: params.sessionKey, provider: params.provider, profileId: undefined });
    delete world.rows.get(params.sessionKey)?.[params.provider.toLowerCase()];
  },
}));
// Bundled plugins through vitest's own import, not the plugin loader: the
// loader would jiti-transpile the runtime's source graph behind them, 40-120 s
// on a busy runner (test/helpers/bundled-provider-plugins.ts).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  // Claude sign-ins are Claude Code's family, as the Anthropic plugin says (pinned in plugins/contracts).
  readProviderFamilyHarnessesWithPlugin: (params: { provider: string }) =>
    params.provider === "anthropic" ? ["claude"] : params.provider === "openai-codex" ? ["codex"] : [],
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

type Sent = { headers?: Record<string, string>; body?: Record<string, unknown> };

function makeReq(sent: Sent = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json", ...sent.headers };
  req.push(
    JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 8,
      messages: [{ role: "user", content: "hi" }],
      ...sent.body,
    }),
  );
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

async function call(route: "messages" | "count_tokens" = "messages", sent: Sent & { keyId?: string } = {}) {
  const strict = await import("../protocol-proxy-anthropic-strict.js");
  const handle =
    route === "messages"
      ? strict.handleProtocolProxyAnthropicForwardRequest
      : strict.handleProtocolProxyAnthropicCountTokensRequest;
  const res = makeRes();
  await handle(makeReq(sent), res, { apiKey: { id: sent.keyId ?? "ak_seat", name: "seat" } });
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
  world.callers = {};
  world.rows = new Map();
  // No placer unless a case sets one: the recent-placement count part 4's keeps is the process's own.
  setHarnessPlacerForTests(() => undefined);
});

afterEach(() => {
  setHarnessPlacerForTests(undefined);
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

  it("fails closed with zero upstream attempts when the harness pool binding cannot be read (P1)", async () => {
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

    const res = await call();

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(upstream.accounts).toEqual([]);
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

  it("moves the row with the session the moment its account hits a limit, so a restart keeps the new one (A-1125-18)", async () => {
    world.store = makeStore({ order: { anthropic: ["anthropic-a", "anthropic-b"] } });
    world.caller = { ...world.caller, accounts: { anthropic: "anthropic-a" } };
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR), "anthropic-b": OK });
    await call();
    // The same request fell over to b, and the row says b at once.
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(world.pinned.at(-1)).toEqual({ sessionKey: SESSION, provider: "anthropic", profileId: "anthropic-b" });

    // A restart: the in-memory sticky is gone, and only the row remembers.
    forgetStickyAccountsForTests();
    world.caller = { ...world.caller, accounts: { anthropic: world.rows.get(SESSION)?.anthropic?.profileId ?? "" } };
    await call();
    expect(upstream.accounts.at(-1)).toBe("anthropic-b");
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

/**
 * A placer that spreads as part 4's does at its simplest: the listed account with the fewest placements so far, the
 * list's order breaking ties. It records each call, so a case can say when the pool asked.
 */
function spreadingPlacer(): { placer: HarnessPlacer; calls: Array<{ provider: string; listed?: readonly string[] }> } {
  const placed = new Map<string, number>();
  const calls: Array<{ provider: string; listed?: readonly string[] }> = [];
  const placer: HarnessPlacer = (params) => {
    calls.push({ provider: params.provider, ...(params.listed ? { listed: params.listed } : {}) });
    const candidates = params.listed ?? [];
    let best: string | undefined;
    for (const id of candidates) {
      if (best === undefined || (placed.get(id) ?? 0) < (placed.get(best) ?? 0)) {
        best = id;
      }
    }
    if (best) {
      placed.set(best, (placed.get(best) ?? 0) + 1);
    }
    return best;
  };
  return { placer, calls };
}

const SESSION_A = "5c589462-0b7e-4f0e-9d0a-6b1f2c3d4e5f";
const SESSION_B = "9d1e7a20-1111-4222-8333-444455556666";

/** What Claude Code 2.1.328 sends for its session (the live check, 23 Nov 2026), with the subagent's own header when given. */
function claudeCode(sessionId: string, keyId: string, agentId?: string): Sent & { keyId: string } {
  return {
    keyId,
    headers: { "x-claude-code-session-id": sessionId, ...(agentId ? { "x-claude-code-agent-id": agentId } : {}) },
    body: {
      metadata: { user_id: JSON.stringify({ device_id: "7fcd".repeat(16), account_uuid: "", session_id: sessionId }) },
    },
  };
}

describe("a harness session's account, placed at its first request and kept (account placement part 5)", () => {
  beforeEach(() => {
    world.store = makeStore({
      profiles: { ...makeStore().profiles, "anthropic-c": oauth("c") },
      order: { anthropic: ["anthropic-a", "anthropic-b", "anthropic-c"] },
    } as never);
    world.callers = {
      ak_one: { keyId: "ak_one", sessionKey: "agent:arc-coder:acp:one", harness: "claude" },
      ak_two: { keyId: "ak_two", sessionKey: "agent:arc-coder:acp:two", harness: "claude" },
    };
  });

  it("places two Claude Code sessions started together on different accounts, and each keeps its own", async () => {
    const { placer } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const upstream = stubUpstream({});

    await Promise.all([
      call("messages", claudeCode(SESSION_A, "ak_one")),
      call("messages", claudeCode(SESSION_B, "ak_two")),
    ]);
    const [first, second] = upstream.accounts;
    expect(new Set(upstream.accounts).size).toBe(2);

    for (let turn = 0; turn < 3; turn += 1) {
      await call("messages", claudeCode(SESSION_A, "ak_one"));
      await call("messages", claudeCode(SESSION_B, "ak_two"));
    }
    expect(upstream.accounts.slice(2)).toEqual([first, second, first, second, first, second]);
  });

  it("keeps a Claude Code subagent on its parent's account: it sends the parent's session id", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const upstream = stubUpstream({});

    await call("messages", claudeCode(SESSION_A, "ak_one"));
    await call("messages", claudeCode(SESSION_A, "ak_one", "a662e84af3213a505"));
    await call("messages", claudeCode(SESSION_A, "ak_one", "b11122233344455566"));
    await call("messages", claudeCode(SESSION_A, "ak_one"));

    expect(new Set(upstream.accounts).size).toBe(1);
    // Placed once, at the conversation's first request.
    expect(calls).toHaveLength(1);
  });

  it("places a second conversation on the same key on its own: the pin is the key plus Claude Code's id", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const upstream = stubUpstream({});

    await call("messages", claudeCode(SESSION_A, "ak_one"));
    await call("messages", claudeCode(SESSION_B, "ak_one"));
    await call("messages", claudeCode(SESSION_A, "ak_one"));

    expect(calls).toHaveLength(2);
    expect(upstream.accounts[0]).not.toBe(upstream.accounts[1]);
    expect(upstream.accounts[2]).toBe(upstream.accounts[0]);
  });

  it("keeps a session's account across a restart, from its row, without placing it again", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const upstream = stubUpstream({});
    await call("messages", claudeCode(SESSION_B, "ak_two"));
    await call("messages", claudeCode(SESSION_A, "ak_one"));

    forgetStickyAccountsForTests(); // a restart: the endpoint's memory is gone, the rows are not
    await call("messages", claudeCode(SESSION_A, "ak_one"));
    await call("messages", claudeCode(SESSION_B, "ak_two"));

    expect(upstream.accounts.slice(2)).toEqual([upstream.accounts[1], upstream.accounts[0]]);
    expect(calls).toHaveLength(2);
  });

  it("keeps a session's account across a key renewal: the new key reads the same session's row", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const upstream = stubUpstream({});
    await call("messages", claudeCode(SESSION_B, "ak_two"));
    await call("messages", claudeCode(SESSION_A, "ak_one"));

    world.callers.ak_one_renewed = { ...world.callers.ak_one, keyId: "ak_one_renewed" };
    await call("messages", claudeCode(SESSION_A, "ak_one_renewed"));

    expect(upstream.accounts[2]).toBe(upstream.accounts[1]);
    expect(calls).toHaveLength(2);
  });

  it("writes a move to the row: a session that fell over stays on its new account after a restart", async () => {
    const { placer } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    // Placed on a, which is at its limit: the walk falls over to b.
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR) });
    await call("messages", claudeCode(SESSION_A, "ak_one"));
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);

    forgetStickyAccountsForTests();
    world.store.usageStats = {}; // a clears: the session does not move back
    await call("messages", claudeCode(SESSION_A, "ak_one"));
    expect(upstream.accounts[2]).toBe("anthropic-b");
  });

  it("places only among the harness's own list, and never with a stale pin to an account that left it", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    world.rows.set("agent:arc-coder:acp:one", {
      anthropic: { conversation: SESSION_A, profileId: "anthropic-gone" },
    });
    const upstream = stubUpstream({});

    await call("messages", claudeCode(SESSION_A, "ak_one"));

    expect(calls).toEqual([{ provider: "anthropic", listed: ["anthropic-a", "anthropic-b", "anthropic-c"] }]);
    expect(upstream.accounts).toEqual(["anthropic-a"]);
  });

  it("serves a Claude Code request that names no id on the session's account, and never moves its conversation's pin", async () => {
    const { placer } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const upstream = stubUpstream({});
    await call("messages", claudeCode(SESSION_B, "ak_two"));
    await call("messages", claudeCode(SESSION_A, "ak_one"));
    const written = world.pinned.length;

    forgetStickyAccountsForTests();
    await call("messages", { keyId: "ak_one" }); // a probe, or an older build: no session id
    expect(upstream.accounts[2]).toBe(upstream.accounts[1]);
    expect(world.pinned).toHaveLength(written);
    expect(world.rows.get("agent:arc-coder:acp:one")?.anthropic?.conversation).toBe(SESSION_A);
  });

  it("does not take the row's account for another conversation of the key after a restart: it places that one", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    world.rows.set("agent:arc-coder:acp:one", { anthropic: { conversation: SESSION_A, profileId: "anthropic-b" } });
    stubUpstream({});

    await call("messages", claudeCode(SESSION_B, "ak_one"));

    expect(calls).toHaveLength(1);
    expect(world.rows.get("agent:arc-coder:acp:one")?.anthropic?.conversation).toBe(SESSION_B);
  });

  it("keeps a session on the account part 3's row pinned before conversations: the first conversation adopts it", async () => {
    // The deploy that ships part 5 finds rows that part 3 wrote, with no conversation, and every Claude Code
    // request now names one (review of #199, P2).
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    world.rows.set("agent:arc-coder:acp:one", { anthropic: { profileId: "anthropic-b" } });
    const upstream = stubUpstream({});

    await call("messages", claudeCode(SESSION_A, "ak_one"));
    await call("messages", claudeCode(SESSION_A, "ak_one"));

    expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-b"]);
    expect(calls).toHaveLength(0);
    expect(world.rows.get("agent:arc-coder:acp:one")?.anthropic).toEqual({
      profileId: "anthropic-b",
      conversation: SESSION_A,
    });
  });

  it("places at most four conversations of one key: a fifth new id is served on the session's account", async () => {
    // A rotating or forged id cannot keep calling the placer and rewriting the row (review of #199, P3).
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const upstream = stubUpstream({});
    const ids = ["c1", "c2", "c3", "c4"].map((n) => `${n}-5c589462-0b7e-4f0e-9d0a-6b1f2c3d4e5f`);
    for (const id of ids) {
      await call("messages", claudeCode(id, "ak_one"));
    }
    expect(calls).toHaveLength(4);
    const written = world.pinned.length;
    const rowAccount = world.rows.get("agent:arc-coder:acp:one")?.anthropic?.profileId;

    for (const n of [5, 6, 7]) {
      await call("messages", claudeCode(`c${n}-5c589462-0b7e-4f0e-9d0a-6b1f2c3d4e5f`, "ak_one"));
    }

    expect(calls).toHaveLength(4);
    expect(world.pinned).toHaveLength(written);
    expect(upstream.accounts.slice(4)).toEqual([rowAccount, rowAccount, rowAccount]);
    // The four it holds keep their own accounts.
    await call("messages", claudeCode(ids[0], "ak_one"));
    expect(upstream.accounts.at(-1)).toBe(upstream.accounts[0]);
  });

  it("serves as today when the placer names nothing: the list's first usable account", async () => {
    const upstream = stubUpstream({});
    await call("messages", claudeCode(SESSION_A, "ak_one"));
    await call("messages", claudeCode(SESSION_B, "ak_two"));
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-a"]);
  });

  it("places through part 4's placer by default: two sessions started together land apart, among the list alone", async () => {
    setHarnessPlacerForTests(undefined);
    // The operator's chat order names an account the harness's list does not hold: the placer never offers it.
    world.store.order = { anthropic: ["anthropic-c", "anthropic-a", "anthropic-b"] };
    world.list = {
      accounts: [{ profileId: "anthropic-a" }, { profileId: "anthropic-b" }],
    };
    const upstream = stubUpstream({});

    await Promise.all([
      call("messages", claudeCode(SESSION_A, "ak_one")),
      call("messages", claudeCode(SESSION_B, "ak_two")),
    ]);
    expect(new Set(upstream.accounts)).toEqual(new Set(["anthropic-a", "anthropic-b"]));
    // Each keeps its own, turn after turn.
    for (let turn = 0; turn < 2; turn += 1) {
      await call("messages", claudeCode(SESSION_A, "ak_one"));
      await call("messages", claudeCode(SESSION_B, "ak_two"));
    }
    const [a, b, ...rest] = upstream.accounts.slice(2);
    expect(a).not.toBe(b);
    expect(rest).toEqual([a, b]);
  });

  it("never lets a placer that throws turn a request away", async () => {
    setHarnessPlacerForTests(() => {
      throw new Error("placer fault");
    });
    const upstream = stubUpstream({});
    const res = await call("messages", claudeCode(SESSION_A, "ak_one"));
    expect(res.statusCode).toBe(200);
    expect(upstream.accounts).toEqual(["anthropic-a"]);
  });
});

describe("a Codex session's account: pinned by its key alone (Frank, 24 Nov 00:28)", () => {
  function codexStore(): AuthProfileStore {
    const codex = (name: string) => ({ ...oauth(name), provider: "openai-codex" });
    return {
      version: 1,
      profiles: { "codex-a": codex("a"), "codex-b": codex("b") },
      order: { "openai-codex": ["codex-a", "codex-b"] },
    } as AuthProfileStore;
  }

  /** One request's view of the pool, as the Responses forward opens it, served by the account it prefers. */
  async function codexRequest(keyId: string, sent: { headers?: Record<string, string>; body?: unknown }) {
    const pool = openHarnessPool({
      apiKeyId: keyId,
      provider: "openai-codex",
      request: { headers: sent.headers ?? {}, body: sent.body },
    });
    const account = pool.walkOptions.preferredProfile ?? pool.walkOptions.listed?.[0];
    await pool.served(account);
    return account;
  }

  /** What Codex 0.156.1 sends: its thread id as `prompt_cache_key` and `session-id`; a title call is a new thread. */
  function codex(thread: string) {
    return { headers: { "session-id": thread, "thread-id": thread }, body: { prompt_cache_key: thread, input: [] } };
  }

  beforeEach(() => {
    world.store = codexStore();
    world.callers = {
      ck_one: { keyId: "ck_one", sessionKey: "agent:arc-reviewer:acp:one", harness: "codex" },
      ck_two: { keyId: "ck_two", sessionKey: "agent:arc-reviewer:acp:two", harness: "codex" },
    };
  });

  it("places two Codex sessions started together on different accounts, and each keeps its own", async () => {
    const { placer } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const [one, two] = await Promise.all([
      codexRequest("ck_one", codex("t-one")),
      codexRequest("ck_two", codex("t-two")),
    ]);
    expect(one).not.toBe(two);
    expect(await codexRequest("ck_one", codex("t-one"))).toBe(one);
    expect(await codexRequest("ck_two", codex("t-two"))).toBe(two);
  });

  it("keeps a Codex session's title call, a new thread with a new id, on the session's account", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    const one = await codexRequest("ck_one", codex("t-one"));
    expect(await codexRequest("ck_one", codex("t-title-1"))).toBe(one);
    expect(await codexRequest("ck_one", codex("t-title-2"))).toBe(one);
    expect(calls).toHaveLength(1);
  });

  it("keeps a Codex session's account across a restart and a key renewal", async () => {
    const { placer, calls } = spreadingPlacer();
    setHarnessPlacerForTests(placer);
    await codexRequest("ck_two", codex("t-two"));
    const one = await codexRequest("ck_one", codex("t-one"));
    forgetStickyAccountsForTests();
    world.callers.ck_one_renewed = { ...world.callers.ck_one, keyId: "ck_one_renewed" };
    expect(await codexRequest("ck_one_renewed", codex("t-one"))).toBe(one);
    expect(calls).toHaveLength(2);
  });
});

/**
 * The live check's stand-in (23 Nov 2026, fold:div-example-runtime `inbox/2026-11-23-harness-session-ids-live-check.md`)
 * behind Arc's own strict endpoint, both on real HTTP listeners on 127.0.0.1: the stand-in is the upstream every
 * account's request reaches, and logs as the live check did, the credential only as a short sha256 tag and the ids it
 * carries. Arc's endpoint takes the seat key as Claude Code sends it, a bearer token. The requests replay the shapes
 * Claude Code 2.1.328 sent in that check: `metadata.user_id` as a JSON string with `session_id`, the same id in
 * `x-claude-code-session-id`, a subagent's own `x-claude-code-agent-id`, the compaction call's extra beta.
 */
describe("Claude Code's requests through Arc's endpoint to the live check's stand-in", () => {
  type Logged = { account: string; label: string; sessionId?: string; harnessHeaders: string[] };
  const logged: Logged[] = [];
  let standin: Server;
  let endpoint: Server;
  let endpointUrl = "";
  let standinUrl = "";
  const tag = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 10)}`;
  /** Each account's tag, as the stand-in logs the credential the walk sent for it (`sk-ant-oat-<account>` here). */
  const accountOfTag = new Map(
    ["anthropic-a", "anthropic-b", "anthropic-c"].map((id) => [tag(`Bearer sk-ant-oat-${id}`), id]),
  );

  beforeAll(async () => {
    standin = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as {
          metadata?: { user_id?: string };
          model?: string;
          messages?: Array<{ content?: unknown }>;
        };
        let sessionId: string | undefined;
        try {
          sessionId = (JSON.parse(body.metadata?.user_id ?? "{}") as { session_id?: string }).session_id;
        } catch {
          sessionId = undefined;
        }
        const account = tag(String(req.headers.authorization ?? ""));
        const prompt = body.messages?.at(-1)?.content;
        logged.push({
          account: accountOfTag.get(account) ?? account,
          label: typeof prompt === "string" ? prompt : "",
          ...(sessionId ? { sessionId } : {}),
          // Claude Code's own headers, if any reached the upstream.
          harnessHeaders: Object.keys(req.headers).filter((name) => name.startsWith("x-claude-code-")),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `msg_stub${logged.length}`,
            type: "message",
            role: "assistant",
            model: body.model,
            content: [{ type: "text", text: "STUB" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 50, output_tokens: 5 },
          }),
        );
      });
    });
    endpoint = createServer((req, res) => {
      void (async () => {
        const strict = await import("../protocol-proxy-anthropic-strict.js");
        // The gateway resolves the bearer token to its key; here a seat key is `seat-<key id>`.
        const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
        await strict.handleProtocolProxyAnthropicForwardRequest(req, res, {
          apiKey: { id: bearer.replace(/^seat-/, ""), name: "seat" },
        });
      })();
    });
    await new Promise<void>((resolve) => standin.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
    standinUrl = `http://127.0.0.1:${(standin.address() as AddressInfo).port}`;
    endpointUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => standin.close(resolve));
    await new Promise((resolve) => endpoint.close(resolve));
  });

  beforeEach(() => {
    logged.length = 0;
    const model = { ...claudeModel(), baseUrl: standinUrl };
    inference.list.mockResolvedValue([{ id: "anthropic/claude-sonnet-4-6", model, apiKey: "x", stream: vi.fn() }]);
    world.store = makeStore({
      profiles: { ...makeStore().profiles, "anthropic-c": oauth("c") },
      order: { anthropic: ["anthropic-a", "anthropic-b", "anthropic-c"] },
    } as never);
    world.callers = {
      ak_one: { keyId: "ak_one", sessionKey: "agent:arc-coder:acp:one", harness: "claude" },
      ak_two: { keyId: "ak_two", sessionKey: "agent:arc-coder:acp:two", harness: "claude" },
    };
    // Part 4's placer, as the gateway runs it (`harness-pool/place.ts`).
    setHarnessPlacerForTests(undefined);
  });

  /** One request as Claude Code 2.1.328 sends it, to Arc's endpoint over HTTP. */
  async function claude(
    label: string,
    keyId: string,
    sessionId: string,
    extra: { agentId?: string; compaction?: boolean } = {},
  ) {
    const response = await fetch(`${endpointUrl}/proxy/anthropic/v1/messages?beta=true`, {
      method: "POST",
      headers: {
        authorization: `Bearer seat-${keyId}`,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": extra.compaction
          ? "claude-code-20250219,oauth-2025-04-20,fallback-credit-2026-06-01"
          : "claude-code-20250219,oauth-2025-04-20",
        "user-agent": "claude-cli/2.1.328 (external, sdk-ts)",
        "x-app": "cli",
        "x-claude-code-session-id": sessionId,
        ...(extra.agentId ? { "x-claude-code-agent-id": extra.agentId } : {}),
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        // The label stands in for the prompt, so the stand-in's log says which request each row is.
        messages: [{ role: "user", content: label }],
        metadata: {
          user_id: JSON.stringify({ device_id: "7fcd".repeat(16), account_uuid: "", session_id: sessionId }),
        },
      }),
    });
    expect(response.status).toBe(200);
    await response.text();
  }

  it("holds two sessions started together to two accounts, through subagents, compaction, a restart and a key renewal", async () => {
    // Started together: both sessions' first requests in flight at once.
    await Promise.all([claude("A first", "ak_one", SESSION_A), claude("B first", "ak_two", SESSION_B)]);
    await claude("A subagent", "ak_one", SESSION_A, { agentId: "a662e84af3213a505" });
    await claude("B second", "ak_two", SESSION_B);
    await claude("A /compact", "ak_one", SESSION_A, { compaction: true });
    forgetStickyAccountsForTests(); // a restart of the gateway
    await claude("A after restart", "ak_one", SESSION_A);
    await claude("B subagent after restart", "ak_two", SESSION_B, { agentId: "b0c1d2e3f4a5b6c7d" });
    world.callers.ak_one_renewed = { ...world.callers.ak_one, keyId: "ak_one_renewed" };
    await claude("A on a renewed key", "ak_one_renewed", SESSION_A);

    // What the stand-in logged, as the live check's table did.
    console.log(
      logged
        .map((row) => `${row.label.padEnd(26)} ${row.account.padEnd(12)} session_id ${row.sessionId?.slice(0, 8)}`)
        .join("\n"),
    );
    const accountsOf = (sessionId: string) =>
      new Set(logged.filter((row) => row.sessionId === sessionId).map((row) => row.account));
    expect(logged).toHaveLength(8);
    expect(accountsOf(SESSION_A).size).toBe(1);
    expect(accountsOf(SESSION_B).size).toBe(1);
    expect([...accountsOf(SESSION_A)][0]).not.toBe([...accountsOf(SESSION_B)][0]);
    // The session id reaches the upstream in the body, as Claude Code sent it; its own headers do not (the endpoint
    // forwards only `anthropic-*` headers), as before this change.
    expect(logged.every((row) => row.sessionId !== undefined && row.harnessHeaders.length === 0)).toBe(true);
  });
});
