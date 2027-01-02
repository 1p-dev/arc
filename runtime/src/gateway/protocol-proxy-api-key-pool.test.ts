import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setOperatorDisable } from "../agents/auth-profiles/operator-disable.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/providers.runtime.js")>()),
  resolvePluginProviders: () => [],
}));
import { holdHarnessTurnOrigin } from "../acp/control-plane/harness-turn-origin.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../agents/auth-profiles/types.js";
import {
  type AdapterConnectionHealth,
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  UNREADABLE_ACCOUNT_POOL_ID,
  deleteAccountPool,
  writeAccountPool,
} from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { insertSeatKeyRow } from "../seat-keys/store.js";
import { createApiKey } from "./api-keys-store.js";
import { POOL_CHAT_OFF_NOTICE } from "./harness-pool/answer.js";
import { resolveApiKeyPolicy, resolveProxyCallerPolicy } from "./harness-pool/api-key-policy.js";
import { openHarnessPool } from "./harness-pool/pool.js";
import { servedFromHarnessList } from "./harness-pool/translated.js";
import { createAccountWalk } from "./protocol-proxy-account-walk.js";
import {
  handleProtocolProxyAnthropicForwardRequest,
  resolveStrictAnthropicModel,
} from "./protocol-proxy-anthropic-strict.js";
import {
  handleProtocolProxyAnthropicMessagesRequest,
  handleProtocolProxyAnthropicModelsRequest,
} from "./protocol-proxy-anthropic.js";
import { protocolProxyEndpointById } from "./protocol-proxy-endpoints.js";
import { listProtocolProxyModels, resolveProtocolProxyModel } from "./protocol-proxy-inference.js";
import {
  handleProtocolProxyChatRequest,
  handleProtocolProxyModelsRequest,
  handleProtocolProxyResponsesRequest,
} from "./protocol-proxy-openai.js";
import { forwardResponsesToOpenAi } from "./protocol-proxy-responses-forward.js";
import { createIdleAbortScope } from "./protocol-proxy-shared.js";
import { createStreamWriter } from "./protocol-proxy-stream-writer.js";

const DEFAULT_ANTHROPIC = "anthropic:a1";
const POOL_ANTHROPIC = "anthropic:a2";
const DEFAULT_OPENAI = "openai:oa1";
const ROUTER_CONN = "cliproxy:default";
const ROUTER_A1 = "anthropic:via:cliproxy:a1";
const ROUTER_A2 = "anthropic:via:cliproxy:a2";
const ROUTER_UNPLACED = "anthropic:via:cliproxy:a10";
const HAIKU_ID = "claude-haiku-5-5";
const SONNET_ID = "claude-sonnet-5-6";
const OPENAI_MODEL_ID = "gpt-6-luna";

const CLIPROXY_CFG = {
  models: {
    providers: {
      cliproxy: { baseUrl: "http://127.0.0.1:8317", models: [] },
    },
  },
} as never;

const STRICT_ANTHROPIC_ENDPOINT = protocolProxyEndpointById("anthropic");
const TRANSLATING_ANTHROPIC_ENDPOINT = protocolProxyEndpointById("anthropic-any");

function makeReq(method: string, url: string, body?: unknown): IncomingMessage {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = url;
  req.headers = { "content-type": "application/json" };
  if (body !== undefined) {
    req.push(typeof body === "string" ? body : JSON.stringify(body));
  }
  req.complete = true;
  req.push(null);
  return req;
}

function makeRes(): {
  res: ServerResponse;
  status: () => number;
  json: () => Record<string, unknown>;
} {
  let raw = "";
  const headers = new Map<string, string | string[]>();
  const stub = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), value);
      return stub;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    write(chunk: string | Uint8Array) {
      raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    },
    end(chunk?: string | Uint8Array) {
      if (chunk !== undefined) {
        raw += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      }
      stub.headersSent = true;
      stub.writableEnded = true;
      return stub;
    },
    on() {
      return stub;
    },
    once() {
      return stub;
    },
    off() {
      return stub;
    },
    removeListener() {
      return stub;
    },
    destroy() {
      stub.destroyed = true;
      return stub;
    },
  };
  const res = stub as unknown as ServerResponse;
  return {
    res,
    status: () => res.statusCode,
    json: () => JSON.parse(raw) as Record<string, unknown>,
  };
}

function makeVirtualCopy(prefix: string): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: `router-key-${prefix}`, // secret-scan-ok -- test fixture
    accountKind: "subscription",
    servedModels: [HAIKU_ID, SONNET_ID],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: ROUTER_CONN,
      prefix,
      ref: prefix,
      label: "CLIProxyAPI",
    },
  };
}

function registerCliproxyAdapter(health: AdapterConnectionHealth = { healthy: true }): void {
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: (conn, via, req) => ({
      baseUrl: conn.baseUrl || "http://127.0.0.1:8317",
      api: "anthropic-messages",
      token: conn.clientToken || `tok-${via.prefix}`, // secret-scan-ok -- test fixture
      wireModelId: `${via.prefix}/${req.modelId}`,
      headers: { "x-test-profile": via.ref },
    }),
    fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Claude", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "err",
      trace: { connectionProfileId: ROUTER_CONN },
    }),
    connectionHealth: () => health,
  });
}

let tempDir = "";
let agentDir = "";
let prevStateDir: string | undefined;
let prevSingleStore: string | undefined;
let prevAnthropicKey: string | undefined;
let prevOpenAiKey: string | undefined;

function writeAuthStore(store: AuthProfileStore): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "auth-profiles.json"), JSON.stringify(store, null, 2));
  clearRuntimeAuthProfileStoreSnapshots();
}

function seedDirectStore(extra?: Partial<AuthProfileStore>): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [DEFAULT_ANTHROPIC]: {
        type: "api_key",
        provider: "anthropic",
        key: "sk-ant-default-a1-fixture", // secret-scan-ok -- test fixture
      },
      [POOL_ANTHROPIC]: {
        type: "api_key",
        provider: "anthropic",
        key: "sk-ant-pool-a2-fixture", // secret-scan-ok -- test fixture
      },
      [DEFAULT_OPENAI]: {
        type: "api_key",
        provider: "openai",
        key: "sk-openai-default-oa1-fixture", // secret-scan-ok -- test fixture
      },
    },
    accountPlace: {
      [DEFAULT_ANTHROPIC]: "routable",
      [POOL_ANTHROPIC]: "routable",
      [DEFAULT_OPENAI]: "routable",
    },
    ...extra,
  };
  writeAuthStore(store);
  return store;
}

