import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdHarnessTurnOrigin } from "../acp/control-plane/harness-turn-origin.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { __testing as usageTesting } from "../agents/auth-profiles/usage.js";
import { resetCooldownCoordinatorForTests } from "../agents/cooldown/on-failure.js";
import { resetRateLimitLogForTests } from "../agents/cooldown/rate-limit-log.js";
import { setAccountUsageProviderForTests } from "../agents/cooldown/usage-provider.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../seat-keys/harness-session-registry.js";
import { setHarnessPlacerForTests } from "./harness-pool/place.js";
import { forgetStickyAccountsForTests, stickyAccountOf } from "./harness-pool/sticky.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { scopedResponsesSession } from "./protocol-proxy-responses-wire.js";
import { pinKey, pinnedProfileFor } from "./protocol-proxy-session-pin.js";

// The Responses forward on a provider's accounts, end to end through the real handler: the shared account walk and
// loop, the real selector and the real resting mark, with the model resolution, the credential bytes, the caller's
// key, the routing rule and the session record doubled and `fetch` scripted per account. The provider is a made-up one
// ("acme"), since the gateway knows none; its reading of a usage limit is doubled with a header and an error code of
// the test's own (OpenAI's own is pinned in extensions/openai/account-limit.test.ts). Each case is one rule.

const HOUR = 60 * 60 * 1000;
const world = vi.hoisted(() => ({
  store: undefined as unknown as AuthProfileStore,
  caller: undefined as undefined | Record<string, unknown>,
  onLimit: "fallover" as "fallover" | "wait",
  waiting: [] as Array<{ sessionKey: string; until: number }>,
  resolve: (() => undefined) as (requested?: string) => unknown,
  forward: undefined as unknown,
  usage: [] as Array<Record<string, unknown>>,
  cancelled: 0,
}));

vi.mock("./protocol-proxy-inference.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol-proxy-inference.js")>()),
  resolveProtocolProxyModel: async (params: { requested?: string }) => world.resolve(params.requested),
}));
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderResponsesForward: () => world.forward,
  readProviderAccountLimitWithPlugin: (params: {
    context: { status: number; headers: Headers; body: string; now: number };
  }) => {
    const { status, headers, body } = params.context;
    const window = headers.get("x-test-limit-window");
    if (status === 429 && window) {
      return { kind: "account", until: Number(headers.get("x-test-limit-reset")), reason: window };
    }
    try {
      const error = (JSON.parse(body) as { error?: { code?: string; resets_at_ms?: number } }).error;
      return error?.code === "test_usage_limit"
        ? { kind: "account", until: Number(error.resets_at_ms), reason: "5h-limit" }
        : undefined;
    } catch {
      return undefined;
    }
  },
}));
vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/auth-profiles.js", () => ({ ensureAuthProfileStore: () => world.store }));
vi.mock("../agents/model-auth.js", () => ({
  resolveApiKeyForProvider: async (params: { profileId?: string }) => {
    if (!params.profileId) {
      throw new Error("no account named");
    }
    return { apiKey: `key-${params.profileId}`, profileId: params.profileId, mode: "api-key" }; // secret-scan-ok: test fixture
  },
}));
vi.mock("./harness-pool/caller.js", () => ({ resolveHarnessCaller: () => world.caller }));
// The harness's own list holds every account of the store, in the store's order for the provider, each with the
// operator's yes (the list's rules are `harness-pool/list.test.ts`'s, and the strict endpoint's pool test runs them
// end to end).
vi.mock("./harness-pool/list-store.js", () => ({
  pluginFamilyReader: () => () => [],
  readHarnessPoolRecordStrict: () => ({ status: "absent" as const }),
  readHarnessPoolList: () =>
    Object.entries(world.store.profiles)
      .toSorted(([a], [b]) => {
        const order = world.store.order?.acme ?? [];
        return (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99);
      })
      .map(([profileId, credential]) => ({
        profileId,
        provider: credential.provider,
        phrase: "pay_per_use",
        canBill: true,
        family: false,
        yes: { at: 0, via: "page", phrase: "pay_per_use" },
      })),
}));
vi.mock("./harness-pool/limit-option.js", () => ({ readHarnessOnLimit: () => world.onLimit }));
vi.mock("./harness-pool/waiting.js", () => ({
  recordSessionWaiting: async (params: { sessionKey: string; limit: { until: number } }) => {
    world.waiting.push({ sessionKey: params.sessionKey, until: params.limit.until });
  },
  clearSessionWaiting: async () => {},
}));
vi.mock("./usage-db/store.js", () => ({
  recordUsageEvent: (event: Record<string, unknown>) => world.usage.push(event),
}));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: () => {} }));

