import {
  clearVirtualAccountAdaptersForTests,
  type AdapterConnectionContext,
  type VirtualAccountVia,
} from "player-one/plugin-sdk/virtual-account-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "./virtual-account-adapter.js";
import { clearCliProxyConnectionHealth, CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS } from "./virtual-account-errors.js";
import { cliProxyAccountListing, mapCliProxyUpstreamAccount } from "./virtual-account-mapping.js";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function baseConn(overrides: Partial<AdapterConnectionContext> = {}): AdapterConnectionContext {
  return {
    connectionProfileId: "cliproxy:default",
    providerId: "cliproxy",
    baseUrl: "http://127.0.0.1:8317/v1",
    managementRoot: "http://127.0.0.1:8317",
    clientToken: "test-client-token-value", // secret-scan-ok: unit test fixture
    managementToken: "test-mgmt-token-value", // secret-scan-ok: unit test fixture
    now: () => 1_700_000_000_000,
    ...overrides,
  };
}

const sampleVia: VirtualAccountVia = {
  adapter: "cliproxy",
  connectionProfileId: "cliproxy:default",
  prefix: "a1",
  ref: "abcdef0123456789",
  label: "CLIProxyAPI",
};

afterEach(() => {
  clearCliProxyConnectionHealth();
  clearVirtualAccountAdaptersForTests();
});

describe("CLIProxyAPI strict upstream mapping", () => {
  it("maps every documented router credential type to its canonical Arc provider and AccountKind", () => {
    expect(mapCliProxyUpstreamAccount("claude", true)).toEqual({
      provider: "anthropic",
      accountKind: "subscription",
      vendorUsageType: "claude",
    });
    expect(mapCliProxyUpstreamAccount("codex", true)).toEqual({
      provider: "openai-codex",
      accountKind: "subscription",
      vendorUsageType: "codex",
    });
    // Antigravity is ALWAYS its own service, NEVER anthropic or google.
    expect(mapCliProxyUpstreamAccount("antigravity", true)).toEqual({
      provider: "google-antigravity",
      accountKind: "subscription",
      vendorUsageType: "antigravity",
    });
    expect(mapCliProxyUpstreamAccount("gemini", true)).toEqual({
      provider: "google-gemini-cli",
      accountKind: "subscription",
    });
    expect(mapCliProxyUpstreamAccount("gemini-cli", true)).toEqual({
      provider: "google-gemini-cli",
      accountKind: "subscription",
    });
    expect(mapCliProxyUpstreamAccount("kimi", true)).toEqual({
      provider: "kimi",
      accountKind: "subscription",
      vendorUsageType: "kimi",
    });
    expect(mapCliProxyUpstreamAccount("xai", true)).toEqual({
      provider: "xai",
      accountKind: "subscription",
      vendorUsageType: "xai",
    });
    expect(mapCliProxyUpstreamAccount("grok", true)).toEqual({
      provider: "xai",
      accountKind: "subscription",
      vendorUsageType: "xai",
    });

    // API keys behind router -> canonical provider + "api" (never "api_key").
    expect(mapCliProxyUpstreamAccount("openai", false)).toEqual({ provider: "openai", accountKind: "api" });
    expect(mapCliProxyUpstreamAccount("anthropic", false)).toEqual({ provider: "anthropic", accountKind: "api" });
    expect(mapCliProxyUpstreamAccount("groq", false)).toEqual({ provider: "groq", accountKind: "api" });

    // Unmapped custom upstream -> fail-closed cliproxy + "api".
    expect(mapCliProxyUpstreamAccount("openai-compatibility-lan", false)).toEqual({
      provider: "cliproxy",
      accountKind: "api",
    });
    expect(mapCliProxyUpstreamAccount("unknown-custom", true)).toEqual({
      provider: "cliproxy",
      accountKind: "api",
    });
  });
});

