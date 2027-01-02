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
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "../../acp/control-plane/harness-turn-origin.js";
import { PLAN_TRY_INTERVAL_MS, setPlanTryDepsForTests } from "../../agents/auth-profiles/plan-try.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { __testing as usageTesting } from "../../agents/auth-profiles/usage.js";
import { resetCooldownCoordinatorForTests } from "../../agents/cooldown/on-failure.js";
import { resetRateLimitLogForTests } from "../../agents/cooldown/rate-limit-log.js";
import { setAccountUsageProviderForTests } from "../../agents/cooldown/usage-provider.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  setVirtualAccountAdapterLoader,
} from "../../agents/providers/virtual-account-adapter.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import {
  type ProviderExtensionInstalledState,
  setProviderExtensionInstalledStateResolver,
} from "../../canon/provider-extension-installed.js";
import { type LeftPlan, withPlanLeft } from "../../config/sessions/account-move.js";
import type { SessionHarnessAccount } from "../../config/sessions/types.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  type HarnessEndpointModels,
  holdHarnessSessionKey,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { credentialIdentity } from "./credential-identity.js";
import { resetTurnPicksForTests } from "./picked-account.js";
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
  rows: new Map<
    string,
    Record<
      string,
      { profileId: string; conversation?: string; left?: string[]; plans?: SessionHarnessAccount["plans"] }
    >
  >(),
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
      accountsLeft: Object.fromEntries(entries.flatMap(([provider, pin]) => (pin.left ? [[provider, pin.left]] : []))),
      plansLeft: Object.fromEntries(entries.flatMap(([provider, pin]) => (pin.plans ? [[provider, pin.plans]] : []))),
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
    fellFrom?: string;
    leftBefore?: readonly string[];
    plansBefore?: SessionHarnessAccount["plans"];
    facts?: { leftPlan?: LeftPlan };
  }) => {
    world.pinned.push({ sessionKey: params.sessionKey, provider: params.provider, profileId: params.profileId });
    const row = world.rows.get(params.sessionKey) ?? {};
    const left = [...(params.fellFrom ? [params.fellFrom] : []), ...(params.leftBefore ?? [])];
    const before = row[params.provider.toLowerCase()];
    const leftPlan = params.facts?.leftPlan;
    const plansBefore = before ? before.plans : params.plansBefore;
    const plans = leftPlan ? withPlanLeft(plansBefore, leftPlan, Date.now()) : plansBefore;
    row[params.provider.toLowerCase()] = {
      profileId: params.profileId,
      ...(params.conversation ? { conversation: params.conversation } : {}),
      ...(left.length > 0 ? { left } : {}),
      ...(plans ? { plans } : {}),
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

  it("leaves an account used only when picked alone, first in the order or not, at the others' limit too", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-a": "not_routable" } });
    const upstream = stubUpstream({});
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);

    const limited = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
    const res = await call();
    expect(limited.accounts).toEqual(["anthropic-b"]);
    expect(res.statusCode).toBe(429);
  });

  it("serves one the session's own model names when a person named it, and not when an agent did", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-a": "not_routable" } });
    const hold = (personNamedAccounts: string[]) =>
      holdHarnessSessionKey({
        keyId: "ak_seat",
        sessionKey: String(world.caller?.sessionKey),
        harness: "claude",
        access: {
          token: "t", // secret-scan-ok
          endpoints: {},
          models: { served: [], profilePins: { anthropic: ["anthropic-a"] }, personNamedAccounts },
        },
      });
    try {
      hold(["anthropic-a"]);
      const byPerson = stubUpstream({});
      await call();
      expect(byPerson.accounts).toEqual(["anthropic-a"]);

      hold([]);
      const byAgent = stubUpstream({});
      const res = await call();
      expect(byAgent.accounts).toEqual([]);
      expect(res.statusCode).toBe(400);
    } finally {
      resetHarnessSessionKeysForTests();
    }
  });

  it("says that the account left is used only when picked, and how to use it, when no other can serve", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-a": "not_routable" } });
    world.list = { accounts: [{ profileId: "anthropic-a" }], out: ["anthropic-b"] };
    const upstream = stubUpstream({});
    const outside = await call();
    expect(outside.statusCode).toBe(400);
    expect(outside.bodyText()).toContain(
      "This chat can't be answered right now. Please contact the person who runs it.",
    );
    holdHarnessTurnOrigin({
      sessionKey: "agent:main:acp:claude-1",
      runId: "run-own",
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
      useContext: { unattended: false, outside: false },
    });
    const res = await call();
    resetHarnessTurnOriginsForTests();
    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).toBe(400);
    expect(res.bodyText()).toContain(
      "None of the accounts that pay for this chat can serve Claude models automatically now. One could, but it's used only when picked.",
    );
    expect(res.bodyText()).toContain(
      "Name it for this chat: /model <provider/model>@<account>. Or switch Chat on for that account in its Used for panel (Admin, Accounts & Pools). Arc's own chats can then use it by themselves too.",
    );
    expect(res.bodyText()).not.toContain("anthropic-a");
  });

  it.each([
    ["serves the model asked for", ["claude-haiku-4-5", "claude-sonnet-4-6"], true],
    ["serves only other models of the provider", ["some-other-claude"], false],
  ])("says that one could only where the router's account %s", (_label, servedModels, could) => {
    const routed = "anthropic:via:cliproxy:a1";
    world.store = makeStore({
      profiles: {
        "anthropic-b": oauth("b"),
        [routed]: {
          type: "api_key",
          provider: "anthropic",
          key: "router-key", // secret-scan-ok: test fixture
          accountKind: "subscription",
          servedModels,
          servedKinds: ["chat"],
          via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "a1", label: "R" },
        },
      },
      accountPlace: { "anthropic-b": "routable", [routed]: "not_routable" },
    });
    world.list = { accounts: [{ profileId: routed }], out: ["anthropic-b"] };
    setProviderExtensionInstalledStateResolver(() => "installed");
    try {
      const pool = openHarnessPool({
        apiKeyId: "ak_seat",
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        personsOwnChat: true,
      });
      expect(pool.walkOptions.listed).toEqual([]);
      expect(pool.keptForPick === true).toBe(could);
    } finally {
      setProviderExtensionInstalledStateResolver(undefined);
    }
  });

  it("does not say so of an account that could not serve now anyway", async () => {
    world.store = makeStore({
      accountPlace: { "anthropic-a": "not_routable" },
      operatorDisabled: { "anthropic-a": { setAt: Date.now() - HOUR } },
    });
    world.list = { accounts: [{ profileId: "anthropic-a" }], out: ["anthropic-b"] };
    const upstream = stubUpstream({});
    const res = await call();
    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).toBe(400);
    expect(res.bodyText()).not.toContain("only when picked");
  });

  it("uses one kept for a pick when no account of its provider is on for chat, as a chat does", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-a": "not_routable", "anthropic-b": "not_routable" } });
    const upstream = stubUpstream({});
    await call();
    expect(upstream.accounts).toEqual(["anthropic-a"]);
  });

  it("moves a session off its account once that one is used only when picked", async () => {
    world.rows.set("agent:main:acp:claude-1", { anthropic: { profileId: "anthropic-a" } });
    world.store = makeStore({ accountPlace: { "anthropic-a": "not_routable" } });
    const upstream = stubUpstream({});
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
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

describe("a chat set to an account a person named", () => {
  const SESSION = "agent:main:acp:claude-1";
  const moves: Array<{ from: unknown; to: unknown; text: unknown }> = [];
  let stopListening = () => {};
  let endTurn = () => {};

  /** A turn of the chat; its requests are one turn's until the next one starts. */
  function startTurn(runId: string) {
    endTurn();
    endTurn = holdHarnessTurnOrigin({
      sessionKey: SESSION,
      runId,
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
      useContext: { unattended: false, outside: false },
    });
  }

  beforeEach(() => {
    moves.length = 0;
    stopListening = onAgentEvent((event) => {
      if (event.data.phase === "account_failover") {
        moves.push({ from: event.data.fromProfileId, to: event.data.toProfileId, text: event.data.text });
      }
    });
    world.caller = { ...world.caller, picked: { profileId: "anthropic-b", provider: "anthropic" } };
  });

  afterEach(() => {
    endTurn();
    endTurn = () => {};
    stopListening();
    resetHarnessTurnOriginsForTests();
    resetTurnPicksForTests();
  });

  it("is served by it, ahead of the pool's order and of the account the chat was on", async () => {
    const upstream = stubUpstream({});
    world.rows.set(SESSION, { anthropic: { profileId: "anthropic-a" } });
    startTurn("run-1");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
    expect(moves).toEqual([]);
  });

  it("goes on with its list's other account at its limit, says so once in the turn, and is back on it after", async () => {
    const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
    startTurn("run-1");
    await call();
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-a", "anthropic-a"]);
    expect(moves).toEqual([
      {
        from: "anthropic-b",
        to: "anthropic-a",
        // The harness's own list is no Account Pool, so the line names none.
        text: expect.stringContaining("; moved this turn to anthropic-a. Your pin stays on anthropic-b."),
      },
    ]);

    // The limit is over: the running turn stays where it is, and the next one is on the named account again.
    world.store.usageStats = {};
    const after = stubUpstream({});
    await call();
    startTurn("run-2");
    await call();
    expect(after.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(moves).toHaveLength(1);
  });

  it("says that the other account is in the same pool, where the chat is on an Account Pool", async () => {
    setRoutingDbPathForTests(join(directory, "routing.db"));
    try {
      writeAccountPool({
        id: "team",
        name: "Team",
        isDefault: false,
        accountOrder: ["anthropic-a", "anthropic-b"],
        strategy: { kind: "inherit" },
      });
      world.list = { accounts: [], poolId: "team" };
      const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
      startTurn("run-1");
      await call();
      expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-a"]);
      expect(moves).toEqual([
        {
          from: "anthropic-b",
          to: "anthropic-a",
          text: expect.stringContaining("; moved this turn to anthropic-a in the same pool. Your pin stays on"),
        },
      ]);
    } finally {
      setRoutingDbPathForTests(null);
    }
  });

  it("never goes on with an account used only when picked: it answers the limit", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-a": "not_routable" } });
    const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
    startTurn("run-1");
    const res = await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
    expect(res.statusCode).toBe(429);
    expect(moves).toEqual([]);
  });

  it("is served by one used only when picked, when that is the one named", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-b": "not_routable" } });
    const upstream = stubUpstream({});
    startTurn("run-1");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
  });

  it("waits for it where the harness waits at a limit", async () => {
    world.onLimit = "wait";
    const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
    startTurn("run-1");
    expect((await call()).statusCode).toBe(429);
    startTurn("run-2");
    expect((await call()).statusCode).toBe(429);
    expect(upstream.accounts).toEqual(["anthropic-b"]);
    expect(moves).toEqual([]);
  });

  it("stops, and says what to send without the account's id or email, once the account is out of the pool", async () => {
    world.list = { accounts: [{ profileId: "anthropic-a" }], out: ["anthropic-b"] };
    Object.assign(world.store.profiles["anthropic-b"] ?? {}, { email: "sam@example.com" }); // pii-ok
    const upstream = stubUpstream({});
    startTurn("run-1");
    const res = await call();
    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).toBe(403);
    expect(res.bodyText()).toContain("not in its account pool now, so nothing was sent");
    expect(res.bodyText()).not.toContain("sam@example.com"); // pii-ok
    expect(res.bodyText()).not.toContain("anthropic-b");
  });

  /** Puts the chat on an Account Pool that holds these accounts, in this order; undone by `closePool`. */
  function onPool(accountOrder: string[]) {
    setRoutingDbPathForTests(join(directory, "routing.db"));
    writeAccountPool({ id: "team", name: "Team", isDefault: false, accountOrder, strategy: { kind: "inherit" } });
    world.list = { accounts: [], poolId: "team" };
  }
  const closePool = () => setRoutingDbPathForTests(null);

  it.each([
    ["can't be read", "its harness's list", "unknown", "Arc can't read whether", "Try again in a moment"],
    ["can't be read", "an Account Pool", "unknown", "Arc can't read whether", "Try again in a moment"],
    ["is not installed", "its harness's list", "not_installed", "is not installed", "install the extension"],
    ["is not installed", "an Account Pool", "not_installed", "is not installed", "install the extension"],
  ] as const)("stops, asking no other account, while its extension %s, on %s", async (_name, on, state, why, fix) => {
    if (on === "an Account Pool") {
      onPool(["anthropic-a", "anthropic-b"]);
    }
    // The other account signs in another way, whose extension is there: it could serve, and pay.
    world.store = makeStore({
      profiles: {
        "anthropic-a": { type: "token", provider: "anthropic", token: "tok-a" },
        "anthropic-b": { ...oauth("b"), email: "sam@example.com" }, // pii-ok
      },
    });
    const signIn: { state: ProviderExtensionInstalledState } = { state };
    setProviderExtensionInstalledStateResolver((_provider, credType) =>
      credType === "oauth" || credType === "device_code" ? signIn.state : "installed",
    );
    try {
      const upstream = stubUpstream({});
      startTurn("run-1");
      const res = await call();
      expect(upstream.accounts).toEqual([]);
      expect(moves).toEqual([]);
      expect(res.statusCode).toBe(403);
      for (const words of [why, "Nothing else was tried", fix]) {
        expect(res.bodyText()).toContain(words);
      }
      expect(res.bodyText()).not.toContain("sam@example.com"); // pii-ok
      expect(res.bodyText()).not.toContain("anthropic-b");

      signIn.state = "installed";
      await call();
      expect(upstream.accounts).toEqual(["anthropic-b"]);

      // With no pick, the pool goes on with the account that can serve.
      signIn.state = state;
      world.caller = { keyId: "ak_seat", sessionKey: SESSION, harness: "claude" };
      startTurn("run-2");
      await call();
      expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-a"]);
    } finally {
      setProviderExtensionInstalledStateResolver(undefined);
      closePool();
    }
  });

  it("stops on a router account until its adapter is there, and loads it when it can", async () => {
    const routed = "anthropic:via:cliproxy:a1";
    onPool(["anthropic-a", routed]);
    world.store = makeStore({
      profiles: {
        "anthropic-a": oauth("a"),
        [routed]: {
          type: "api_key",
          provider: "anthropic",
          key: "router-key", // secret-scan-ok: test fixture
          accountKind: "subscription",
          servedModels: ["claude-sonnet-4-6"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "a1",
            label: "CLIProxyAPI",
          },
        },
      },
      accountPlace: { "anthropic-a": "routable", [routed]: "routable" },
    });
    world.caller = { ...world.caller, picked: { profileId: routed, provider: "anthropic" } };
    const router: { state: ProviderExtensionInstalledState } = { state: "not_installed" };
    setProviderExtensionInstalledStateResolver((provider) => (provider === "cliproxy" ? router.state : "installed"));
    clearVirtualAccountAdaptersForTests();
    setVirtualAccountAdapterLoader(undefined);
    try {
      const upstream = stubUpstream({});
      for (const onLimit of ["fallover", "wait"] as const) {
        world.onLimit = onLimit;
        for (const [state, why] of [
          ["not_installed", "is not installed"],
          ["unknown", "Arc can't read whether"],
          ["installed", "isn't loaded yet"],
        ] as const) {
          router.state = state;
          startTurn(`run-${onLimit}-${state}`);
          const res = await call();
          expect(res.statusCode).toBe(403);
          expect(res.bodyText()).toContain(why);
          expect(res.bodyText()).toContain("Nothing else was tried");
          expect(res.bodyText()).not.toContain(routed);
        }
      }
      expect(upstream.accounts).toEqual([]);
      expect(moves).toEqual([]);

      const loaded: string[] = [];
      setVirtualAccountAdapterLoader((adapterId) => {
        loaded.push(adapterId);
        registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
      });
      startTurn("run-loaded");
      expect(openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic" }).walkOptions.preferredProfile).toBe(routed);
      expect(loaded).toEqual(["cliproxy"]);
    } finally {
      setVirtualAccountAdapterLoader(undefined);
      clearVirtualAccountAdaptersForTests();
      setProviderExtensionInstalledStateResolver(undefined);
      closePool();
    }
  });

  it("follows a new pick from the next turn, never in the middle of one", async () => {
    const upstream = stubUpstream({});
    startTurn("run-1");
    await call();
    world.caller = { ...world.caller, picked: { profileId: "anthropic-a", provider: "anthropic" } };
    await call();
    startTurn("run-2");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-b", "anthropic-a"]);
  });

  it("leaves a chat with no pick on the pool's order", async () => {
    world.caller = { keyId: "ak_seat", sessionKey: SESSION, harness: "claude" };
    const upstream = stubUpstream({});
    startTurn("run-1");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-a"]);
  });
});

describe("a chat with no account named, passed on at a limit", () => {
  const SESSION = "agent:main:acp:claude-1";
  const lines: Array<{ from: unknown; to: unknown; text: unknown }> = [];
  let stopListening = () => {};
  let endTurn = () => {};

  function startTurn(runId: string) {
    endTurn();
    endTurn = holdHarnessTurnOrigin({
      sessionKey: SESSION,
      runId,
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
      useContext: { unattended: false, outside: false },
    });
  }

  /** A plan's sign-in first, then a key that bills, in the list with the operator's yes. */
  function planThenKey(over: Partial<AuthProfileStore> = {}) {
    world.store = makeStore({
      profiles: {
        "anthropic-a": oauth("a"),
        "anthropic-key": { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok: test fixture
      },
      order: { anthropic: ["anthropic-a", "anthropic-key"] },
      ...over,
    });
    const yes = {
      at: Date.now(),
      via: "card",
      phrase: "pay_per_use",
      fingerprint: credentialIdentity(world.store, "anthropic-key"),
    };
    world.list = { accounts: [{ profileId: "anthropic-a" }, { profileId: "anthropic-key", yes }] };
  }
  const resting = () => ({
    usageStats: { "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
  });
  const TOLD = {
    from: "anthropic-a",
    to: "anthropic-key",
    text: expect.stringMatching(/ is at its limit; this chat now runs on .*, which bills per use\.$/),
  };

  beforeEach(() => {
    lines.length = 0;
    stopListening = onAgentEvent((event) => {
      if (event.data.phase === "account_failover") {
        lines.push({ from: event.data.fromProfileId, to: event.data.toProfileId, text: event.data.text });
      }
    });
  });

  afterEach(() => {
    endTurn();
    endTurn = () => {};
    stopListening();
    resetHarnessTurnOriginsForTests();
    resetTurnPicksForTests();
  });

  it("says once that it started on an account that bills, while the first one is at its limit", async () => {
    planThenKey(resting());
    const upstream = stubUpstream({});
    startTurn("run-1");
    await call();
    await call();
    startTurn("run-2");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-key", "anthropic-key", "anthropic-key"]);
    expect(lines).toEqual([TOLD]);
  });

  it.each([
    ["the account's usage limit", () => planLimit(3 * HOUR)],
    ["a limit on one model, which rests nothing", () => planLimit(3 * HOUR, "one-model")],
  ])("says so when a running chat meets %s", async (_name, limit) => {
    planThenKey();
    world.rows.set(SESSION, { anthropic: { profileId: "anthropic-a" } });
    const upstream = stubUpstream({ "anthropic-a": limit() });
    startTurn("run-1");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-key"]);
    expect(lines).toEqual([TOLD]);
  });

  it("says nothing of a move to an account on a plan", async () => {
    const upstream = stubUpstream({ "anthropic-a": planLimit(3 * HOUR) });
    startTurn("run-1");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-a", "anthropic-b"]);
    expect(lines).toEqual([]);
  });

  it.each([
    ["auth_unavailable", false],
    ["auth_not_found", false],
    ["upstream_404_served_model", false],
    ["usage_limit_reached", true],
  ])("reads a router's refusal %s as a limit: %s", async (reason, isLimit) => {
    planThenKey();
    startTurn("run-1");
    const until = Date.now() + HOUR;
    const open = () => openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });

    const stated = open();
    stated.limitMet("anthropic-a", { until, reason });
    await stated.served("anthropic-key");
    expect(lines).toEqual(isLimit ? [TOLD] : []);

    // The routes that translate a request give no reason: it is on the account's rest for the model.
    lines.length = 0;
    forgetStickyAccountsForTests();
    world.rows.clear();
    world.store.usageStats = { "anthropic-a": { modelCooldowns: { "claude-sonnet-4-6": { until, reason } } } };
    startTurn("run-2");
    const unstated = open();
    unstated.limitMet("anthropic-a", { until });
    await unstated.served("anthropic-key");
    expect(lines).toEqual(isLimit ? [TOLD] : []);
  });

  it("says nothing of a limit when a router rests the account after an overload", async () => {
    planThenKey();
    startTurn("run-1");
    const pool = openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });
    pool.limitMet("anthropic-a", undefined, "paused");
    await pool.served("anthropic-key");
    expect(lines).toEqual([]);
  });

  it("says nothing when the account that bills is ahead of the one at its limit", async () => {
    planThenKey(resting());
    const { accounts } = world.list as { accounts: unknown[] };
    world.list = { accounts: accounts.toReversed() };
    world.store.order = { anthropic: ["anthropic-key", "anthropic-a"] };
    const upstream = stubUpstream({});
    startTurn("run-1");
    await call();
    expect(upstream.accounts).toEqual(["anthropic-key"]);
    expect(lines).toEqual([]);
  });

  it("still says so after a first request that failed on the account it was given", async () => {
    planThenKey(resting());
    setHarnessPlacerForTests(() => "anthropic-key");
    stubUpstream({ "anthropic-key": { status: 500, body: "{}" } });
    startTurn("run-1");
    await call();
    expect(lines).toEqual([]);
    stubUpstream({});
    await call();
    expect(lines).toEqual([TOLD]);
  });

  it("says it in the chat's next turn when no turn ran as it moved", async () => {
    planThenKey(resting());
    stubUpstream({});
    await call();
    expect(lines).toEqual([]);
    startTurn("run-1");
    await call();
    expect(lines).toEqual([TOLD]);
  });
});