const KEY = { id: "ak_seat", name: "seat" };

function acmeRow(profileId?: string): ProtocolProxyModel {
  const model = {
    id: "acme-large",
    name: "acme-large",
    provider: "acme",
    api: "openai-responses",
    baseUrl: "https://acme.example/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens: 128_000,
  } as Model<Api>;
  return { id: "acme/acme-large", model, apiKey: "key-resolved", ...(profileId ? { profileId } : {}), stream: vi.fn() }; // secret-scan-ok: test fixture
}

const ACME: ProviderResponsesForward = {
  forwards: ({ model }) => model.provider === "acme",
  upstreamUrl: (model) => `${model.baseUrl}/responses`,
};

function key(name: string) {
  return { type: "api_key", provider: "acme", key: `secret-${name}` }; // secret-scan-ok: test fixture
}

function makeStore(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: { "acme-a": key("a"), "acme-b": key("b") },
    order: { acme: ["acme-a", "acme-b"] },
    ...over,
  } as AuthProfileStore;
}

const sse = (events: Array<{ type: string } & Record<string, unknown>>) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const CREATED = { type: "response.created", response: { id: "resp_1", status: "in_progress" } };
const COMPLETED = {
  type: "response.completed",
  response: { id: "resp_1", status: "completed", usage: { input_tokens: 5, output_tokens: 2 } },
};

type Reply = () => Response;

function answered(by: string): Reply {
  return () =>
    new Response(sse([CREATED, { type: "response.output_text.delta", delta: `from ${by}` }, COMPLETED]), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
}

/** A usage-limit refusal that states its window and when it resets, in the test provider's own headers. */
function planLimit(resetsInMs: number): Reply {
  return () =>
    new Response(JSON.stringify({ error: { message: "limit", type: "rate_limit_error" } }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "x-test-limit-window": "5h-limit",
        "x-test-limit-reset": String(Date.now() + resetsInMs),
      },
    });
}

/**
 * A stream the upstream fails before its first output, with an error that is (or is not) a usage limit. `open` holds
 * the connection open after the failure, as one can be: then closing it is the endpoint's to do.
 */
function failsAtOnce(code: string, open = false): Reply {
  return () => {
    const error = { code, message: "no", resets_at_ms: Date.now() + 3 * HOUR };
    const failed = { type: "response.failed", response: { id: "resp_1", status: "failed", error } };
    const bytes = new TextEncoder().encode(sse([CREATED, failed]));
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(bytes);
        if (!open) {
          controller.close();
        }
      },
      cancel: () => {
        world.cancelled += 1;
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

/** Each upstream call answered by the reply for the account its credential names. */
function stubUpstream(byAccount: Record<string, Reply>): { accounts: string[] } {
  const accounts: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const authorization = new Headers(init.headers).get("authorization") ?? "";
    const account = authorization.replace("Bearer key-", "");
    accounts.push(account);
    return (byAccount[account] ?? answered(account))();
  });
  return { accounts };
}

const REQUEST = { model: "acme/acme-large", input: "hi", stream: true, prompt_cache_key: "session-1" };

/** A later turn of a session: it sends back the reasoning its account produced. */
const LATER_TURN = {
  ...REQUEST,
  input: [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "go on" }] },
  ],
};

function makeReq(body: Record<string, unknown> = REQUEST): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

type FakeRes = ServerResponse & { headerMap: Map<string, unknown>; text: () => string; settled: Promise<void> };