describe("CLIProxyAPI VirtualAccountAdapter — listAccounts & nameAccounts", () => {
  it("reports every account the router lists, also those it leaves out", async () => {
    const files = [
      { auth_index: "1111111111111111", name: "claude-1.json", provider: "claude", account_type: "oauth" },
      { auth_index: "2222222222222222", name: "unknown.json", provider: "not a type" },
    ];
    const onListing = vi.fn();
    const snapshots = await createCliProxyVirtualAccountAdapter().listAccounts(
      baseConn({
        fetchFn: vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          return jsonResponse(url.endsWith("/credentials") ? { files } : { models: [] });
        }) as unknown as typeof fetch,
        onListing,
      }),
    );
    expect(snapshots.map((snapshot) => snapshot.ref)).toEqual(["1111111111111111"]);
    expect(onListing.mock.calls).toEqual([[{ refs: ["1111111111111111", "2222222222222222"], complete: true }]]);
  });

  it("says when the list can't show that an account is gone", () => {
    const files = (count: number) => Array.from({ length: count }, (_, index) => ({ auth_index: `ref-${index}` }));
    expect(cliProxyAccountListing({ files: files(64) }).complete).toBe(true);
    expect(cliProxyAccountListing({ files: files(65) }).complete).toBe(false);
    expect(cliProxyAccountListing({ files: [...files(1), { name: "no-ref.json" }] })).toEqual({
      refs: ["ref-0"],
      complete: false,
    });
    expect(cliProxyAccountListing({}).complete).toBe(false);
  });

  it("lists normalized upstream accounts, strips raw keys, respects PII boundaries, and keeps Antigravity efforts", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v8/management/credentials")) {
        return jsonResponse({
          files: [
            {
              auth_index: "1111111111111111",
              name: "claude-1.json",
              provider: "claude",
              account_type: "oauth",
              email: "user@example.com",
              prefix: "a1",
            },
            {
              auth_index: "2222222222222222",
              name: "ag-1.json",
              provider: "antigravity",
              account_type: "oauth",
              email: "ag@example.com",
              prefix: "a8",
            },
            {
              auth_index: "3333333333333333",
              name: "openai-key.json",
              provider: "openai",
              account_type: "api_key",
              account: ["sk", "live", "fixture1234567890abcdefghijklmnop"].join("-"), // secret-scan-ok: synthetic redaction test fixture
              label: ["sk", "live", "fixture1234567890abcdefghijklmnop"].join("-"), // secret-scan-ok: synthetic redaction test fixture
              prefix: "a3",
            },
            {
              auth_index: "4444444444444444",
              name: "codex-idle.json",
              provider: "codex",
              account_type: "oauth",
              id_token: { plan_type: "plus" },
            },
          ],
        });
      }
      if (url.includes("/v8/management/credentials/models?name=claude-1.json")) {
        return jsonResponse({
          models: [{ id: "claude-sonnet-5-5" }, { id: "a1/claude-sonnet-5-5" }],
        });
      }
      if (url.includes("/v8/management/credentials/models?name=ag-1.json")) {
        return jsonResponse({
          models: [{ id: "gemini-4-neon-xhigh" }, { id: "a8/gemini-4-neon-xhigh" }],
        });
      }
      if (url.includes("/v8/management/credentials/models?name=openai-key.json")) {
        return jsonResponse({
          models: [{ id: "gpt-6" }, { id: "a3/gpt-6" }],
        });
      }
      if (url.includes("/v8/management/credentials/models?name=codex-idle.json")) {
        return jsonResponse({ models: [] });
      }
      if (url.endsWith("/v8/management/routing/model-definitions/antigravity")) {
        return jsonResponse({
          channel: "antigravity",
          models: [
            {
              id: "gemini-4-neon-xhigh",
              thinking: { levels: ["low", "medium", "high", "xhigh"], zero_allowed: false },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const snapshots = await adapter.listAccounts(
      baseConn({
        fetchFn: fetchMock,
        operatorScoped: false,
        knownPrefixesByRef: { "4444444444444444": "a6" },
      }),
    );

    expect(snapshots).toHaveLength(4);

    // Non-operator boundary strips emails!
    const claude = snapshots.find((s) => s.ref === "1111111111111111")!;
    expect(claude.provider).toBe("anthropic");
    expect(claude.accountKind).toBe("subscription");
    expect(claude.prefix).toBe("a1");
    expect(claude.servedModels).toEqual(["claude-sonnet-5-5"]);
    expect(claude.display?.email).toBeUndefined();
    expect(claude.display?.status).toBe("active");

    // Antigravity maps to google-antigravity with wireModelIds + modelEfforts.
    const ag = snapshots.find((s) => s.ref === "2222222222222222")!;
    expect(ag.provider).toBe("google-antigravity");
    expect(ag.accountKind).toBe("subscription");
    expect(ag.servedModels).toEqual(["gemini-4-neon"]);
    expect(ag.wireModelIds).toEqual({ "gemini-4-neon": "gemini-4-neon-xhigh" });
    expect(ag.modelEfforts?.["gemini-4-neon"]).toEqual({
      levels: ["low", "medium", "high", "xhigh"],
      zeroAllowed: false,
    });

    // API key behind router strips raw key completely.
    const openaiKey = snapshots.find((s) => s.ref === "3333333333333333")!;
    expect(openaiKey.provider).toBe("openai");
    expect(openaiKey.accountKind).toBe("api");
    expect(JSON.stringify(openaiKey)).not.toContain("fixture1234567890");

    // 0-model account preserves prefix via knownPrefixesByRef and marks not_serving.
    const codex = snapshots.find((s) => s.ref === "4444444444444444")!;
    expect(codex.provider).toBe("openai-codex");
    expect(codex.prefix).toBe("a6");
    expect(codex.servedModels).toEqual([]);
    expect(codex.servedKinds).toContain("image-generation");
    expect(codex.display?.status).toBe("not_serving");
  });

  it("populates display.accountId from Codex id_token.chatgpt_account_id when operatorScoped and strips it otherwise (T-1215)", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v8/management/credentials")) {
        return jsonResponse({
          files: [
            {
              auth_index: "5555555555555555",
              name: "codex-team.json",
              provider: "codex",
              account_type: "oauth",
              email: "team@example.com",
              id_token: { plan_type: "team", chatgpt_account_id: "acct-ws-g1-001" },
              prefix: "a5",
            },
          ],
        });
      }
      if (url.includes("/v8/management/credentials/models?name=codex-team.json")) {
        return jsonResponse({ models: [{ id: "gpt-5.3-codex" }, { id: "a5/gpt-5.3-codex" }] });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const operatorSnaps = await adapter.listAccounts(baseConn({ fetchFn: fetchMock, operatorScoped: true }));
    expect(operatorSnaps).toHaveLength(1);
    expect(operatorSnaps[0]?.display).toEqual({
      email: "team@example.com",
      accountId: "acct-ws-g1-001",
      plan: "team",
      status: "active",
    });

    const nonOperatorSnaps = await adapter.listAccounts(baseConn({ fetchFn: fetchMock, operatorScoped: false }));
    expect(nonOperatorSnaps).toHaveLength(1);
    expect(nonOperatorSnaps[0]?.display?.accountId).toBeUndefined();
    expect(nonOperatorSnaps[0]?.display?.email).toBeUndefined();
    expect(nonOperatorSnaps[0]?.display?.plan).toBe("team");
  });

  it("holds management key on 401 with zero retries, reports it as a management hold, and leaves connectionHealth alone", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const fetchMock = vi.fn(
      async () => new Response("invalid management key", { status: 401 }),
    ) as unknown as typeof fetch;
    const conn = baseConn({
      connectionProfileId: "cliproxy:ban-test",
      managementToken: "wrong-mgmt-key-unique-1", // secret-scan-ok: unit test fixture
      fetchFn: fetchMock,
    });

    await expect(adapter.listAccounts(conn)).rejects.toThrow(/401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call must hit the shared hold and make ZERO network requests.
    await expect(adapter.listAccounts(conn)).rejects.toThrow(/401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A refused management key says nothing about the client key chat uses (T-1209): shown, never routed on.
    expect(adapter.connectionHealth("cliproxy:ban-test", 1_700_000_000_500)).toEqual({ healthy: true });
    expect(adapter.managementHold?.("cliproxy:ban-test", 1_700_000_000_500)?.until).toBeGreaterThan(1_700_000_000_500);
  });

  it("nameAccounts assigns stable opaque prefixes skipping existing ones via PATCH /v8/management/credentials/fields", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const patches: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v8/management/credentials")) {
        return jsonResponse({
          files: [{ auth_index: "ref-new-1", name: "claude-new.json", provider: "claude", account_type: "oauth" }],
        });
      }
      if (url.includes("/v8/management/credentials/models?name=claude-new.json")) {
        return jsonResponse({ models: [{ id: "claude-sonnet-5-5" }] });
      }
      if (url.endsWith("/v8/management/credentials/fields") && init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonResponse({ ok: true });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await adapter.nameAccounts(
      baseConn({
        fetchFn: fetchMock,
        managementToken: "mgmt-key-name-test", // secret-scan-ok: unit test fixture
        existingPrefixes: new Set(["a1", "a2"]),
      }),
      ["ref-new-1"],
    );

    expect(result.ok).toBe(true);
    expect(result.results).toEqual([{ ref: "ref-new-1", prefix: "a3", outcome: "named" }]);
    expect(patches).toEqual([{ name: "claude-new.json", prefix: "a3" }]);
  });
});