describe("a session on a routing entry that names an account", () => {
  const SESSION = "agent:main:acp:claude-1";
  const MODEL = "anthropic/claude-sonnet-4-6";
  const moves: Array<{ from: unknown; to: unknown; text: unknown }> = [];
  let stopListening = () => {};
  let endTurn = () => {};

  function startTurn(runId: string) {
    endTurn();
    endTurn = holdHarnessTurnOrigin({
      sessionKey: SESSION,
      runId,
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
      useContext: { unattended: false, outside: false },
    });
  }

  function hold(over: Partial<HarnessEndpointModels> = {}) {
    holdHarnessSessionKey({
      keyId: "ak_seat",
      sessionKey: SESSION,
      harness: "claude",
      access: {
        token: "t", // secret-scan-ok: a test fixture
        endpoints: {},
        models: {
          main: "claude-sonnet-4-6",
          provider: "anthropic",
          served: [],
          entryAccounts: [{ model: MODEL, profileId: "anthropic-b" }],
          personNamedAccounts: ["anthropic-b"],
          ...over,
        },
      },
    });
  }

  beforeEach(() => {
    moves.length = 0;
    stopListening = onAgentEvent((event) => {
      if (event.data.phase === "account_failover") {
        moves.push({ from: event.data.fromProfileId, to: event.data.toProfileId, text: event.data.text });
      }
    });
    hold();
    startTurn("run-1");
  });

  afterEach(() => {
    endTurn();
    endTurn = () => {};
    stopListening();
    resetHarnessTurnOriginsForTests();
    resetTurnPicksForTests();
    resetHarnessSessionKeysForTests();
  });

  it("is served by that account, ahead of the order and of the account it was on, though a later entry names none", async () => {
    hold({ entryAccounts: [{ model: MODEL, profileId: "anthropic-b" }, { model: "anthropic/claude-opus-4-6" }] });
    world.rows.set(SESSION, { anthropic: { profileId: "anthropic-a" } });
    const upstream = stubUpstream({});
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
    expect(moves).toEqual([]);
  });

  it("goes by the entry of the model asked for, when the chat's own model is another entry's", () => {
    const opus = "anthropic/claude-opus-4-6";
    hold({
      entryAccounts: [
        { model: MODEL, profileId: "anthropic-b" },
        { model: opus, profileId: "anthropic-a" },
        { model: "anthropic/claude-haiku-4-5" },
      ],
    });
    const heldTo = (modelId?: string) =>
      openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", ...(modelId ? { modelId } : {}) }).walkOptions
        .holdTo;
    expect(heldTo("claude-opus-4-6")).toBe("anthropic-a");
    expect(heldTo("claude-sonnet-4-6")).toBe("anthropic-b");
    // An entry that names none, a model of no entry, or none asked: the chat's own entry.
    expect(heldTo("claude-haiku-4-5")).toBe("anthropic-b");
    expect(heldTo("claude-sonnet-5-5")).toBe("anthropic-b");
    expect(heldTo()).toBe("anthropic-b");
  });

  it("keeps each entry's account in one turn that asks for both their models", async () => {
    const opus = "anthropic/claude-opus-4-6";
    hold({
      entryAccounts: [
        { model: MODEL, profileId: "anthropic-b" },
        { model: opus, profileId: "anthropic-a" },
      ],
    });
    const open = (modelId: string) => openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId });
    await open("claude-sonnet-4-6").served("anthropic-b");
    expect(open("claude-opus-4-6").walkOptions).toMatchObject({
      holdTo: "anthropic-a",
      preferredProfile: "anthropic-a",
    });
    await open("claude-opus-4-6").served("anthropic-a");
    expect(open("claude-sonnet-4-6").walkOptions).toMatchObject({ holdTo: "anthropic-b" });
  });

  it("holds a request for another model to the account while only the entry's own model is at a limit", () => {
    world.store = makeStore({
      usageStats: {
        "anthropic-b": {
          modelCooldowns: { "claude-sonnet-4-6": { until: Date.now() + HOUR, reason: "weekly-limit" } },
        },
      } as AuthProfileStore["usageStats"],
    });
    const heldTo = (modelId: string) =>
      openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId }).walkOptions.holdTo;
    expect(heldTo("claude-haiku-4-5")).toBe("anthropic-b");
    expect(heldTo("claude-sonnet-4-6")).toBeUndefined();
  });

  it("holds a request for another model in the turn that moved the entry's own model at its limit", async () => {
    world.store = makeStore({
      usageStats: {
        "anthropic-b": {
          modelCooldowns: { "claude-sonnet-4-6": { until: Date.now() + HOUR, reason: "weekly-limit" } },
        },
      } as AuthProfileStore["usageStats"],
    });
    const open = (modelId: string) => openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId });
    await open("claude-sonnet-4-6").served("anthropic-a");
    expect(open("claude-sonnet-4-6").walkOptions.preferredProfile).toBe("anthropic-a");
    expect(open("claude-haiku-4-5").walkOptions).toMatchObject({
      holdTo: "anthropic-b",
      preferredProfile: "anthropic-b",
    });
  });

  it("says the account is unavailable, and names no limit, when it rests on the model for want of a sign-in", async () => {
    const until = Date.now() + 60_000;
    world.store = makeStore({
      usageStats: {
        "anthropic-b": { modelCooldowns: { "claude-sonnet-4-6": { until, reason: "auth_unavailable" } } },
      } as AuthProfileStore["usageStats"],
    });
    const pool = openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });
    await pool.served("anthropic-a");
    expect(moves).toEqual([
      { from: "anthropic-b", to: "anthropic-a", text: expect.stringContaining("is unavailable right now") },
    ]);
    expect(String(moves[0]?.text)).not.toContain("limit");
  });

  it("holds the session to its router account and that router's others, and to no direct or other router's", async () => {
    const routed = (prefix: string, router = "cliproxy:default") => ({
      type: "api_key",
      provider: "anthropic",
      key: "router-key", // secret-scan-ok: test fixture
      accountKind: "subscription",
      servedModels: ["claude-sonnet-4-6"],
      servedKinds: ["chat"],
      via: { adapter: "cliproxy", connectionProfileId: router, prefix, ref: prefix, label: "CLIProxyAPI" },
    });
    const [first, second, other] = ["a1", "a2", "b1"].map((prefix) => `anthropic:via:cliproxy:${prefix}`);
    const accountOrder = ["anthropic-a", other, second, first];
    setRoutingDbPathForTests(join(directory, "routing.db"));
    writeAccountPool({ id: "team", name: "Team", isDefault: false, accountOrder, strategy: { kind: "inherit" } });
    world.list = { accounts: [], poolId: "team" };
    world.store = makeStore({
      profiles: {
        "anthropic-a": oauth("a"),
        [first]: routed("a1"),
        [second]: routed("a2"),
        [other]: routed("b1", "cliproxy:other"),
      } as unknown as AuthProfileStore["profiles"],
      accountPlace: Object.fromEntries(accountOrder.map((id) => [id, "routable"])) as never,
    });
    hold({ entryAccounts: [{ model: MODEL, profileId: first }], personNamedAccounts: [first] });
    setProviderExtensionInstalledStateResolver(() => "installed");
    clearVirtualAccountAdaptersForTests();
    setVirtualAccountAdapterLoader(() => registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter()));
    try {
      expect(openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic" }).walkOptions).toMatchObject({
        preferredProfile: first,
        holdTo: first,
        holdWith: [first, second],
      });

      // Another account of that router answers while the first is at its limit: the session stays there after.
      const open = () => openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });
      world.store.usageStats = { [first]: { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } };
      await open().served(second);
      expect(moves).toEqual([{ from: first, to: second, text: expect.stringContaining("where it stays") }]);
      world.store.usageStats = {};
      startTurn("run-2");
      expect(open().walkOptions).toMatchObject({ preferredProfile: second, holdWith: [first, second] });
    } finally {
      setVirtualAccountAdapterLoader(undefined);
      clearVirtualAccountAdaptersForTests();
      setProviderExtensionInstalledStateResolver(undefined);
      setRoutingDbPathForTests(null);
    }
  });

  it("leaves the accounts to the pool on an entry that names none, whatever a later one names", async () => {
    hold({ entryAccounts: [{ model: MODEL }, { model: "anthropic/claude-opus-4-6", profileId: "anthropic-b" }] });
    const upstream = stubUpstream({});
    await call();
    expect(upstream.accounts).toEqual(["anthropic-a"]);
  });

  it.each([
    { label: "its sign-in", reply: UNAUTHORIZED },
    { label: "the model on its plan", reply: MODEL_UNAVAILABLE },
  ])("calls no other account when the provider refuses $label", async ({ reply }) => {
    const upstream = stubUpstream({ "anthropic-b": reply });
    const res = await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
    expect(res.statusCode).toBe(reply.status);
    expect(moves).toEqual([]);
  });

  it("names the entry for a model no account serves when its account can't be used, and moves nothing", async () => {
    inference.list.mockResolvedValue([]);
    world.rows.set(SESSION, { anthropic: { profileId: "anthropic-b" } });
    // The account could serve: the model is what is gone.
    expect((await call()).statusCode).toBe(404);
    world.store = makeStore({ operatorDisabled: { "anthropic-b": { setAt: 1 } } });
    startTurn("run-2");
    const stopped = await call();
    expect(stopped.statusCode).toBe(403);
    expect(stopped.bodyText()).toContain(`The routing entry for ${MODEL}`);
    expect(stopped.bodyText()).toContain("it is switched off");
    expect(world.pinned).toEqual([]);
  });

  it("stays on its account, set to wait, when that one rests on a guess and then refuses", async () => {
    world.onLimit = "wait";
    world.store = makeStore({
      usageStats: { "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" } },
    });
    const upstream = stubUpstream({ "anthropic-b": UNAUTHORIZED });
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b"]);
  });

  it("places no other account, set to wait, when that one is at its limit and switched off", async () => {
    world.onLimit = "wait";
    world.store = makeStore({
      operatorDisabled: { "anthropic-b": { setAt: 1 } },
      usageStats: { "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
    });
    setHarnessPlacerForTests(() => "anthropic-a");
    const upstream = stubUpstream({});
    expect((await call()).statusCode).toBe(403);
    expect(upstream.accounts).toEqual([]);
    expect(world.pinned).toEqual([]);
  });

  it("calls no account, and names the entry, when that one is switched off", async () => {
    world.store = makeStore({ operatorDisabled: { "anthropic-b": { setAt: 1 } } });
    const upstream = stubUpstream({});
    const res = await call();
    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).toBe(403);
    expect(res.bodyText()).toContain(`The routing entry for ${MODEL} names an account that can't be used now`);
    expect(res.bodyText()).not.toContain("anthropic-b");
  });

  it("goes on with the pool's other account at its limit, says so once, and stays there after", async () => {
    const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
    await call();
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-a", "anthropic-a"]);
    expect(moves).toEqual([
      {
        from: "anthropic-b",
        to: "anthropic-a",
        text: expect.stringContaining("moved this chat to anthropic-a, where it stays."),
      },
    ]);
    world.store.usageStats = {};
    const after = stubUpstream({});
    startTurn("run-2");
    await call();
    expect(after.accounts).toEqual(["anthropic-a"]);
    expect(moves).toHaveLength(1);
  });

  it("stays on the account a later entry names, once the first entry's limit is over", async () => {
    hold({
      entryAccounts: [
        { model: MODEL, profileId: "anthropic-b" },
        { model: MODEL, profileId: "anthropic-a" },
      ],
    });
    const open = () => openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });
    world.store.usageStats = {
      "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" },
    };
    expect(open().walkOptions.holdTo).toBe("anthropic-a");
    await open().served("anthropic-a");
    expect(moves).toEqual([
      { from: "anthropic-b", to: "anthropic-a", text: expect.stringContaining("where it stays") },
    ]);
    world.store.usageStats = {};
    startTurn("run-2");
    expect(open().walkOptions.preferredProfile).toBe("anthropic-a");
  });

  it("is back on it from an account that bills per use", async () => {
    world.store = makeStore({
      profiles: {
        "anthropic-a": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok: a test fixture
        "anthropic-b": oauth("b"),
      },
      accountPlace: { "anthropic-a": "routable" },
    });
    const fingerprint = credentialIdentity(world.store, "anthropic-a");
    const yes = { at: Date.now(), via: "card", phrase: "pay_per_use", fingerprint };
    world.list = { accounts: [{ profileId: "anthropic-a", yes }, { profileId: "anthropic-b" }] };
    const open = () =>
      openHarnessPool({
        apiKeyId: "ak_seat",
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        cfg: { auth: { placement: { strategy: "fill" } } },
      });
    await open().served("anthropic-a");
    startTurn("run-2");
    expect(open().walkOptions).toMatchObject({ holdTo: "anthropic-b", preferredProfile: "anthropic-b" });
  });

  it.each([
    { label: "is switched off", over: { operatorDisabled: { "anthropic-b": { setAt: 1 } } }, list: undefined },
    { label: "is out of the list", over: {}, list: { accounts: [{ profileId: "anthropic-a" }], out: ["anthropic-b"] } },
  ])("stops when that account $label, though it still carries a limit and a later entry names another", async (c) => {
    hold({
      entryAccounts: [
        { model: MODEL, profileId: "anthropic-b" },
        { model: MODEL, profileId: "anthropic-a" },
      ],
    });
    world.list = c.list;
    world.store = makeStore({
      ...c.over,
      usageStats: { "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
    });
    const upstream = stubUpstream({});
    const res = await call();
    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).toBe(403);
    expect(res.bodyText()).toContain(`The routing entry for ${MODEL}`);
  });

  it.each(["unknown", "not_installed"] as const)(
    "stops, asking no other account, while the extension of that account is %s",
    async (state) => {
      world.store = makeStore({
        profiles: {
          "anthropic-a": { type: "token", provider: "anthropic", token: "tok-a" },
          "anthropic-b": oauth("b"),
        },
      });
      setProviderExtensionInstalledStateResolver((_provider, credType) =>
        credType === "oauth" || credType === "device_code" ? state : "installed",
      );
      try {
        const upstream = stubUpstream({});
        const res = await call();
        expect(upstream.accounts).toEqual([]);
        expect(res.statusCode).toBe(403);
        expect(res.bodyText()).toContain(`The routing entry for ${MODEL}`);
        expect(res.bodyText()).toContain("Try again in a moment");
        expect(moves).toEqual([]);
      } finally {
        setProviderExtensionInstalledStateResolver(undefined);
      }
    },
  );

  it("stops on a router account until its adapter is there, and loads it when it can", async () => {
    const routed = "anthropic:via:cliproxy:a1";
    setRoutingDbPathForTests(join(directory, "routing.db"));
    writeAccountPool({
      id: "team",
      name: "Team",
      isDefault: false,
      accountOrder: ["anthropic-a", routed],
      strategy: { kind: "inherit" },
    });
    world.list = { accounts: [], poolId: "team" };
    world.store = makeStore({
      profiles: {
        "anthropic-a": oauth("a"),
        [routed]: {
          type: "api_key",
          provider: "anthropic",
          key: "router-key", // secret-scan-ok: test fixture
          accountKind: "subscription",
          servedModels: ["claude-sonnet-4-6"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "a1",
            label: "CLIProxyAPI",
          },
        },
      },
      accountPlace: { "anthropic-a": "routable", [routed]: "routable" },
    });
    hold({ entryAccounts: [{ model: MODEL, profileId: routed }], personNamedAccounts: [routed] });
    setProviderExtensionInstalledStateResolver(() => "installed");
    clearVirtualAccountAdaptersForTests();
    setVirtualAccountAdapterLoader(undefined);
    try {
      const upstream = stubUpstream({});
      const res = await call();
      expect(upstream.accounts).toEqual([]);
      expect(res.statusCode).toBe(403);
      expect(res.bodyText()).not.toContain(routed);
      setVirtualAccountAdapterLoader(() => registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter()));
      startTurn("run-2");
      expect(openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic" }).walkOptions).toMatchObject({
        preferredProfile: routed,
        holdTo: routed,
      });
    } finally {
      setVirtualAccountAdapterLoader(undefined);
      clearVirtualAccountAdaptersForTests();
      setProviderExtensionInstalledStateResolver(undefined);
      setRoutingDbPathForTests(null);
    }
  });

  it("goes on at a limit on one model too, which rests nothing", async () => {
    const upstream = stubUpstream({ "anthropic-b": planLimit(HOUR, "one-model") });
    await call();
    expect(upstream.accounts).toEqual(["anthropic-b", "anthropic-a"]);
    expect(moves).toHaveLength(1);
  });

  it("never goes on with an account used only when picked: it answers the limit", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-a": "not_routable" } });
    const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
    expect((await call()).statusCode).toBe(429);
    expect(upstream.accounts).toEqual(["anthropic-b"]);
  });

  it("waits for its account where the harness waits at a limit", async () => {
    world.onLimit = "wait";
    const upstream = stubUpstream({ "anthropic-b": planLimit(3 * HOUR) });
    expect((await call()).statusCode).toBe(429);
    expect(upstream.accounts).toEqual(["anthropic-b"]);
    expect(moves).toEqual([]);
  });

  it("is served by one used only when picked when a person named it, and stops when an agent did", async () => {
    world.store = makeStore({ accountPlace: { "anthropic-b": "not_routable" } });
    const byPerson = stubUpstream({});
    await call();
    expect(byPerson.accounts).toEqual(["anthropic-b"]);
    hold({ personNamedAccounts: [] });
    startTurn("run-2");
    const byAgent = stubUpstream({});
    expect((await call()).statusCode).toBe(400);
    expect(byAgent.accounts).toEqual([]);
  });

  it("says once in the chat which entry its start left at a limit", async () => {
    hold({
      entryAccounts: [{ model: "openai-codex/gpt-6.2-sol", profileId: "codex-a" }, { model: MODEL }],
      leftAtLimit: { model: "openai-codex/gpt-6.2-sol", profileId: "codex-a" },
    });
    stubUpstream({});
    await call();
    startTurn("run-2");
    await call();
    expect(moves).toEqual([
      { from: "codex-a", to: "anthropic-a", text: expect.stringContaining(`this chat started on ${MODEL} on`) },
    ]);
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

describe("a harness session that fell over from its plan", () => {
  const SESSION = "agent:main:acp:claude-1";
  let endTurn = () => {};
  function startTurn(runId: string) {
    endTurn();
    endTurn = holdHarnessTurnOrigin({
      sessionKey: SESSION,
      runId,
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
      useContext: { unattended: false, outside: false },
    });
  }
  /** The account the next request goes to, for a session on `anthropic-b` that left `anthropic-a`. */
  const goesTo = (over: Partial<AuthProfileStore> = {}) => {
    world.store = makeStore({
      profiles: {
        "anthropic-a": oauth("a"),
        "anthropic-b": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok: a test fixture
      },
      ...over,
    });
    const fingerprint = credentialIdentity(world.store, "anthropic-b");
    const yes = { at: Date.now(), via: "card", phrase: "pay_per_use", fingerprint };
    world.list = { accounts: [{ profileId: "anthropic-a" }, { profileId: "anthropic-b", yes }] };
    world.rows.set(SESSION, { anthropic: { profileId: "anthropic-b", left: ["anthropic-a"] } });
    return openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });
  };

  afterEach(() => {
    endTurn();
    endTurn = () => {};
    resetHarnessTurnOriginsForTests();
    resetTurnPicksForTests();
  });

  it("goes back to it from an account that bills per use, as a turn starts and not within one", async () => {
    startTurn("run-1");
    expect(goesTo().walkOptions.preferredProfile).toBe("anthropic-a");
    await goesTo().served("anthropic-b");
    expect(goesTo().walkOptions.preferredProfile).toBe("anthropic-b");
    startTurn("run-2");
    expect(goesTo().walkOptions.preferredProfile).toBe("anthropic-a");
  });

  it("stays on its account when the plan serves only one model, which waits while the last step of adding it is open", async () => {
    startTurn("run-1");
    const pool = goesTo({
      accountYesSince: 1,
      profiles: {
        "anthropic-a": oauth("a"),
        "anthropic-b": {
          type: "api_key",
          provider: "anthropic",
          key: "k", // secret-scan-ok: a test fixture
          accountKind: "subscription",
          servedModels: ["claude-sonnet-4-6"],
          servedKinds: ["chat"],
          via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "b", ref: "b", label: "Router" },
        },
      },
      accountKindPlaces: { "anthropic-b": { places: {}, stepOpenAt: 1 } },
      ownerBilling: {
        "anthropic-b": {
          models: { "claude-sonnet-4-6": { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
        },
      },
    });
    expect(pool.walkOptions.listed).toEqual(["anthropic-a"]);
    expect(pool.walkOptions.preferredProfile).toBeUndefined();
    await pool.served("anthropic-a");
    expect(world.rows.get(SESSION)?.anthropic?.profileId).toBe("anthropic-b");
  });

  it("goes back to a plan it left twice only once its limit has reset, not after a short rest", async () => {
    const open = () => openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });
    startTurn("run-1");
    goesTo();
    world.rows.set(SESSION, {
      anthropic: { profileId: "anthropic-b", left: ["anthropic-a"], plans: { "anthropic-a": { left: 1, at: 1 } } },
    });
    await open().served("anthropic-a");
    const resetsAt = Date.now() + HOUR;
    world.store.usageStats = { "anthropic-a": { usageCooldownUntil: resetsAt, usageCooldownReason: "5h-limit" } };
    startTurn("run-2");
    await open().served("anthropic-b");
    const pin = world.rows.get(SESSION)?.anthropic;
    expect(pin?.plans).toMatchObject({ "anthropic-a": { left: 2, resetsAt } });

    // The plan could serve again, but its limit has not reset.
    world.store.usageStats = {};
    startTurn("run-3");
    expect(open().walkOptions.preferredProfile).toBe("anthropic-b");
    const plans = { "anthropic-a": { left: 2, at: 1, resetsAt: Date.now() - 1 } };
    world.rows.set(SESSION, { anthropic: { ...pin!, plans } });
    expect(open().walkOptions.preferredProfile).toBe("anthropic-a");
  });

  it("asks a plan it left twice with one small request when nobody states its reset", async () => {
    const ask = vi.fn(async () => true);
    setPlanTryDepsForTests({ ask });
    try {
      const at = Date.now() - PLAN_TRY_INTERVAL_MS;
      goesTo();
      world.rows.set(SESSION, {
        anthropic: { profileId: "anthropic-b", left: ["anthropic-a"], plans: { "anthropic-a": { left: 2, at } } },
      });
      const open = () =>
        openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6", cfg: {} });
      startTurn("run-1");
      expect(open().walkOptions.preferredProfile).toBe("anthropic-b");
      expect(ask).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      await Promise.resolve();
      startTurn("run-2");
      expect(open().walkOptions.preferredProfile).toBe("anthropic-a");
    } finally {
      setPlanTryDepsForTests(undefined);
    }
  });

  it.each([
    ["failed", "messages" as const],
    ["only counted tokens", "count_tokens" as const],
  ])("remembers that plan when the request that placed the session %s", async (_name, first) => {
    startTurn("run-1");
    const usageStats = { "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } };
    goesTo({ usageStats } as Partial<AuthProfileStore>);
    world.rows.delete(SESSION);
    setHarnessPlacerForTests(() => "anthropic-b");
    stubUpstream(first === "messages" ? { "anthropic-b": { status: 500, body: "{}" } } : {});
    await call(first);
    expect(world.rows.get(SESSION)).toBeUndefined();
    stubUpstream({});
    await call();
    expect(world.rows.get(SESSION)?.anthropic).toMatchObject({
      profileId: "anthropic-b",
      left: ["anthropic-a"],
      plans: { "anthropic-a": { left: 1 } },
    });
  });

  it("goes to the plan that could not serve as it started, once it can", async () => {
    startTurn("run-1");
    const usageStats = { "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } };
    goesTo({ usageStats } as Partial<AuthProfileStore>);
    world.rows.delete(SESSION);
    setHarnessPlacerForTests(() => "anthropic-b");
    const open = () => openHarnessPool({ apiKeyId: "ak_seat", provider: "anthropic", modelId: "claude-sonnet-4-6" });
    await open().served("anthropic-b");
    expect(world.rows.get(SESSION)?.anthropic).toMatchObject({
      profileId: "anthropic-b",
      left: ["anthropic-a"],
      plans: { "anthropic-a": { left: 1 } },
    });
    startTurn("run-2");
    expect(open().walkOptions.preferredProfile).toBe("anthropic-b");
    world.store.usageStats = {};
    expect(open().walkOptions.preferredProfile).toBe("anthropic-a");
  });

  it("waits until the plan can serve", () => {
    startTurn("run-1");
    const usageStats = { "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } };
    expect(goesTo({ usageStats } as Partial<AuthProfileStore>).walkOptions.preferredProfile).toBe("anthropic-b");
  });

  it("stays on another plan", () => {
    startTurn("run-1");
    const profiles = { "anthropic-a": oauth("a"), "anthropic-b": oauth("b") };
    expect(goesTo({ profiles }).walkOptions.preferredProfile).toBe("anthropic-b");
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