function makeRes(): FakeRes {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, unknown>();
  let headersSent = false;
  let finished!: () => void;
  const settled = new Promise<void>((resolve) => (finished = resolve));
  const res = new Writable({
    write(chunk, _encoding, callback) {
      headersSent = true;
      chunks.push(Buffer.from(chunk));
      callback();
    },
  }) as unknown as FakeRes;
  res.once("finish", finished);
  res.statusCode = 200;
  res.settled = settled;
  res.headerMap = headerMap;
  res.setHeader = ((name: string, value: unknown) => {
    headerMap.set(name.toLowerCase(), value);
    return res;
  }) as never;
  res.getHeader = (name: string) => headerMap.get(name.toLowerCase()) as never;
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.text = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

async function call(body?: Record<string, unknown>): Promise<FakeRes> {
  const { handleProtocolProxyResponsesRequest } = await import("./protocol-proxy-openai.js");
  const res = makeRes();
  await handleProtocolProxyResponsesRequest(makeReq(body), res, { apiKey: KEY });
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

let directory = "";

beforeEach(() => {
  vi.unstubAllGlobals();
  forgetStickyAccountsForTests();
  directory = mkdtempSync(join(tmpdir(), "responses-pool-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  usageTesting.setDepsForTest({ updateAuthProfileStoreWithLock: async () => null });
  // No usage meter to read: a limit with no stated window goes to the burst rule alone.
  setAccountUsageProviderForTests(() => null);
  resetRateLimitLogForTests();
  resetCooldownCoordinatorForTests();
  world.store = makeStore();
  world.caller = { keyId: KEY.id, sessionKey: "agent:codex:acp:codex-1", harness: "codex" };
  // The walk is this file's subject, not where a session starts: no placer (`harness-pool/place.ts`).
  setHarnessPlacerForTests(() => undefined);
  world.onLimit = "fallover";
  world.waiting = [];
  world.usage = [];
  world.cancelled = 0;
  world.resolve = () => acmeRow("acme-a");
  world.forward = ACME;
});

afterEach(() => {
  setHarnessPlacerForTests(undefined);
  vi.unstubAllGlobals();
  resetHarnessSessionKeysForTests();
  usageTesting.setDepsForTest(null);
  setAccountUsageProviderForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("the Responses forward on a harness's pool", () => {
  it("says which accounts can't serve, and how to change it, when it can try none, and not to somebody from outside", async () => {
    world.store = makeStore({ operatorDisabled: { "acme-a": { setAt: 1 }, "acme-b": { setAt: 1 } } });
    const sent = stubUpstream({});
    const outside = await call();
    expect(outside.statusCode).toBe(404);
    expect(outside.text()).toContain("This chat can't be answered right now. Please contact the person who runs it.");
    const release = holdHarnessTurnOrigin({
      sessionKey: "agent:codex:acp:codex-1",
      runId: "run-own",
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
      useContext: { unattended: false, outside: false },
    });
    try {
      const own = await call();
      expect(own.statusCode).toBe(404);
      expect(own.text()).toContain(
        "No account in this harness's list can serve acme models now. Ask your main assistant to add one that can, or choose another model.",
      );
    } finally {
      release();
    }
    expect(sent.accounts).toEqual([]);
  });

  it("serves a harness's key its session's model for a model the endpoint does not serve, and only a harness's", async () => {
    // The safety net (roll 120): a harness naming a model the endpoint does not serve is served the model its session
    // was started on, and the call log names the model served.
    holdHarnessSessionKey({
      keyId: KEY.id,
      sessionKey: "agent:codex:acp:codex-1",
      harness: "codex",
      access: { token: "ek_fixture", endpoints: {}, models: { main: "acme-large", provider: "acme", served: [] } }, // secret-scan-ok: test fixture
    });
    world.resolve = (requested) => (requested === "acme/acme-large" ? acmeRow("acme-a") : undefined);
    stubUpstream({});

    const res = await call({ ...REQUEST, model: "acme/not-served" });
    expect(res.statusCode).toBe(200);
    expect(world.usage).toEqual([expect.objectContaining({ model: "acme/acme-large", outcome: "ok" })]);

    // Never onto another provider than the one asked for: the pool was opened for that one.
    const elsewhere = await call({ ...REQUEST, model: "other/not-served" });
    expect(elsewhere.statusCode).toBe(404);

    world.caller = undefined;
    const plain = await call({ ...REQUEST, model: "acme/not-served" });
    expect(plain.statusCode).toBe(404);
  });

  it("rests an account at its stated limit and serves the call from the next, with nothing of the refusal relayed", async () => {
    const upstream = stubUpstream({ "acme-a": planLimit(3 * HOUR) });
    const before = Date.now();

    const res = await call();

    expect(upstream.accounts).toEqual(["acme-a", "acme-b"]);
    expect(res.statusCode).toBe(200);
    expect(res.text()).toContain("from acme-b");
    expect(res.text()).not.toContain("limit");
    const stats = world.store.usageStats?.["acme-a"];
    expect(stats?.usageCooldownReason).toBe("5h-limit");
    expect(stats?.usageCooldownUntil).toBeGreaterThan(before + 3 * HOUR - 5_000);
    expect(world.usage).toEqual([expect.objectContaining({ outcome: "ok" })]);
  });

  it("answers 429 with Retry-After in OpenAI's error shape, never a 502, when every account is resting", async () => {
    stubUpstream({ "acme-a": planLimit(2 * HOUR), "acme-b": planLimit(4 * HOUR) });

    const res = await call();

    expect(res.statusCode).toBe(429);
    const retryAfter = Number(res.headerMap.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(2 * 3600 - 10);
    expect(retryAfter).toBeLessThanOrEqual(2 * 3600);
    const body = JSON.parse(res.text()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.message).not.toContain("acme-a");
    expect(world.waiting).toEqual([expect.objectContaining({ sessionKey: "agent:codex:acp:codex-1" })]);

    // The next call is answered from the rests the pool now holds, without calling an account.
    const again = stubUpstream({});
    expect((await call()).statusCode).toBe(429);
    expect(again.accounts).toEqual([]);
  });

  it("moves a stream the upstream fails at a limit before its first output to the next account", async () => {
    const upstream = stubUpstream({ "acme-a": failsAtOnce("test_usage_limit", true) });

    const res = await call();

    expect(upstream.accounts).toEqual(["acme-a", "acme-b"]);
    expect(res.statusCode).toBe(200);
    expect(res.text()).toContain("from acme-b");
    expect(res.text()).not.toContain("response.failed");
    expect(world.store.usageStats?.["acme-a"]?.usageCooldownReason).toBe("5h-limit");
    // The refused stream is closed, not left for the upstream to time out.
    expect(world.cancelled).toBe(1);
  });

  it("relays a stream that fails before its first output for anything that is not a limit, as the upstream sent it", async () => {
    const upstream = stubUpstream({ "acme-a": failsAtOnce("server_error") });

    const res = await call();

    expect(upstream.accounts).toEqual(["acme-a"]);
    expect(res.statusCode).toBe(200);
    expect(res.text()).toContain("response.failed");
    expect(world.usage).toEqual([expect.objectContaining({ outcome: "error" })]);
  });

  it("keeps a harness's key on the account it is on, whatever the order and the session pin say", async () => {
    const upstream = stubUpstream({});
    world.store = makeStore({ order: { acme: ["acme-b", "acme-a"] } });
    world.resolve = () => acmeRow("acme-b");
    await call();
    // The order moves, and the model's resolution names the other account: the key stays where it is.
    world.store.order = { acme: ["acme-a", "acme-b"] };
    world.resolve = () => acmeRow("acme-a");
    await call();

    expect(upstream.accounts).toEqual(["acme-b", "acme-b"]);
  });

  it("waits on its own account at a limit when the harness's rule says wait", async () => {
    world.onLimit = "wait";
    stubUpstream({});
    await call();
    const upstream = stubUpstream({ "acme-a": planLimit(3 * HOUR) });

    const res = await call();

    expect(upstream.accounts).toEqual(["acme-a"]);
    expect(res.statusCode).toBe(429);
    expect(Number(res.headerMap.get("retry-after"))).toBeGreaterThan(3 * 3600 - 10);
  });
});

describe("the Responses forward on a harness's pool, its answers and its memory", () => {
  it("words the pool's limit as the provider says it, when the provider gives words for it", async () => {
    const worded: ProviderResponsesForward = {
      ...ACME,
      limitAnswer: ({ message, until }) => ({ error: { type: "acme_window_spent", message, back_at: until } }),
    };
    world.forward = worded;
    stubUpstream({ "acme-a": planLimit(2 * HOUR), "acme-b": planLimit(2 * HOUR) });

    const res = await call();

    expect(res.statusCode).toBe(429);
    expect(Number(res.headerMap.get("retry-after"))).toBeGreaterThan(2 * 3600 - 10);
    expect((JSON.parse(res.text()) as { error: { type: string } }).error.type).toBe("acme_window_spent");
  });

  it("keeps the account through the pool and never through the session pin", async () => {
    stubUpstream({});

    await call();

    expect(stickyAccountOf(KEY.id, "acme")).toBe("acme-a");
    expect(pinnedProfileFor(pinKey("acme", scopedResponsesSession(REQUEST, KEY)))).toBeUndefined();
  });

  it("serves a harness's key from no account outside its own list, though the model resolved to one", async () => {
    world.store = makeStore({ profiles: {}, order: {} });
    world.resolve = () => acmeRow("acme-elsewhere");
    const upstream = stubUpstream({});

    const res = await call();

    expect(upstream.accounts).toEqual([]);
    expect(res.statusCode).not.toBe(200);
    expect(stickyAccountOf(KEY.id, "acme")).toBeUndefined();
  });
});

describe("the Responses forward for any other key", () => {
  it("serves from the account the model resolved to when the walk has none to hand out", async () => {
    world.caller = undefined;
    world.store = makeStore({ profiles: {}, order: {} });
    world.resolve = () => acmeRow("acme-elsewhere");
    const upstream = stubUpstream({});

    const res = await call();

    expect(upstream.accounts).toEqual(["resolved"]);
    expect(res.statusCode).toBe(200);
  });

  it("serves from the account the model resolved to, and walks on when it is refused for a reason another may not share", async () => {
    world.caller = undefined;
    world.resolve = () => acmeRow("acme-b");
    const upstream = stubUpstream({
      "acme-b": () =>
        new Response(JSON.stringify({ error: { message: "invalid api key", type: "invalid_request_error" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });

    const res = await call();

    expect(upstream.accounts).toEqual(["acme-b", "acme-a"]);
    expect(res.statusCode).toBe(200);
    expect(res.text()).toContain("from acme-a");
  });

  it("rests an account only on a window its provider stated, and relays a throttle as the upstream sent it", async () => {
    world.caller = undefined;
    const throttle: Reply = () =>
      new Response(JSON.stringify({ error: { message: "Rate limited", type: "rate_limit_error" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "2" },
      });
    stubUpstream({ "acme-a": throttle, "acme-b": throttle });

    const res = await call();

    expect(res.statusCode).toBe(429);
    expect(res.headerMap.get("retry-after")).toBe("2");
    expect(world.store.usageStats?.["acme-a"]?.usageCooldownUntil).toBeUndefined();
  });

  it("pins the session to the account that served it after the walk", async () => {
    world.caller = undefined;
    stubUpstream({
      "acme-a": () =>
        new Response(JSON.stringify({ error: { message: "invalid api key", type: "invalid_request_error" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });

    await call();

    expect(pinnedProfileFor(pinKey("acme", scopedResponsesSession(REQUEST, KEY)))).toBe("acme-b");
  });

  it("keeps a later turn, whose reasoning its account produced, on that account through a passing throttle", async () => {
    world.caller = undefined;
    const upstream = stubUpstream({
      "acme-a": () =>
        new Response(JSON.stringify({ error: { message: "Rate limited", type: "rate_limit_error" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "2" },
        }),
    });

    const res = await call(LATER_TURN);

    expect(upstream.accounts).toEqual(["acme-a"]);
    expect(res.statusCode).toBe(429);
  });
});