describe("CLIProxyAPI VirtualAccountAdapter — prepareRequest, fetchAccountUsage & classifyError", () => {
  it("rewrites supported requests onto router wire and returns null for unsupported proprietary wires/kinds", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const seenRequests: Array<{ url: string; body?: string }> = [];
    const innerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenRequests.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      return jsonResponse({ ok: true }, 200, { "x-cpa-trace-id": "20261203230000-abcdef0123456789-req-42" });
    }) as unknown as typeof fetch;

    const conn = baseConn({ fetchFn: innerFetch });

    // Antigravity uses openai-completions + wireModelIds mapping.
    const agPrep = adapter.prepareRequest(
      conn,
      { ...sampleVia, prefix: "a8" },
      {
        provider: "google-antigravity",
        modelId: "gemini-4-neon",
        kind: "chat",
        api: "anthropic-messages",
        wireModelIds: { "gemini-4-neon": "gemini-4-neon-xhigh" },
      },
    );
    expect(agPrep).not.toBeNull();
    expect(agPrep!.api).toBe("openai-completions");
    expect(agPrep!.baseUrl).toBe("http://127.0.0.1:8317/v1");
    expect(agPrep!.wireModelId).toBe("a8/gemini-4-neon-xhigh");

    // Wrapped fetch rewrites JSON body model and extracts trace header.
    await agPrep!.fetch!("http://127.0.0.1:8317/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [] }),
    });
    expect(JSON.parse(seenRequests[0]!.body!).model).toBe("a8/gemini-4-neon-xhigh");
    expect(agPrep!.onResponseTrace?.({ "X-CPA-TRACE-ID": "20261203230000-abcdef0123456789-req-42" })).toEqual({
      traceId: "20261203230000-abcdef0123456789-req-42",
      authIndex: "abcdef0123456789",
      requestId: "req-42",
    });

    // Gemini embedding path rewriting.
    const geminiPrep = adapter.prepareRequest(
      conn,
      { ...sampleVia, prefix: "a4" },
      {
        provider: "google",
        modelId: "gemini-embedding-001",
        kind: "embedding",
        api: "google-generative-ai",
      },
    );
    expect(geminiPrep?.baseUrl).toBe("http://127.0.0.1:8317/v1beta");
    await geminiPrep!.fetch!("http://127.0.0.1:8317/v1beta/models/gemini-embedding-001:embedContent", {
      method: "POST",
      body: JSON.stringify({ content: {} }),
    });
    expect(seenRequests[1]!.url).toContain("/models/a4%2Fgemini-embedding-001:embedContent");

    // Unsupported proprietary providers and kinds return null (fail closed).
    expect(
      adapter.prepareRequest(conn, sampleVia, { provider: "elevenlabs", modelId: "eleven_v3", kind: "spoken-replies" }),
    ).toBeNull();
    expect(
      adapter.prepareRequest(conn, sampleVia, { provider: "brave", modelId: "brave-search", kind: "web-search" }),
    ).toBeNull();

    // The adapter knows stock wires only: a Claude call is served on anthropic-messages at the router
    // root, and a private api name (a one-shot shaper's) is refused, so core must ask by the real wire
    // (custom-api-wire.ts, T-1206).
    const claudePrep = adapter.prepareRequest(conn, sampleVia, {
      provider: "anthropic",
      modelId: "claude-haiku-5-5",
      kind: "chat",
      api: "anthropic-messages",
    });
    expect(claudePrep?.api).toBe("anthropic-messages");
    expect(claudePrep?.wireModelId).toBe(`${sampleVia.prefix}/claude-haiku-5-5`);
    expect(
      adapter.prepareRequest(conn, sampleVia, {
        provider: "anthropic",
        modelId: "claude-haiku-5-5",
        kind: "chat",
        api: "player-one-anthropic-shaped:anthropic:default:off:direct" as never,
      }),
    ).toBeNull();
  });

  it("serializes fetchAccountUsage at concurrency 1 per connection through allow-listed vendor usage endpoint", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    let inFlight = 0;
    let maxInFlight = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toBe("http://127.0.0.1:8317/v8/management/requests/api-call");
      const parsedBody = JSON.parse(String(init?.body)) as { url: string };
      expect(parsedBody.url).toBe("https://chatgpt.com/backend-api/wham/usage");
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return jsonResponse({
        status_code: 200,
        header: {},
        body: JSON.stringify({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 25, reset_after_seconds: 3600 },
          },
        }),
      });
    }) as unknown as typeof fetch;

    const conn = baseConn({
      managementToken: "mgmt-key-usage-test", // secret-scan-ok: unit test fixture
      fetchFn: fetchMock,
      upstreamProvider: "openai-codex",
      accountTypeHint: "codex",
    });

    const [first, second] = await Promise.all([
      adapter.fetchAccountUsage(conn, { ...sampleVia, prefix: "a5", ref: "ref-a5" }),
      adapter.fetchAccountUsage(conn, { ...sampleVia, prefix: "a6", ref: "ref-a6" }),
    ]);

    expect(maxInFlight).toBe(1);
    expect(first.provider).toBe("openai-codex");
    expect(second.provider).toBe("openai-codex");
    expect(first.plan).toBe("ChatGPT Plus");
    expect(first.viaLabel).toBe("CLIProxyAPI");
    expect(first.windows.length).toBeGreaterThan(0);
  });

  it("propagates real plan tiers for Claude Max 20x, Codex Plus, and Antigravity without fabricating unobserved tiers", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v8/management/credentials")) {
        return jsonResponse({
          files: [
            {
              auth_index: "ref-ag-plan",
              provider: "antigravity",
              account_type: "oauth",
              project_id: "proj-ag-1",
              status: "active",
            },
          ],
        });
      }
      const parsedBody = JSON.parse(String(init?.body)) as { auth_index?: string; url?: string };
      if (parsedBody.url?.endsWith("/api/oauth/usage")) {
        return jsonResponse({
          status_code: 200,
          body: JSON.stringify({ five_hour: { utilization: 15, resets_at: "2026-12-05T00:00:00Z" } }),
        });
      }
      if (parsedBody.url?.endsWith("/api/oauth/profile")) {
        if (parsedBody.auth_index === "ref-claude-unobserved") {
          return jsonResponse({ status_code: 500, body: "" });
        }
        return jsonResponse({
          status_code: 200,
          body: JSON.stringify({
            account: { has_claude_max: true },
            organization: { rate_limit_tier: "default_claude_max_20x" },
          }),
        });
      }
      if (parsedBody.url?.includes("retrieveUserQuotaSummary")) {
        return jsonResponse({
          status_code: 200,
          body: JSON.stringify({
            groups: [{ displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0.9 }] }],
          }),
        });
      }
      if (parsedBody.url?.includes("loadCodeAssist")) {
        return jsonResponse({
          status_code: 200,
          body: JSON.stringify({ paidTier: { id: "g1-pro-tier", name: "Google AI Pro" } }),
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const claudeSnap = await adapter.fetchAccountUsage(
      baseConn({
        managementToken: "mgmt-key-plan-test", // secret-scan-ok: unit test fixture
        fetchFn: fetchMock,
        upstreamProvider: "anthropic",
        accountKind: "subscription",
      }),
      { ...sampleVia, prefix: "a1", ref: "ref-claude-20x" },
    );
    expect(claudeSnap.provider).toBe("anthropic");
    expect(claudeSnap.viaLabel).toBe("CLIProxyAPI");
    expect(claudeSnap.plan).toBe("Claude Max 20x");

    const claudeUnknown = await adapter.fetchAccountUsage(
      baseConn({
        managementToken: "mgmt-key-plan-test", // secret-scan-ok: unit test fixture
        fetchFn: fetchMock,
        upstreamProvider: "anthropic",
        accountKind: "subscription",
      }),
      { ...sampleVia, prefix: "a3", ref: "ref-claude-unobserved" },
    );
    expect(claudeUnknown.plan).toBeUndefined();

    const agSnap = await adapter.fetchAccountUsage(
      baseConn({
        managementToken: "mgmt-key-plan-test", // secret-scan-ok: unit test fixture
        fetchFn: fetchMock,
        upstreamProvider: "google-antigravity",
        accountKind: "subscription",
      }),
      { ...sampleVia, prefix: "a2", ref: "ref-ag-plan" },
    );
    expect(agSnap.provider).toBe("google-antigravity");
    expect(agSnap.viaLabel).toBe("CLIProxyAPI");
    expect(agSnap.plan).toBe("Google AI Pro");
  });

  it("classifies 503 auth_unavailable/model_cooldown, 429 Retry-After, 404 on served models, 401/403, and 20s connection holds", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const now = 1_700_000_000_000;
    const conn = baseConn({ now: () => now });

    // HTTP 503 auth_unavailable quoting upstream 404 -> account_model_cooldown (NEVER model_not_found).
    const c503 = adapter.classifyError(conn, sampleVia, {
      status: 503,
      code: "auth_unavailable",
      message: "auth_unavailable: last error upstream 404 for user@example.com sk-secret12345",
      headers: { "Retry-After": "90", "X-CPA-TRACE-ID": "20261203230000-abcdef0123456789-req-9" },
      modelId: "claude-opus-5-5",
      profileId: "anthropic:via:cliproxy:a1",
      modelServedByAccount: true,
      now,
    });
    expect(c503.kind).toBe("account_model_cooldown");
    if (c503.kind === "account_model_cooldown") {
      expect(c503.retryAt).toBe(now + 90_000);
      expect(c503.reason).toBe("auth_unavailable");
      expect(c503.trace.traceId).toBe("20261203230000-abcdef0123456789-req-9");
      expect(c503.trace.upstreamError).not.toContain("user@example.com");
      expect(c503.trace.upstreamError).not.toContain("sk-secret12345");
    }

    // HTTP 429 with Retry-After -> account_model_cooldown with exact retryAt.
    const c429 = adapter.classifyError(conn, sampleVia, {
      status: 429,
      headers: { "retry-after": "120" },
      modelId: "claude-sonnet-5-5",
      profileId: "anthropic:via:cliproxy:a1",
      now,
    });
    expect(c429.kind).toBe("account_model_cooldown");
    if (c429.kind === "account_model_cooldown") {
      expect(c429.retryAt).toBe(now + 120_000);
    }

    // HTTP 404 on a served model -> account_model_cooldown (NEVER model_not_found).
    const c404Served = adapter.classifyError(conn, sampleVia, {
      status: 404,
      modelId: "claude-opus-5-5",
      modelServedByAccount: true,
      now,
    });
    expect(c404Served.kind).toBe("account_model_cooldown");

    const c404Unserved = adapter.classifyError(conn, sampleVia, {
      status: 404,
      modelId: "nonexistent-model",
      modelServedByAccount: false,
      now,
    });
    expect(c404Unserved.kind).toBe("model_not_found");

    // Upstream 401 with trace / OAuth expiry -> auth_expired.
    const cAuth = adapter.classifyError(conn, sampleVia, {
      status: 401,
      message: "OAuth token expired",
      headers: { "X-CPA-TRACE-ID": "20261203230000-abcdef0123456789-req-10" },
      now,
    });
    expect(cAuth.kind).toBe("auth_expired");

    // Router client-key 401 (no upstream trace) -> connection_unreachable with 20s hold.
    const cClientKey = adapter.classifyError(conn, sampleVia, {
      status: 401,
      message: "invalid api key",
      now,
    });
    expect(cClientKey.kind).toBe("connection_unreachable");
    if (cClientKey.kind === "connection_unreachable") {
      expect(cClientKey.holdUntil).toBe(now + CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS);
    }
    expect(adapter.connectionHealth("cliproxy:default", now + 10_000)).toEqual({
      healthy: false,
      reason: "connection_unreachable",
      until: now + CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS,
      detail: "router_client_key_rejected",
      // The router refused Arc's own key: the outage message names it (T-1206).
      clientKeyRejected: { status: 401 },
    });
    // Expires cleanly after 20s.
    expect(adapter.connectionHealth("cliproxy:default", now + CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS + 1)).toEqual({
      healthy: true,
    });

    // Transport failure sets 20s hold and onDisconnect clears it.
    const cNet = adapter.classifyError(conn, sampleVia, {
      networkError: true,
      message: "ECONNREFUSED",
      now,
    });
    expect(cNet.kind).toBe("connection_unreachable");
    expect(adapter.connectionHealth("cliproxy:default", now + 1_000).healthy).toBe(false);
    await adapter.onDisconnect?.(conn);
    expect(adapter.connectionHealth("cliproxy:default", now + 1_000)).toEqual({ healthy: true });
  });
});
