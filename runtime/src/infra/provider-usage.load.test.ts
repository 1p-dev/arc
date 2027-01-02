import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { createProviderUsageFetch, makeResponse } from "../test-utils/provider-usage-fetch.js";
import {
  clearProviderLimitResetsForTests,
  registerProviderLimitResets,
  type ProviderLimitResetCall,
} from "./provider-usage.limit-reset-support.js";
import {
  loadProviderUsageSummary,
  peekProviderUsageSummary,
  resetProviderUsageSummaryCacheForTests,
} from "./provider-usage.load.js";
import { ignoredErrors } from "./provider-usage.shared.js";
import { loadUsageWithAuth, type ProviderUsageAuth, usageNow } from "./provider-usage.test-support.js";

type ProviderAuth = ProviderUsageAuth<typeof loadProviderUsageSummary>;

const resolveProviderUsageSnapshotWithPlugin = vi.hoisted(() =>
  vi.fn(async (_params?: unknown): Promise<unknown> => null),
);

vi.mock("../plugins/provider-runtime.js", () => ({
  resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
  resolveProviderUsageSnapshotWithPlugin,
}));

describe("provider-usage.load", () => {
  beforeEach(() => {
    resetProviderUsageSummaryCacheForTests();
    clearProviderLimitResetsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resolveProviderUsageSnapshotWithPlugin.mockReset();
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValue(null);
  });

  afterEach(() => {
    clearProviderLimitResetsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
  });

  it("reads a provider that outlasts the outer deadline as Timeout, and stops waiting for it", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockImplementation(() => new Promise(() => {}));
    const mockFetch = createProviderUsageFetch(async () => makeResponse(200, {}));

    const summary = await loadProviderUsageSummary({
      now: usageNow,
      timeoutMs: 20,
      auth: [{ provider: "zai", token: "zai-token" }],
      fetch: mockFetch as unknown as typeof fetch,
      config: {} as never,
    });

    expect(summary.providers[0]).toMatchObject({ provider: "zai", error: "Timeout" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("loads supported snapshots without calling Gemini usage", async () => {
    const calledProviders: string[] = [];
    resolveProviderUsageSnapshotWithPlugin.mockImplementation(async (raw: unknown) => {
      const params = raw as { provider: string; context: { fetchFn: typeof fetch } };
      calledProviders.push(params.provider);
      if (params.provider === "github-copilot") {
        await params.context.fetchFn("https://api.github.com/copilot_internal/user");
        return {
          provider: "github-copilot",
          displayName: "Copilot",
          windows: [{ label: "Chat", usedPercent: 20 }],
          plan: "Copilot Pro",
        };
      }
      if (params.provider === "openai-codex") {
        await params.context.fetchFn("https://chatgpt.com/backend-api/wham/usage");
        return {
          provider: "openai-codex",
          displayName: "ChatGPT subscription",
          windows: [{ label: "3h", usedPercent: 12 }],
          plan: "Plus",
        };
      }
      if (params.provider === "xiaomi") {
        return {
          provider: "xiaomi",
          displayName: "Xiaomi",
          windows: [],
        };
      }
      return null;
    });
    const mockFetch = createProviderUsageFetch(async () => makeResponse(200, {}));

    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        { provider: "github-copilot", token: "copilot-token" },
        { provider: "google-gemini-cli", token: "gemini-token" },
        { provider: "openai-codex", token: "codex-token", accountId: "acc-1" },
        { provider: "xiaomi", token: "xiaomi-token" },
      ],
      mockFetch,
    );

    expect(summary.providers.map((provider) => provider.provider)).toEqual([
      "github-copilot",
      "openai-codex",
      "xiaomi",
    ]);
    expect(summary.providers.find((provider) => provider.provider === "github-copilot")?.windows).toEqual([
      { label: "Chat", usedPercent: 20 },
    ]);
    expect(calledProviders).not.toContain("google-gemini-cli");
    expect(mockFetch.mock.calls.some(([input]) => textFromUnknown(input).includes("cloudcode-pa.googleapis.com"))).toBe(
      false,
    );
    expect(summary.providers.find((provider) => provider.provider === "openai-codex")?.windows[0]?.label).toBe("3h");
    expect(summary.providers.find((provider) => provider.provider === "xiaomi")?.windows).toEqual([]);
  });

  it("reads one account alone when it is named, and a provider read as a whole with it", async () => {
    const read: string[] = [];
    resolveProviderUsageSnapshotWithPlugin.mockImplementation(async (raw: unknown) => {
      const { provider, context } = raw as { provider: string; context: { token: string } };
      read.push(context.token);
      return { provider, displayName: provider, windows: [{ label: "5h", usedPercent: 10 }] };
    });
    const load = async (profileId?: string) => {
      resetProviderUsageSummaryCacheForTests();
      read.length = 0;
      const summary = await loadProviderUsageSummary({
        now: usageNow,
        force: true,
        ...(profileId ? { profileId } : {}),
        auth: [
          { provider: "openai-codex", token: "one", profileId: "openai-codex:one" },
          { provider: "openai-codex", token: "two", profileId: "openai-codex:two" },
          { provider: "zai", token: "whole" },
        ],
        fetch: createProviderUsageFetch(async () => makeResponse(200, {})) as unknown as typeof fetch,
        config: { plugins: { enabled: false } } as never,
      });
      return { read: read.toSorted(), shown: summary.providers.map((entry) => entry.profileId ?? entry.provider) };
    };

    expect(await load("openai-codex:one")).toEqual({ read: ["one", "whole"], shown: ["openai-codex:one", "zai"] });
    expect((await load()).read).toEqual(["one", "two", "whole"]);
  });

  it("returns empty provider list when auth resolves to none", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(loadProviderUsageSummary, [], mockFetch);
    expect(summary).toEqual({ updatedAt: usageNow, providers: [] });
  });

  it("returns unsupported provider snapshots for unknown provider ids", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [{ provider: "unsupported-provider", token: "token-u" }] as unknown as ProviderAuth[],
      mockFetch,
    );
    expect(summary.providers).toHaveLength(1);
    expect(summary.providers[0]?.error).toBe("Unsupported provider");
  });

  it("filters errors that are marked as ignored", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValueOnce({
      provider: "anthropic",
      displayName: "Claude",
      windows: [],
      error: "HTTP 500",
    });
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    ignoredErrors.add("HTTP 500");
    try {
      const summary = await loadUsageWithAuth(
        loadProviderUsageSummary,
        [{ provider: "anthropic", token: "token-a" }],
        mockFetch,
      );
      expect(summary.providers).toEqual([]);
    } finally {
      ignoredErrors.delete("HTTP 500");
    }
  });

  it("returns one stamped snapshot per account for two profiles of one provider", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValue({
      provider: "anthropic",
      displayName: "Claude",
      windows: [{ label: "5h", usedPercent: 10 }],
    });
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        {
          provider: "anthropic",
          token: "tkn-default",
          profileId: "anthropic:default",
          account: { email: "primary@example.com", planLabel: "Claude Max 20x" },
        },
        {
          provider: "anthropic",
          token: "tkn-work",
          profileId: "anthropic:work",
          displayName: "D2",
          account: { email: "work@acme.io", planLabel: "Claude Pro" },
        },
      ] as unknown as ProviderAuth[],
      mockFetch,
    );

    // Two anthropic entries survive, each distinguished + labelled by its profile.
    const anthropic = summary.providers.filter((p) => p.provider === "anthropic");
    expect(anthropic).toHaveLength(2);
    const byId = Object.fromEntries(anthropic.map((p) => [p.profileId, p]));
    expect(byId["anthropic:default"]?.accountLabel).toBe("primary@example.com");
    expect(byId["anthropic:work"]?.accountLabel).toBe("D2");
  });

  it("returns one snapshot per stored key, each with its own profileId (B-5b)", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockImplementation(async (raw: unknown) => {
      const token = (raw as { context: { token: string } }).context.token;
      return {
        provider: "kimi",
        displayName: "Kimi Code",
        windows: [{ label: "Week", usedPercent: token === "kimi-key-one" ? 20 : 70 }], // secret-scan-ok: inert fixture
      };
    });
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        { provider: "kimi", token: "kimi-key-one", profileId: "kimi:default", credentialType: "api_key" }, // secret-scan-ok: inert fixture
        { provider: "kimi", token: "kimi-key-two", profileId: "kimi:work", credentialType: "api_key" }, // secret-scan-ok: inert fixture
      ] as ProviderAuth[],
      mockFetch,
    );

    const byId = Object.fromEntries(summary.providers.map((p) => [p.profileId, p.windows[0]?.usedPercent]));
    expect(byId).toEqual({ "kimi:default": 20, "kimi:work": 70 });
  });

  it("shows no tile for a stored key whose read ends in an ignored error, as before it had a profileId", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValue({
      provider: "kimi",
      displayName: "Kimi Code",
      windows: [],
      error: "No API key",
    });
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        { provider: "kimi", token: "kimi-key-one", profileId: "kimi:default", credentialType: "api_key" }, // secret-scan-ok: inert fixture
        { provider: "kimi", token: "kimi-signin", profileId: "kimi:signin", credentialType: "oauth" }, // secret-scan-ok: inert fixture
      ] as ProviderAuth[],
      mockFetch,
    );

    // The sign-in keeps its chip (an account-scoped entry always shows); the key does not.
    expect(summary.providers.map((p) => p.profileId)).toEqual(["kimi:signin"]);
  });

  it("describes a stored key's failed read as a key's problem, not a sign-in's", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValue({
      provider: "kimi",
      displayName: "Kimi Code",
      windows: [],
      error: "HTTP 401: invalid key",
    });
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        { provider: "kimi", token: "kimi-key-one", profileId: "kimi:default", credentialType: "api_key" },
      ] as ProviderAuth[], // secret-scan-ok: inert fixture
      mockFetch,
    );

    expect(summary.providers[0]?.profileId).toBe("kimi:default");
    expect(summary.providers[0]?.issue?.action).toBe("replace_credential");
  });

  it("does NOT claim Signed out for an unresolvable token with no evidence at all", async () => {
    // The load-bearing negative (#499): absence of information must never
    // render the strongest claim. Before the evidence gate, an empty token
    // with no issue and no refresh state read "Signed out" -- a verdict from
    // nothing. The chip stays visible and labelled; only the claim softens.
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        {
          provider: "anthropic",
          token: "",
          profileId: "anthropic:work",
          account: { email: "work@acme.io" },
        },
      ] as unknown as ProviderAuth[],
      mockFetch,
    );

    // Kept despite empty windows (it carries a profileId), labelled, no fetch.
    expect(summary.providers).toHaveLength(1);
    expect(summary.providers[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:work",
      accountLabel: "work@acme.io",
    });
    expect(summary.providers[0].error).toBeDefined();
    expect(summary.providers[0].error).not.toBe("Signed out");
    expect(mockFetch).not.toHaveBeenCalled();
    // An empty token returns before calling the provider plugin, so the
    // provider must stay cold until a real token runs the plugin (T-f8447cef9fda).
    expect(resolveProviderUsageSnapshotWithPlugin).not.toHaveBeenCalled();
    expect(peekProviderUsageSummary(usageNow).warmProviders).not.toContain("anthropic");
  });

  it("claims Signed out on terminal refresh evidence, and only then", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        {
          provider: "anthropic",
          token: "",
          profileId: "anthropic:work",
          account: { email: "work@acme.io" },
          credentialType: "oauth",
          refreshFailure: { kind: "terminal" },
        },
      ] as unknown as ProviderAuth[],
      mockFetch,
    );

    expect(summary.providers[0]).toMatchObject({ error: "Signed out" });
  });

  it("renders an in-flight refresh as refreshing, never as a verdict", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        {
          provider: "anthropic",
          token: "",
          profileId: "anthropic:work",
          account: { email: "work@acme.io" },
          credentialType: "oauth",
          refreshFailure: { kind: "in_flight" },
        },
      ] as unknown as ProviderAuth[],
      mockFetch,
    );

    expect(summary.providers[0].error).toBe("Refreshing sign-in");
    expect(summary.providers[0].error).not.toBe("Signed out");
  });

  it("renders a bare auth resolution failure with a live chain as transient, not Signed out", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        {
          provider: "anthropic",
          token: "",
          profileId: "anthropic:work",
          account: { email: "work@acme.io" },
          credentialType: "oauth",
          refreshFailure: { kind: "transient", retryAt: Date.now() + 60_000 },
          resolutionIssue: {
            reason: "auth",
            severity: "error",
            title: "Sign-in token rejected",
            message: "The provider rejected the current token.",
            attention: true,
          },
        },
      ] as unknown as ProviderAuth[],
      mockFetch,
    );

    expect(summary.providers[0].error).not.toBe("Signed out");
  });

  it("treats an expired SESSION credential as signed out on its own evidence", async () => {
    // Session-type credentials have no refresh chain: expiry IS terminal for
    // them, so the claim is earned without oauth refresh evidence.
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        {
          provider: "kimi-coding",
          token: "",
          profileId: "kimi:default",
          credentialType: "token",
          resolutionIssue: {
            reason: "session_expired",
            severity: "error",
            title: "Session expired",
            message: "Sign in again to continue.",
            attention: true,
          },
        },
      ] as unknown as ProviderAuth[],
      mockFetch,
    );

    expect(summary.providers[0]).toMatchObject({ error: "Signed out" });
  });

  it("preserves a terminal credential-resolution issue as signed out", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(404, "not found"));
    const summary = await loadUsageWithAuth(
      loadProviderUsageSummary,
      [
        {
          provider: "anthropic",
          token: "",
          profileId: "anthropic:work",
          account: { email: "work@example.com" },
          // The one honest witness (#499): in production the terminal throw
          // and the store latch are stamped together, so the auth carries it.
          credentialType: "oauth",
          refreshFailure: { kind: "terminal" },
          resolutionIssue: {
            reason: "auth_permanent",
            severity: "error",
            title: "Claude credentials rejected",
            message: "Reconnect this Claude account under Admin → Accounts & Pools.",
            action: "reconnect",
            actionLabel: "Reconnect Claude",
            attention: true,
            detail: "The refresh credential was revoked.",
          },
        },
      ] as unknown as ProviderAuth[],
      mockFetch,
    );

    expect(summary.providers[0]).toMatchObject({
      error: "Signed out",
      issue: {
        reason: "auth_permanent",
        action: "reconnect",
        detail: "The refresh credential was revoked.",
      },
      refreshIssue: {
        message: "Signed out",
        issue: { reason: "auth_permanent", action: "reconnect" },
      },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("keeps a transient resolution failure retryable and retains last-good usage", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockImplementationOnce(async (raw: unknown) => {
      const params = raw as { context: { fetchFn: typeof fetch } };
      await params.context.fetchFn("https://api.anthropic.com/api/oauth/usage");
      return {
        provider: "anthropic",
        displayName: "Claude",
        windows: [{ label: "5h", usedPercent: 22 }],
      };
    });
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        five_hour: { utilization: 22 },
      }),
    );
    const auth = {
      provider: "anthropic",
      token: "example-working-token",
      profileId: "anthropic:work",
      account: { email: "work@example.com" },
    } as const;
    const first = await loadProviderUsageSummary({
      now: usageNow,
      auth: [auth],
      fetch: mockFetch as unknown as typeof fetch,
      config: { plugins: { enabled: false } } as never,
    });
    expect(first.providers[0]?.windows).not.toHaveLength(0);

    const transient = await loadProviderUsageSummary({
      now: usageNow + 10 * 60_000,
      force: true,
      auth: [
        {
          ...auth,
          token: "",
          resolutionIssue: {
            reason: "timeout",
            severity: "warning",
            title: "Claude timed out",
            message: "The provider did not respond in time. Retry the request.",
            action: "retry",
            actionLabel: "Retry",
            attention: true,
            detail: "OAuth refresh timed out.",
          },
        },
      ],
      fetch: mockFetch as unknown as typeof fetch,
      config: { plugins: { enabled: false } } as never,
    });

    expect(transient.providers[0]).toMatchObject({
      windows: first.providers[0]?.windows,
      stale: true,
      refreshIssue: {
        message: "OAuth refresh timed out.",
        issue: { reason: "timeout", action: "retry" },
      },
    });
    expect(transient.providers[0]?.error).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps an xAI sign-in's last good figures, marked old, when a later read fails", async () => {
    let fail = false;
    resolveProviderUsageSnapshotWithPlugin.mockImplementation(async (raw: unknown) => {
      const params = raw as { context: { fetchFn: typeof fetch } };
      const res = await params.context.fetchFn("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      if (!res.ok) {
        return {
          provider: "xai",
          displayName: "xAI",
          windows: [],
          error: `HTTP ${res.status}`,
        };
      }
      return {
        provider: "xai",
        displayName: "xAI",
        windows: [{ label: "Week", usedPercent: 64 }],
      };
    });
    const mockFetch = createProviderUsageFetch(async (url) => {
      expect(url).toContain("cli-chat-proxy.grok.com/v1/billing");
      if (fail) {
        return makeResponse(503, "unavailable");
      }
      return makeResponse(200, {
        config: {
          creditUsagePercent: 64,
          currentPeriod: { start: "2026-11-10T00:00:00Z", end: "2026-11-17T00:00:00Z" },
        },
      });
    });
    const auth = { provider: "xai", token: "grok-sign-in", profileId: "xai:default" } as const;
    const read = (now: number) =>
      loadProviderUsageSummary({
        now,
        force: true,
        auth: [auth],
        fetch: mockFetch as unknown as typeof fetch,
        config: { plugins: { enabled: false } } as never,
      });

    const first = await read(usageNow);
    expect(first.providers[0]).toMatchObject({
      provider: "xai",
      profileId: "xai:default",
      windows: [{ label: "Week", usedPercent: 64 }],
      stale: false,
    });

    fail = true;
    const later = await read(usageNow + 10 * 60_000);
    expect(later.providers[0]).toMatchObject({
      windows: first.providers[0]?.windows,
      stale: true,
      refreshIssue: { message: "HTTP 503" },
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("enforces floors before auth, skips expired tokens, and skips limit-reset reads", async () => {
    const limitResetCall: ProviderLimitResetCall = {
      method: "GET",
      url: "https://api.anthropic.com/api/oauth/limit-resets",
      headers: () => ({ "User-Agent": "test" }),
    };
    registerProviderLimitResets("anthropic", {
      calls: [limitResetCall],
      read: {
        call: limitResetCall,
        parse: () => ({ count: 1, use: "link", resets: [], readAt: usageNow }),
      },
    });

    const mockFetch = createProviderUsageFetch(async () => makeResponse(200, {}));
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValueOnce({
      provider: "anthropic",
      displayName: "Claude",
      windows: [],
      error: "HTTP 429: Too Many Requests",
      refreshIssue: {
        message: "HTTP 429: Too Many Requests",
        observedAt: usageNow,
        retryAt: usageNow + 30 * 60_000,
      },
    });

    // Seed an active 429 Retry-After in the orchestrator while skipping limit-reset reads.
    const first = await loadProviderUsageSummary({
      now: usageNow,
      providers: ["anthropic"],
      profileId: "anthropic:work",
      auth: [{ provider: "anthropic", profileId: "anthropic:work", token: "tok-first" }], // secret-scan-ok
      fetch: mockFetch as unknown as typeof fetch,
      config: { plugins: { enabled: false } } as never,
      awaitRefresh: true,
      noRefresh: true,
      skipLimitResets: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolveProviderUsageSnapshotWithPlugin).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(first.providers[0]?.refreshIssue?.retryAt).toBe(usageNow + 30 * 60_000);

    // Inside Retry-After: even with a rotated token, noRefresh returns the held snapshot before
    // resolving credentials or hitting orchestrator.load, keeping Retry-After and 429 backoff intact.
    const held = await loadProviderUsageSummary({
      now: usageNow + 10 * 60_000,
      providers: ["anthropic"],
      profileId: "anthropic:work",
      auth: [{ provider: "anthropic", profileId: "anthropic:work", token: "tok-rotated" }], // secret-scan-ok
      fetch: mockFetch as unknown as typeof fetch,
      config: { plugins: { enabled: false } } as never,
      awaitRefresh: true,
      noRefresh: true,
      skipLimitResets: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolveProviderUsageSnapshotWithPlugin).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(held.providers[0]?.refreshIssue?.retryAt).toBe(usageNow + 30 * 60_000);

    // Expired OAuth token with noRefresh returns empty without refreshing or touching the plugin/fetch.
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: {
            "anthropic:expired": {
              type: "oauth",
              provider: "anthropic",
              access: "expired-access-fixture", // secret-scan-ok: inert fixture
              refresh: "expired-refresh-fixture", // secret-scan-ok: inert fixture
              expires: Date.now() - 60_000,
            },
          },
        } as AuthProfileStore,
      },
    ]);
    const skippedExpired = await loadProviderUsageSummary({
      now: usageNow + 35 * 60_000,
      providers: ["anthropic"],
      profileId: "anthropic:expired",
      fetch: mockFetch as unknown as typeof fetch,
      config: { plugins: { enabled: false } } as never,
      awaitRefresh: true,
      noRefresh: true,
      skipLimitResets: true,
    });
    expect(skippedExpired).toEqual({ updatedAt: usageNow + 35 * 60_000, providers: [] });
    expect(resolveProviderUsageSnapshotWithPlugin).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();

    // Control check: without skipLimitResets, the same Anthropic account fires its limit-reset GET.
    await loadProviderUsageSummary({
      now: usageNow + 10 * 60_000,
      providers: ["anthropic"],
      profileId: "anthropic:work",
      auth: [{ provider: "anthropic", profileId: "anthropic:work", token: "tok-first" }], // secret-scan-ok
      fetch: mockFetch as unknown as typeof fetch,
      config: { plugins: { enabled: false } } as never,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("throws when fetch is unavailable", async () => {
    const previousFetch = globalThis.fetch;
    vi.stubGlobal("fetch", undefined);
    try {
      await expect(
        loadProviderUsageSummary({
          now: usageNow,
          auth: [{ provider: "xiaomi", token: "token-x" }],
          fetch: undefined,
        }),
      ).rejects.toThrow("fetch is not available");
    } finally {
      vi.stubGlobal("fetch", previousFetch);
    }
  });
});