function seedRouterStore(extra?: Partial<AuthProfileStore>): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [ROUTER_CONN]: {
        type: "api_key",
        provider: "cliproxy",
        key: "router-conn-fixture", // secret-scan-ok -- test fixture
      },
      [ROUTER_A1]: makeVirtualCopy("a1"),
      [ROUTER_A2]: makeVirtualCopy("a2"),
      [ROUTER_UNPLACED]: makeVirtualCopy("a10"),
    },
    accountPlace: {
      [ROUTER_A1]: "routable",
      [ROUTER_A2]: "routable",
      [ROUTER_UNPLACED]: "routable",
    },
    ...extra,
  };
  writeAuthStore(store);
  return store;
}

function seedPools(defaultOrder: string[], namedOrder: string[], disabledKinds?: { chat?: true }): void {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder: defaultOrder,
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "1p-only",
    name: "1p-only",
    isDefault: false,
    accountOrder: namedOrder,
    strategy: { kind: "inherit" },
    ...(disabledKinds ? { disabledKinds } : {}),
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "p1-apikey-pool-proxy-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  prevOpenAiKey = process.env.OPENAI_API_KEY;

  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  recheckAuthSingleStoreEnabled();

  agentDir = join(tempDir, "agents", "main", "agent");
  mkdirSync(agentDir, { recursive: true });

  setPlayerOneDbPathForTests(join(tempDir, "1p.db"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
  registerCliproxyAdapter();
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  setRoutingDbPathForTests(null);
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  if (prevSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
  }
  if (prevAnthropicKey === undefined) {
    delete process.env.ANTHROPIC_API_KEY;
  } else {
    process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
  }
  if (prevOpenAiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = prevOpenAiKey;
  }
  recheckAuthSingleStoreEnabled();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("API key pool binding and model allowlist policy", () => {
  it("fails closed when the real api_keys or routing.db read faults (never falling open to Default Pool)", async () => {
    seedDirectStore();
    seedPools([DEFAULT_ANTHROPIC, DEFAULT_OPENAI], [POOL_ANTHROPIC]);
    const bound = createApiKey({ name: "fold", poolId: "1p-only" }).record;

    // 1. Real routing.db read failure (corrupt / unreadable DB handle): `readAccountPool` returns undefined and
    //    `isRoutingStoreAvailable()` is false -> must report `status: "unreadable"` and 503 (never "missing" or Default).
    const corruptRoutingPath = join(tempDir, "corrupt-routing.db");
    writeFileSync(corruptRoutingPath, "not-a-sqlite-database");
    setRoutingDbPathForTests(corruptRoutingPath);

    expect(resolveApiKeyPolicy(bound.id)).toEqual({
      ok: true,
      isHarness: false,
      pool: { bound: true, status: "unreadable", poolId: "1p-only" },
      allowedModels: null,
    });
    const unreadableModels = makeRes();
    await handleProtocolProxyModelsRequest(unreadableModels.res, { apiKey: { id: bound.id } });
    expect(unreadableModels.status()).toBe(503);
    expect((unreadableModels.json().error as { type: string }).type).toBe("overloaded_error");

    const unreadableChat = makeRes();
    await handleProtocolProxyChatRequest(
      makeReq("POST", "/proxy/openai/v1/chat/completions", {
        model: `anthropic/${HAIKU_ID}`,
        messages: [{ role: "user", content: "hi" }],
      }),
      unreadableChat.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(unreadableChat.status()).toBe(503);
    expect((unreadableChat.json().error as { message: string }).message).toContain("temporarily unavailable");

    // Restore healthy routing.db before probing real api_keys read fault.
    setRoutingDbPathForTests(join(tempDir, "routing.db"));

    // 2. Real api_keys SQLite read error (rename pool_id column so SELECT throws): MUST fail closed across policy,
    //    openHarnessPool, /models, and all inference handlers — NEVER falling open to Default Pool a1.
    const db = getPlayerOneDb();
    db.exec(`ALTER TABLE api_keys RENAME COLUMN pool_id TO broken_pool_id`);

    expect(resolveApiKeyPolicy(bound.id)).toEqual({ ok: false, reason: "unreadable" });
    const policyOnFault = resolveProxyCallerPolicy({ apiKeyId: bound.id, cfg: undefined });
    expect(policyOnFault.unreadable).toBe(true);
    expect(policyOnFault.poolId).toBe(UNREADABLE_ACCOUNT_POOL_ID);

    const poolOnFault = openHarnessPool({ apiKeyId: bound.id, provider: "anthropic" });
    expect(poolOnFault.walkOptions.poolId).toBe(UNREADABLE_ACCOUNT_POOL_ID);
    expect(poolOnFault.walkOptions.listed).toEqual([]);

    const faultModels = makeRes();
    await handleProtocolProxyModelsRequest(faultModels.res, { apiKey: { id: bound.id } });
    expect(faultModels.status()).toBe(503);

    const faultStrict = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(
      makeReq("POST", "/proxy/anthropic/v1/messages", {
        model: HAIKU_ID,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
      faultStrict.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(faultStrict.status()).toBe(503);
    expect((faultStrict.json().error as { type: string }).type).toBe("overloaded_error");
  });

  it("keeps unbound keys on Default Pool while confining a pool-bound key strictly to its pool", async () => {
    seedDirectStore();
    seedPools([DEFAULT_ANTHROPIC, DEFAULT_OPENAI], [POOL_ANTHROPIC]);

    const unbound = createApiKey({ name: "unbound" }).record;
    const bound = createApiKey({ name: "fold-1p", poolId: "1p-only" }).record;
    const defaultBound = createApiKey({ name: "default-explicit", poolId: "default" }).record;

    // Sanity check: unbound key resolves Default Pool (a1) and sees OpenAI models too.
    const unboundPolicy = resolveProxyCallerPolicy({ apiKeyId: unbound.id, cfg: undefined });
    expect(unboundPolicy.poolId).toBeUndefined();
    const unboundResolved = await resolveProtocolProxyModel({
      requested: `anthropic/${HAIKU_ID}`,
      caller: { harness: false },
    });
    expect(unboundResolved?.profileId).toBe(DEFAULT_ANTHROPIC);

    // Explicit "default" pool key resolves Default Pool (a1), never 1p-only (a2).
    const defaultPool = openHarnessPool({ apiKeyId: defaultBound.id, provider: "anthropic" });
    expect(defaultPool.walkOptions.poolId).toBe("default");
    expect(defaultPool.walkOptions.listed).toEqual([DEFAULT_ANTHROPIC]);

    // Pool-bound key ("1p-only") resolves ONLY a2 and never sees OpenAI (which lives only in Default Pool).
    const boundPool = openHarnessPool({ apiKeyId: bound.id, provider: "anthropic" });
    expect(boundPool.walkOptions.poolId).toBe("1p-only");
    expect(boundPool.walkOptions.listed).toEqual([POOL_ANTHROPIC]);

    const boundAnthropic = await resolveProtocolProxyModel({
      requested: `anthropic/${HAIKU_ID}`,
      caller: { harness: false, poolId: "1p-only" },
    });
    expect(boundAnthropic?.profileId).toBe(POOL_ANTHROPIC);

    const boundOpenAiRes = makeRes();
    await handleProtocolProxyModelsRequest(boundOpenAiRes.res, { apiKey: { id: bound.id } });
    expect(boundOpenAiRes.status()).toBe(200);
    const listedIds = (boundOpenAiRes.json().data as Array<{ id: string }>).map((row) => row.id);
    expect(listedIds).toContain(`anthropic/${HAIKU_ID}`);
    expect(listedIds.some((id) => id.startsWith("openai/"))).toBe(false);

    // Calling an OpenAI model (only in Default Pool) with the 1p-only key is refused (never falls through to Default).
    const chatRes = makeRes();
    await handleProtocolProxyChatRequest(
      makeReq("POST", "/proxy/openai/v1/chat/completions", {
        model: `openai/${OPENAI_MODEL_ID}`,
        messages: [{ role: "user", content: "hi" }],
      }),
      chatRes.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(chatRes.status()).toBe(404);
  });

  it("refuses accounts outside its bound pool (including Default Pool and same-router siblings) when its pool account cools", async () => {
    const now = Date.now();
    // Same-router setup: a1 in Default Pool, a2 in 1p-only (cooled for HAIKU_ID), a10 unplaced.
    const store = seedRouterStore({
      usageStats: {
        [ROUTER_A2]: {
          modelCooldowns: {
            [HAIKU_ID]: { until: now + 3_600_000, reason: "rate_limit" },
          },
        },
      },
    });
    seedPools([ROUTER_A1], [ROUTER_A2]);
    // Also set an env key to verify bound pool never falls through to ambient environment keys.
    process.env.ANTHROPIC_API_KEY = "sk-ant-env-should-never-serve"; // secret-scan-ok -- test fixture

    const unbound = createApiKey({ name: "unbound-router" }).record;
    const bound = createApiKey({ name: "fold-router", poolId: "1p-only" }).record;

    // Non-vacuity sanity check: Default Pool copy a1 IS routable for an unbound key.
    const unboundWalk = createAccountWalk({
      provider: "anthropic",
      model: { provider: "anthropic", api: "anthropic-messages" },
      modelId: HAIKU_ID,
      cfg: CLIPROXY_CFG,
      store,
      agentDir,
      now: () => now,
      ...openHarnessPool({ apiKeyId: unbound.id, provider: "anthropic", store: () => store }).walkOptions,
    });
    const unboundAttempt = await unboundWalk.next();
    expect(unboundAttempt?.profileId).toBe(ROUTER_A1);

    // Pool-bound key ("1p-only"): a2 is cooled for HAIKU_ID -> walk MUST return undefined (NEVER a1, a10, or env key!).
    const boundPool = openHarnessPool({ apiKeyId: bound.id, provider: "anthropic", store: () => store });
    expect(boundPool.walkOptions.poolId).toBe("1p-only");
    expect(boundPool.walkOptions.listed).toEqual([ROUTER_A2]);

    const boundWalk = createAccountWalk({
      provider: "anthropic",
      model: { provider: "anthropic", api: "anthropic-messages" },
      modelId: HAIKU_ID,
      cfg: CLIPROXY_CFG,
      store,
      agentDir,
      now: () => now,
      ...boundPool.walkOptions,
    });
    const boundAttempt = await boundWalk.next();
    expect(boundAttempt).toBeUndefined();

    // Translated path (`servedFromHarnessList`) throws 503 for the API key's bound pool (never falls back to a1).
    const dummyResolved = {
      id: `anthropic/${HAIKU_ID}`,
      model: {
        id: HAIKU_ID,
        name: HAIKU_ID,
        api: "anthropic-messages" as const,
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        reasoning: false,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4096,
      },
      apiKey: "router-key-a1", // secret-scan-ok -- test fixture
      profileId: ROUTER_A1,
      stream: (() => {
        throw new Error("should not stream");
      }) as never,
    };
    await expect(
      servedFromHarnessList({
        resolved: dummyResolved,
        apiKeyId: bound.id,
        pool: boundPool,
      }),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("API key's bound pool"),
    });

    // Forwarded Responses path (`forwardResponsesToOpenAi`) must NEVER fall back to `onlyAccount` when a pool is bound.
    const fwdReq = makeReq("POST", "/proxy/openai/v1/responses", { model: `anthropic/${HAIKU_ID}`, input: "hi" });
    const fwdRes = makeRes();
    const abort = createIdleAbortScope(fwdReq, fwdRes.res, { initialMs: 5_000 });
    const out = createStreamWriter(fwdRes.res, { ms: 5_000, arm: abort.arm });
    const prevFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error("fetch must not be called when pool walk yields no account");
    }) as unknown as typeof fetch;
    try {
      await expect(
        forwardResponsesToOpenAi({
          req: fwdReq,
          res: fwdRes.res,
          body: { model: `anthropic/${HAIKU_ID}`, input: "hi" },
          resolved: dummyResolved,
          forward: {
            forwards: () => true,
            upstreamUrl: () => "https://api.anthropic.com/v1/responses",
            buildHeaders: () => ({}),
          } as never,
          callingKey: { id: bound.id, name: bound.name },
          pool: {
            ...boundPool,
            // Even if `listed` were omitted, `poolId` alone must block `onlyAccount` fallback!
            walkOptions: { probeStatedRest: false, poolId: "deleted-pool" },
          },
          abort,
          out,
          startedAt: Date.now(),
          prompt: { messages: 1, chars: 2, images: 0, hash: "00" } as never,
          onRecorded: () => {},
        }),
      ).rejects.toMatchObject({
        status: 503,
        message: "No account in this API key's bound pool can serve Anthropic models now.",
      });
      expect(fetchCalled).toBe(false);
    } finally {
      globalThis.fetch = prevFetch;
      abort.dispose();
    }
  });

  it("fails closed on every surface when a bound pool is deleted or disables chat", async () => {
    seedDirectStore();
    seedPools([DEFAULT_ANTHROPIC, DEFAULT_OPENAI], [POOL_ANTHROPIC]);
    const bound = createApiKey({ name: "fold-deleted", poolId: "1p-only" }).record;

    // 1. Delete the bound pool (Step 1 leaves api_keys.pool_id intact).
    deleteAccountPool("1p-only");

    // GET .../models on all three surfaces returns empty (never Default Pool).
    const openAiModels = makeRes();
    await handleProtocolProxyModelsRequest(openAiModels.res, { apiKey: { id: bound.id } });
    expect(openAiModels.status()).toBe(200);
    expect(openAiModels.json().data).toEqual([]);

    const anthropicStrictModels = makeRes();
    await handleProtocolProxyAnthropicModelsRequest(anthropicStrictModels.res, {
      endpoint: STRICT_ANTHROPIC_ENDPOINT,
      apiKey: { id: bound.id },
    });
    expect(anthropicStrictModels.status()).toBe(200);
    expect(anthropicStrictModels.json().data).toEqual([]);

    const anthropicAnyModels = makeRes();
    await handleProtocolProxyAnthropicModelsRequest(anthropicAnyModels.res, {
      endpoint: TRANSLATING_ANTHROPIC_ENDPOINT,
      apiKey: { id: bound.id },
    });
    expect(anthropicAnyModels.status()).toBe(200);
    expect(anthropicAnyModels.json().data).toEqual([]);

    // POST inference on all four routes fails closed with 503 (never Default Pool).
    const chatRes = makeRes();
    await handleProtocolProxyChatRequest(
      makeReq("POST", "/proxy/openai/v1/chat/completions", {
        model: `anthropic/${HAIKU_ID}`,
        messages: [{ role: "user", content: "hi" }],
      }),
      chatRes.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(chatRes.status()).toBe(503);
    expect((chatRes.json().error as { type: string }).type).toBe("overloaded_error");

    const responsesRes = makeRes();
    await handleProtocolProxyResponsesRequest(
      makeReq("POST", "/proxy/openai/v1/responses", {
        model: `anthropic/${HAIKU_ID}`,
        input: "hi",
      }),
      responsesRes.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(responsesRes.status()).toBe(503);

    const anthropicAnyRes = makeRes();
    await handleProtocolProxyAnthropicMessagesRequest(
      makeReq("POST", "/proxy/anthropic-any/v1/messages", {
        model: `anthropic/${HAIKU_ID}`,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
      anthropicAnyRes.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(anthropicAnyRes.status()).toBe(503);

    const strictRes = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(
      makeReq("POST", "/proxy/anthropic/v1/messages", {
        model: HAIKU_ID,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
      strictRes.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(strictRes.status()).toBe(503);

    // 2. Recreate the pool with chat disabled -> still fails closed on every surface.
    seedPools([DEFAULT_ANTHROPIC], [POOL_ANTHROPIC], { chat: true });
    const disabledModels = makeRes();
    await handleProtocolProxyModelsRequest(disabledModels.res, { apiKey: { id: bound.id } });
    expect(disabledModels.status()).toBe(200);
    expect(disabledModels.json().data).toEqual([]);

    const disabledChat = makeRes();
    await handleProtocolProxyChatRequest(
      makeReq("POST", "/proxy/openai/v1/chat/completions", {
        model: `anthropic/${HAIKU_ID}`,
        messages: [{ role: "user", content: "hi" }],
      }),
      disabledChat.res,
      { apiKey: { id: bound.id, name: bound.name } },
    );
    expect(disabledChat.status()).toBe(503);

    // Direct listProtocolProxyModels with UNREADABLE_ACCOUNT_POOL_ID also fails closed with zero rows.
    const unreadableList = await listProtocolProxyModels(undefined, {
      harness: false,
      poolId: UNREADABLE_ACCOUNT_POOL_ID,
    });
    expect(unreadableList).toEqual([]);
  });

  it("enforces allowedModels across model listings and returns 403 permission_error on disallowed models", async () => {
    seedDirectStore();
    seedPools([DEFAULT_ANTHROPIC, DEFAULT_OPENAI], [POOL_ANTHROPIC]);

    const restricted = createApiKey({
      name: "haiku-only",
      poolId: "1p-only",
      allowedModels: [`anthropic/${HAIKU_ID}`],
    }).record;

    // 1. Model listings show ONLY the allowed model.
    const openAiModels = makeRes();
    await handleProtocolProxyModelsRequest(openAiModels.res, { apiKey: { id: restricted.id } });
    expect(openAiModels.status()).toBe(200);
    expect((openAiModels.json().data as Array<{ id: string }>).map((row) => row.id)).toEqual([`anthropic/${HAIKU_ID}`]);

    const anthropicAnyModels = makeRes();
    await handleProtocolProxyAnthropicModelsRequest(anthropicAnyModels.res, {
      endpoint: TRANSLATING_ANTHROPIC_ENDPOINT,
      apiKey: { id: restricted.id },
    });
    expect(anthropicAnyModels.status()).toBe(200);
    expect((anthropicAnyModels.json().data as Array<{ id: string }>).map((row) => row.id)).toEqual([
      `anthropic/${HAIKU_ID}`,
    ]);

    const strictModels = makeRes();
    await handleProtocolProxyAnthropicModelsRequest(strictModels.res, {
      endpoint: STRICT_ANTHROPIC_ENDPOINT,
      apiKey: { id: restricted.id },
    });
    expect(strictModels.status()).toBe(200);
    expect((strictModels.json().data as Array<{ id: string }>).map((row) => row.id)).toEqual([HAIKU_ID]);

    // 2. Allowed model resolves cleanly on strict Anthropic (bare and qualified).
    const allowedBare = await resolveStrictAnthropicModel({
      requested: HAIKU_ID,
      poolId: "1p-only",
      allowedModels: new Set([`anthropic/${HAIKU_ID}`]),
    });
    expect(allowedBare.resolved.id).toBe(`anthropic/${HAIKU_ID}`);
    expect(allowedBare.resolved.profileId).toBe(POOL_ANTHROPIC);

    // 3. Disallowed model returns 403 permission_error on ALL surfaces (qualified AND bare strict).
    const chatRes = makeRes();
    await handleProtocolProxyChatRequest(
      makeReq("POST", "/proxy/openai/v1/chat/completions", {
        model: `anthropic/${SONNET_ID}`,
        messages: [{ role: "user", content: "hi" }],
      }),
      chatRes.res,
      { apiKey: { id: restricted.id, name: restricted.name } },
    );
    expect(chatRes.status()).toBe(403);
    expect((chatRes.json().error as { type: string }).type).toBe("permission_error");

    const responsesRes = makeRes();
    await handleProtocolProxyResponsesRequest(
      makeReq("POST", "/proxy/openai/v1/responses", {
        model: `anthropic/${SONNET_ID}`,
        input: "hi",
      }),
      responsesRes.res,
      { apiKey: { id: restricted.id, name: restricted.name } },
    );
    expect(responsesRes.status()).toBe(403);
    expect((responsesRes.json().error as { type: string }).type).toBe("permission_error");

    const anthropicAnyRes = makeRes();
    await handleProtocolProxyAnthropicMessagesRequest(
      makeReq("POST", "/proxy/anthropic-any/v1/messages", {
        model: `anthropic/${SONNET_ID}`,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
      anthropicAnyRes.res,
      { apiKey: { id: restricted.id, name: restricted.name } },
    );
    expect(anthropicAnyRes.status()).toBe(403);
    expect((anthropicAnyRes.json().error as { type: string }).type).toBe("permission_error");

    const strictQualifiedRes = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(
      makeReq("POST", "/proxy/anthropic/v1/messages", {
        model: `anthropic/${SONNET_ID}`,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
      strictQualifiedRes.res,
      { apiKey: { id: restricted.id, name: restricted.name } },
    );
    expect(strictQualifiedRes.status()).toBe(403);
    expect((strictQualifiedRes.json().error as { type: string }).type).toBe("permission_error");

    const strictBareRes = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(
      makeReq("POST", "/proxy/anthropic/v1/messages", {
        model: SONNET_ID,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
      strictBareRes.res,
      { apiKey: { id: restricted.id, name: restricted.name } },
    );
    expect(strictBareRes.status()).toBe(403);
    expect((strictBareRes.json().error as { type: string }).type).toBe("permission_error");

    // 4. Corrupt non-array allowed_models_json in SQLite fails closed (lists nothing, refuses even HAIKU_ID with 403).
    const db = getPlayerOneDb();
    db.prepare(`UPDATE api_keys SET allowed_models_json = '{"corrupt":true}' WHERE id = ?`).run(restricted.id);

    const corruptModels = makeRes();
    await handleProtocolProxyModelsRequest(corruptModels.res, { apiKey: { id: restricted.id } });
    expect(corruptModels.status()).toBe(200);
    expect(corruptModels.json().data).toEqual([]);

    const corruptChat = makeRes();
    await handleProtocolProxyChatRequest(
      makeReq("POST", "/proxy/openai/v1/chat/completions", {
        model: `anthropic/${HAIKU_ID}`,
        messages: [{ role: "user", content: "hi" }],
      }),
      corruptChat.res,
      { apiKey: { id: restricted.id, name: restricted.name } },
    );
    expect(corruptChat.status()).toBe(403);
    expect((corruptChat.json().error as { type: string }).type).toBe("permission_error");
  });
});

describe("a harness session whose project's account pools can't be read", () => {
  it("is refused, and only the operator's own turn reads how to repair them", async () => {
    seedDirectStore();
    seedPools([DEFAULT_ANTHROPIC], [POOL_ANTHROPIC]);
    const sessionKey = "agent:main:acp:unread-pools";
    const project = createProject({ name: "Client work", allowedPools: ["1p-only"] });
    setSessionProjectId(sessionKey, project.id);
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = '{}' WHERE id = ?").run(project.id);
    const key = createApiKey({ name: "claude-seat" }).record;
    await insertSeatKeyRow({
      keyId: key.id,
      claimId: "claim_unread_pools",
      resource: "harness:claude",
      sessionKey,
      agentId: "main",
      projectId: project.id,
      vaultItemId: "",
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    });
    const refusal = async () => {
      const res = makeRes();
      await handleProtocolProxyModelsRequest(res.res, { apiKey: { id: key.id } });
      expect(res.status()).toBe(503);
      return (res.json().error as { message: string }).message;
    };

    expect(await refusal()).toBe("This chat can't be answered right now. Try again later.");
    const release = holdHarnessTurnOrigin({
      sessionKey,
      runId: "run-operator",
      origin: { origin: "operator", passedOn: false },
      useContext: { unattended: false, outside: false },
    });
    try {
      expect(await refusal()).toContain("choose its pools again under Account pools and save");
    } finally {
      release();
    }
  });
});

describe("virtual Anthropic identity headers follow the key's harness binding", () => {
  const CLAUDE_CODE_HEADERS = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "claude-code-20250219",
    "user-agent": "claude-cli/2.1.328 (external, cli)",
    "x-app": "cli",
    "x-stainless-os": "Linux",
    "x-stainless-runtime-version": "v22.19.0",
    // Nothing a request sends can make its key a harness's.
    "x-player-one-harness": "claude",
    "x-claude-code-session-id": "sess-spoofed",
  };

  async function forwardedHeaders(apiKey: { id: string; name: string }): Promise<Record<string, string>> {
    const sent: Array<Record<string, string>> = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push({ ...(init?.headers as Record<string, string>) });
      return new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: HAIKU_ID,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const req = makeReq("POST", "/proxy/anthropic/v1/messages", {
        model: HAIKU_ID,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      });
      req.headers = { ...CLAUDE_CODE_HEADERS };
      const res = makeRes();
      await handleProtocolProxyAnthropicForwardRequest(req, res.res, { cfg: CLIPROXY_CFG, apiKey });
      expect(res.status()).toBe(200);
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect(sent).toHaveLength(1);
    return sent[0] ?? {};
  }

  it("strips them for a completions key that is not a harness's, even when the request is shaped like Claude Code", async () => {
    seedRouterStore();
    seedPools([ROUTER_A1], [ROUTER_A2]);
    const key = createApiKey({ name: "external-app" }).record;

    const headers = await forwardedHeaders({ id: key.id, name: key.name });

    // Served by the router copy a1, the virtual path.
    expect(headers["x-test-profile"]).toBe("a1");
    expect(headers["anthropic-beta"]).toBe("claude-code-20250219");
    expect(headers["user-agent"]).toBeUndefined();
    expect(headers["x-app"]).toBeUndefined();
    expect(headers["x-stainless-os"]).toBeUndefined();
    expect(headers["x-stainless-runtime-version"]).toBeUndefined();
    expect(headers["x-player-one-harness"]).toBeUndefined();
    expect(headers["x-claude-code-session-id"]).toBeUndefined();
  });

  it("forwards them for a harness session's key, which its seat row names", async () => {
    seedRouterStore();
    seedPools([ROUTER_A1], [ROUTER_A2]);
    const key = createApiKey({ name: "claude-seat" }).record;
    await insertSeatKeyRow({
      keyId: key.id,
      claimId: "claim_identity_headers",
      resource: "harness:claude",
      sessionKey: "agent:main:acp:identity-headers",
      agentId: "main",
      projectId: "default",
      vaultItemId: "",
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    });

    const headers = await forwardedHeaders({ id: key.id, name: key.name });

    expect(headers["x-test-profile"]).toBe("a1");
    expect(headers["user-agent"]).toBe("claude-cli/2.1.328 (external, cli)");
    expect(headers["x-app"]).toBe("cli");
    expect(headers["x-stainless-os"]).toBe("Linux");
    expect(headers["x-stainless-runtime-version"]).toBe("v22.19.0");
    expect(headers["x-player-one-harness"]).toBeUndefined();
    expect(headers["x-claude-code-session-id"]).toBeUndefined();
  });
});

describe("a pool-bound key uses the pool's accounts that are on for Chat", () => {
  const ON = DEFAULT_ANTHROPIC;
  const OFF = POOL_ANTHROPIC;
  const ON_KEY = "sk-ant-default-a1-fixture"; // secret-scan-ok -- test fixture
  const OFF_KEY = "sk-ant-pool-a2-fixture"; // secret-scan-ok -- test fixture
  const CHAT_OFF: Partial<AuthProfileStore> = {
    accountPlace: { [ON]: "routable", [OFF]: "not_routable", [DEFAULT_OPENAI]: "routable" },
  };
  const SWITCHED_OFF = { allowed: false, by: "operator", at: "2026-12-01T00:00:00Z" };
  const LIMIT = {
    type: "error",
    error: { type: "rate_limit_error", message: "This account's rate limit is reached." },
  };
  const refusal = (status: number, body: unknown) => () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const answered = refusal(200, { type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 } });
  const prevFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = prevFetch;
  });

  /** Each account's key as it was sent upstream, and what the provider answers it (an answered call when not named). */
  function stubProvider(answers: Record<string, () => Response>): string[] {
    const sent: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const key = headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "") ?? "";
      sent.push(key);
      return (answers[key] ?? answered)();
    }) as typeof fetch;
    return sent;
  }

  async function callStrict(poolId: string) {
    const key = createApiKey({ name: "bound", poolId }).record;
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(
      makeReq("POST", "/proxy/anthropic/v1/messages", {
        model: HAIKU_ID,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
      res.res,
      { apiKey: { id: key.id, name: key.name } },
    );
    return { status: res.status(), body: res.json() as { error?: { type?: string; message?: string } } };
  }

  it.each([
    { pool: "a named pool", poolId: "1p-only", defaultOrder: [DEFAULT_OPENAI], namedOrder: [OFF, ON] },
    { pool: "Default Pool", poolId: "default", defaultOrder: [OFF, ON], namedOrder: [DEFAULT_OPENAI] },
  ])(
    "is served by the account that is on, whatever its place in $pool",
    async ({ poolId, defaultOrder, namedOrder }) => {
      seedDirectStore(CHAT_OFF);
      seedPools(defaultOrder, namedOrder);
      const sent = stubProvider({});

      expect((await callStrict(poolId)).status).toBe(200);
      expect(sent).toEqual([ON_KEY]);
    },
  );

  it("adds what to do to a limit's own answer, and names no account", async () => {
    seedDirectStore(CHAT_OFF);
    seedPools([DEFAULT_OPENAI], [ON, OFF]);
    const sent = stubProvider({ [ON_KEY]: refusal(429, LIMIT) });

    const { status, body } = await callStrict("1p-only");

    expect(status).toBe(429);
    expect(sent).toEqual([ON_KEY]);
    expect(body.error?.type).toBe("rate_limit_error");
    expect(body.error?.message).toBe(`${LIMIT.error.message}\n\n${POOL_CHAT_OFF_NOTICE}`);
    expect(JSON.stringify(body)).not.toMatch(/anthropic:a[12]/);
  });

  it("says what to do when the account that is on is refused itself", async () => {
    seedDirectStore(CHAT_OFF);
    seedPools([DEFAULT_OPENAI], [ON, OFF]);
    const sent = stubProvider({
      [ON_KEY]: refusal(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
    });

    const { status, body } = await callStrict("1p-only");

    expect(status).toBe(503);
    expect(sent).toEqual([ON_KEY]);
    expect(body.error?.message).toBe(POOL_CHAT_OFF_NOTICE);
  });

  it.each([
    { why: "the pool has no account that is off", store: CHAT_OFF, order: [ON], status: 429, answer: LIMIT },
    {
      why: "the account that is off is resting too",
      store: { ...CHAT_OFF, usageStats: { [OFF]: { usageCooldownUntil: Date.now() + 3_600_000 } } },
      order: [ON, OFF],
      status: 429,
      answer: LIMIT,
    },
    {
      why: "the account that is off for Chat is switched off in Arc",
      store: { ...CHAT_OFF, arcUse: { [OFF]: SWITCHED_OFF } },
      order: [ON, OFF],
      status: 429,
      answer: LIMIT,
    },
    {
      why: "the account that is off for Chat is closed to other people's use",
      store: { ...CHAT_OFF, othersUse: { [OFF]: SWITCHED_OFF } },
      order: [ON, OFF],
      status: 429,
      answer: LIMIT,
    },
    {
      why: "the provider is overloaded",
      store: CHAT_OFF,
      order: [ON, OFF],
      status: 529,
      answer: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    },
  ])("relays the provider's answer as it is when $why", async ({ store, order, status, answer }) => {
    seedDirectStore(store);
    seedPools([DEFAULT_OPENAI], order);
    const sent = stubProvider({ [ON_KEY]: refusal(status, answer) });

    expect(await callStrict("1p-only")).toEqual({ status, body: answer });
    expect(sent).toEqual([ON_KEY]);
  });

  it.each([
    { said: "has said yes to", yes: true, status: 200, calls: [ON_KEY, OFF_KEY] },
    { said: "has not said yes to yet", yes: false, status: 429, calls: [ON_KEY] },
  ])("moves on at a limit only to an account the owner $said", async ({ yes, status, calls }) => {
    const chat = { by: "operator", at: 1, via: "page", phrase: "pay_per_use" } as const;
    seedDirectStore({ accountYesSince: 1, accountYes: { [ON]: { chat }, ...(yes ? { [OFF]: { chat } } : {}) } });
    seedPools([DEFAULT_OPENAI], [ON, OFF]);
    const sent = stubProvider({ [ON_KEY]: refusal(429, LIMIT) });

    expect((await callStrict("1p-only")).status).toBe(status);
    expect(sent).toEqual(calls);
  });

  it("treats a pool whose only account is off as a key without a pool is treated", async () => {
    // Another account of the provider is on for Chat, in another pool: the key is told to switch Chat on.
    const store = seedDirectStore(CHAT_OFF);
    seedPools([ON], [OFF]);
    const sent = stubProvider({});
    expect((await callStrict("1p-only")).status).toBe(403);
    expect(sent).toEqual([]);

    // No account of the provider is on for Chat: the model named is served.
    const { [ON]: _on, ...profiles } = store.profiles;
    seedDirectStore({ ...CHAT_OFF, profiles });
    seedPools([DEFAULT_OPENAI], [OFF]);
    expect((await callStrict("1p-only")).status).toBe(200);
    expect(sent).toEqual([OFF_KEY]);
  });

  const resolvedOn = {
    id: `anthropic/${HAIKU_ID}`,
    model: {
      id: HAIKU_ID,
      name: HAIKU_ID,
      api: "openai-responses" as const,
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: false,
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 4096,
    },
    apiKey: ON_KEY,
    profileId: ON,
    stream: (() => {
      throw new Error("should not stream");
    }) as never,
  };

  it("says what to do on a translating route when no account can be tried", async () => {
    const store = seedDirectStore({
      ...CHAT_OFF,
      arcUse: { [ON]: { allowed: false, by: "operator", at: "2026-12-01T00:00:00Z" } },
    });
    seedPools([DEFAULT_OPENAI], [ON, OFF]);
    const key = createApiKey({ name: "bound", poolId: "1p-only" }).record;
    const pool = openHarnessPool({ apiKeyId: key.id, provider: "anthropic", store: () => store });

    expect(pool.walkOptions.listed).toEqual([]);
    await expect(servedFromHarnessList({ resolved: resolvedOn, apiKeyId: key.id, pool })).rejects.toMatchObject({
      status: 503,
      message: POOL_CHAT_OFF_NOTICE,
    });
  });

  it("answers 403 naming the router when every account of its pool is behind a switched-off one", async () => {
    const via = "anthropic:via:cliproxy:a1";
    const store = seedDirectStore();
    store.profiles[via] = {
      type: "api_key",
      provider: "anthropic",
      key: "fixture", // secret-scan-ok: test fixture
      accountKind: "subscription",
      servedModels: [],
      servedKinds: ["chat"],
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "a1", label: "Router" },
    } as AuthProfileStore["profiles"][string];
    seedPools([DEFAULT_OPENAI], [via]);
    setProvidersDbPathForTests(join(tempDir, "providers-router-off.db"));
    setProviderExtensionInstalledResolver(() => true);
    try {
      upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
      const key = createApiKey({ name: "bound-router", poolId: "1p-only" }).record;
      const pool = openHarnessPool({ apiKeyId: key.id, provider: "anthropic", store: () => store });
      await expect(servedFromHarnessList({ resolved: resolvedOn, apiKeyId: key.id, pool })).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('Provider "cliproxy" is switched off.'),
      });
    } finally {
      setProviderExtensionInstalledResolver(undefined);
      setProvidersDbPathForTests(null);
    }
  });

  it("keeps a forwarded Responses limit's type and reset time beside what to do", async () => {
    const store = seedDirectStore(CHAT_OFF);
    seedPools([DEFAULT_OPENAI], [ON, OFF]);
    const error = {
      type: "usage_limit_reached",
      message: "The usage limit has been reached",
      resets_at: 1_900_000_000,
    };
    const sent = stubProvider({ [ON_KEY]: refusal(429, { error }) });
    const key = createApiKey({ name: "bound", poolId: "1p-only" }).record;
    const body = { model: `anthropic/${HAIKU_ID}`, input: "hi" };
    const req = makeReq("POST", "/proxy/openai/v1/responses", body);
    const res = makeRes();
    const abort = createIdleAbortScope(req, res.res, { initialMs: 5_000 });
    try {
      await forwardResponsesToOpenAi({
        req,
        res: res.res,
        body,
        resolved: resolvedOn,
        forward: { forwards: () => true, upstreamUrl: () => "https://api.anthropic.com/v1/responses" },
        callingKey: { id: key.id, name: key.name },
        pool: openHarnessPool({ apiKeyId: key.id, provider: "anthropic", store: () => store }),
        abort,
        out: createStreamWriter(res.res, { ms: 5_000, arm: abort.arm }),
        startedAt: Date.now(),
        prompt: { messages: 1, chars: 2, images: 0, hash: "00" } as never,
        onRecorded: () => {},
      });
    } finally {
      abort.dispose();
    }

    expect(res.status()).toBe(429);
    expect(sent).toEqual([ON_KEY]);
    expect(res.json()).toEqual({ error: { ...error, message: `${error.message}\n\n${POOL_CHAT_OFF_NOTICE}` } });
  });
});

describe("an account that is turned off, asked by an app's key with no pool", () => {
  const OFF = DEFAULT_ANTHROPIC;
  const OTHER = POOL_ANTHROPIC;
  const OFF_KEY = "sk-ant-default-a1-fixture"; // secret-scan-ok -- test fixture
  const OTHER_KEY = "sk-ant-pool-a2-fixture"; // secret-scan-ok -- test fixture
  const MODEL = `anthropic/${HAIKU_ID}`;
  const messages = [{ role: "user", content: "hi" }];
  const prevFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = prevFetch;
  });

  /** The provider's answer, as a stream where the request asks for one. */
  function answer(streaming: boolean): Response {
    const message = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: HAIKU_ID,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    if (!streaming) {
      return Response.json({ ...message, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    }
    const events = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }

  /** The key each request to the provider carried. */
  function watchProvider(): string[] {
    const paidBy: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      paidBy.push(request.headers.get("x-api-key") ?? request.headers.get("authorization") ?? "");
      return answer(((await request.json()) as { stream?: boolean }).stream === true);
    }) as typeof fetch;
    return paidBy;
  }

  type Handler = typeof handleProtocolProxyChatRequest;
  const ROUTES: Array<{ route: string; path: string; body: Record<string, unknown>; handle: Handler }> = [
    {
      route: "chat completions",
      path: "/proxy/openai/v1/chat/completions",
      body: { model: MODEL, messages },
      handle: handleProtocolProxyChatRequest,
    },
    {
      route: "Responses",
      path: "/proxy/openai/v1/responses",
      body: { model: MODEL, input: "hi" },
      handle: handleProtocolProxyResponsesRequest,
    },
    {
      route: "Anthropic, any model",
      path: "/proxy/anthropic-any/v1/messages",
      body: { model: MODEL, max_tokens: 16, messages },
      handle: handleProtocolProxyAnthropicMessagesRequest,
    },
    {
      route: "Anthropic, forwarded",
      path: "/proxy/anthropic/v1/messages",
      body: { model: HAIKU_ID, max_tokens: 16, messages },
      handle: handleProtocolProxyAnthropicForwardRequest,
    },
  ];

  /** One request of an app; the status it gets, and the keys that paid. */
  async function ask({ path, body, handle }: (typeof ROUTES)[number], poolId?: string) {
    const key = createApiKey({ name: "an app", ...(poolId ? { poolId } : {}) }).record;
    const paidBy = watchProvider();
    const res = makeRes();
    await handle(makeReq("POST", path, body), res.res, { apiKey: { id: key.id, name: key.name } });
    return { status: res.status(), paidBy };
  }

  /** The owner's "Turn off", as the Accounts page writes it. */
  async function turnOff(profileId: string): Promise<void> {
    expect(await setOperatorDisable({ profileId, agentDir })).toBe(true);
  }

  function seedOnly(...ids: string[]): void {
    const { profiles } = seedDirectStore();
    seedDirectStore({ profiles: Object.fromEntries(ids.map((id) => [id, profiles[id]])) });
    seedPools(ids, [DEFAULT_OPENAI]);
  }

  it.each(ROUTES)("is served by it while it is on: $route", async (route) => {
    seedOnly(OFF);
    expect(await ask(route)).toEqual({ status: 200, paidBy: [OFF_KEY] });
  });

  it.each(ROUTES)("is refused when it is the only one: $route", async (route) => {
    seedOnly(OFF);
    await turnOff(OFF);
    expect(await ask(route)).toEqual({ status: 404, paidBy: [] });
  });

  it.each(ROUTES)("asks another account that only rests, never the one turned off: $route", async (route) => {
    seedOnly(OFF, OTHER);
    const { profiles } = seedDirectStore();
    seedDirectStore({
      profiles: { [OFF]: profiles[OFF], [OTHER]: profiles[OTHER] },
      usageStats: { [OTHER]: { usageCooldownUntil: Date.now() + 3_600_000 } },
    });
    await turnOff(OFF);
    expect(await ask(route)).toEqual({ status: 200, paidBy: [OTHER_KEY] });
  });

  it("is refused when the other account's router can't be reached", async () => {
    const router = seedRouterStore();
    const direct = seedDirectStore();
    writeAuthStore({
      ...router,
      profiles: {
        [OFF]: direct.profiles[OFF],
        [ROUTER_CONN]: router.profiles[ROUTER_CONN],
        [ROUTER_A1]: router.profiles[ROUTER_A1],
      },
      accountPlace: { [OFF]: "routable", [ROUTER_A1]: "routable" },
    });
    registerCliproxyAdapter({ healthy: false, reason: "connection_unreachable", until: Date.now() + 3_600_000 });
    seedPools([OFF, ROUTER_A1], [DEFAULT_OPENAI]);
    await turnOff(OFF);
    expect(await ask(ROUTES[3])).toEqual({ status: 503, paidBy: [] });
  });

  /** ROUTER_A1 with the accounts beside it, its router switched off on Accounts while `run` asks. */
  async function behindSwitchedOffRouter(beside: string[], run: () => Promise<void>): Promise<void> {
    const router = seedRouterStore();
    const direct = seedDirectStore();
    const ids = [...beside, ROUTER_A1];
    writeAuthStore({
      ...router,
      profiles: {
        ...Object.fromEntries(beside.map((id) => [id, direct.profiles[id]])),
        [ROUTER_CONN]: router.profiles[ROUTER_CONN],
        [ROUTER_A1]: router.profiles[ROUTER_A1],
      },
      accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
    });
    seedPools(ids, [DEFAULT_OPENAI]);
    setProvidersDbPathForTests(join(tempDir, "providers-router-off.db"));
    setProviderExtensionInstalledResolver(() => true);
    try {
      upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
      await run();
    } finally {
      setProviderExtensionInstalledResolver(undefined);
      setProvidersDbPathForTests(null);
    }
  }

  it.each(ROUTES)("is not used in place of one behind a switched-off router: $route", async (route) => {
    await behindSwitchedOffRouter([OFF], async () => {
      await turnOff(OFF);
      // The forwarding route walks every account of the provider, and not all of them are behind the router.
      expect(await ask(route)).toEqual({ status: route === ROUTES[3] ? 503 : 403, paidBy: [] });
    });
  });

  it.each(ROUTES)("is refused when its router is switched off too: $route", async (route) => {
    await behindSwitchedOffRouter([], async () => {
      expect(await ask(route)).toEqual({ status: 403, paidBy: [] });
      await turnOff(ROUTER_A1);
      expect(await ask(route)).toEqual({ status: 404, paidBy: [] });
    });
  });

  it("answers a key with a pool as before", async () => {
    seedOnly(OFF);
    seedPools([DEFAULT_OPENAI], [OFF]);
    await turnOff(OFF);
    expect(await ask(ROUTES[0], "1p-only")).toEqual({ status: 503, paidBy: [] });
  });
});
