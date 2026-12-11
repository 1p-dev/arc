import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
} from "../../src/agents/auth-profiles.js";
import { usageMeterStrategy } from "../../src/agents/cooldown/strategies/usage-meter.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../src/agents/providers/virtual-account-adapter.js";
import {
  resetRouterManagementHoldsForTests,
  ROUTER_REJECTED_KEY_HOLD_MS,
} from "../../src/gateway/router-panel/management-hold.js";
import type { ProviderAuth } from "../../src/infra/provider-usage.auth.js";
import {
  loadProviderUsageSummary,
  resetProviderUsageSummaryCacheForTests,
} from "../../src/infra/provider-usage.load.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import cliproxyPlugin from "./index.js";
import { resetCliProxyQuotaCacheForTests } from "./src/usage.js";
import { createCliProxyVirtualAccountAdapter } from "./src/virtual-account-adapter.js";

vi.mock("../../src/plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../src/plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([cliproxyPlugin]);

const ROOT = "https://router.example.test";
const MANAGEMENT_KEY = "test-management-key"; // secret-scan-ok: inert fixture
const CLIENT_KEY = "test-cliproxy-client-key"; // secret-scan-ok: inert fixture
const MINUTE_MS = 60_000;
const TEN_MINUTES_MS = 10 * MINUTE_MS;

async function flushBackgroundRefresh(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function routerAuths(
  accounts: Array<{ ref: string; type: "claude" | "codex" | "antigravity" | "kimi" | "xai"; prefix: string }>,
): ProviderAuth[] {
  const labels = {
    claude: "Claude",
    codex: "ChatGPT",
    antigravity: "Antigravity",
    kimi: "Kimi Code",
    xai: "Grok",
  } as const;
  const upstreamByType = {
    claude: "anthropic",
    codex: "openai-codex",
    antigravity: "google-antigravity",
    kimi: "kimi",
    xai: "xai",
  } as const;
  return accounts.map((account) => {
    const upstreamProvider = upstreamByType[account.type];
    return {
      provider: upstreamProvider,
      token: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      profileId: `cliproxy:${account.prefix}`,
      viaLabel: "CLIProxyAPI",
      account: {
        name: account.prefix,
        planLabel: labels[account.type],
      },
      credentialType: "oauth" as const,
      virtualAccount: {
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: account.prefix,
          ref: account.ref,
          label: "CLIProxyAPI",
        },
        connectionProviderId: "cliproxy",
        baseUrl: ROOT,
        routerRoot: ROOT,
        upstreamProvider,
        accountKind: "subscription" as const,
        accountTypeHint: account.type,
        planHint: labels[account.type],
      },
    };
  });
}

function setDerivedStore(prefixes: string[]): void {
  const profiles: Record<string, unknown> = {
    "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
  };
  for (const prefix of prefixes) {
    profiles[`cliproxy:${prefix}`] = {
      type: "api_key",
      provider: "cliproxy",
      key: CLIENT_KEY,
      metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: prefix },
    };
  }
  replaceRuntimeAuthProfileStoreSnapshots([{ store: { version: 1, profiles } as AuthProfileStore }]);
}

beforeEach(() => {
  resetProviderUsageSummaryCacheForTests();
  resetRouterManagementHoldsForTests();
  resetCliProxyQuotaCacheForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
});

afterEach(() => {
  resetProviderUsageSummaryCacheForTests();
  resetRouterManagementHoldsForTests();
  resetCliProxyQuotaCacheForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  clearVirtualAccountAdaptersForTests();
});

describe("router account usage through ProviderUsageOrchestrator and the real cliproxy plugin (T-aefecd2d6b9a)", () => {
  it("reads straight away when none is held, never reads on page load, and refreshes every 10 minutes", async () => {
    const t0 = Date.parse("2026-12-01T22:00:00Z");
    setDerivedStore(["a1"]);

    const calls: string[] = [];
    let claudeUtilization = 18;
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v8/management/credentials") {
        calls.push(url.pathname);
        return json({
          files: [
            { auth_index: "idx-a1", provider: "claude", account_type: "oauth", label: "claude-1", status: "active" },
          ],
        });
      }
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { url?: string }) : undefined;
      if (body?.url?.endsWith("/api/oauth/profile")) {
        calls.push("/api/oauth/profile");
        return json({
          status_code: 200,
          body: JSON.stringify({ account: { has_claude_max: true } }),
        });
      }
      calls.push(url.pathname);
      return json({
        status_code: 200,
        body: JSON.stringify({
          five_hour: { utilization: claudeUtilization, resets_at: "2026-12-02T01:00:00Z" },
          seven_day: { utilization: 42, resets_at: "2026-12-07T00:00:00Z" },
        }),
      });
    }) as unknown as typeof fetch;

    const auth = routerAuths([{ ref: "idx-a1", type: "claude", prefix: "a1" }]);

    // 1. Cold start: no reading held -> reads immediately (usage + cached one-time Claude profile read).
    const first = await loadProviderUsageSummary({ config: {}, now: t0, auth, fetch: fetchFn });
    const a1First = first.providers.filter((p) => p.profileId === "cliproxy:a1");
    expect(a1First).toHaveLength(1); // Never duplicated by withRouterDerivedUsage.
    expect(a1First[0]?.usageKind).toBeUndefined();
    expect(a1First[0]?.windows).toEqual([
      { label: "5h", usedPercent: 18, resetAt: Date.parse("2026-12-02T01:00:00Z") },
      { label: "Week", usedPercent: 42, resetAt: Date.parse("2026-12-07T00:00:00Z") },
    ]);
    expect(calls).toEqual(["/v8/management/requests/api-call", "/api/oauth/profile"]);

    // 2. Page reload 30 seconds later (non-forced): zero network calls (neither router nor vendor).
    const reload = await loadProviderUsageSummary({ config: {}, now: t0 + 30_000, force: false, auth, fetch: fetchFn });
    expect(reload.providers.find((p) => p.profileId === "cliproxy:a1")?.windows[0]?.usedPercent).toBe(18);
    expect(calls).toHaveLength(2);

    // 3. 2-minute poll: credentials list runs, but vendor api-call stays within its 10-minute floor.
    await loadProviderUsageSummary({ config: {}, now: t0 + 2 * MINUTE_MS, force: false, auth, fetch: fetchFn });
    expect(calls.filter((p) => p === "/v8/management/requests/api-call")).toHaveLength(1);
    expect(calls.filter((p) => p === "/api/oauth/profile")).toHaveLength(1);

    // 4. At 9m59s: still within the 10-minute floor.
    await loadProviderUsageSummary({
      config: {},
      now: t0 + TEN_MINUTES_MS - 1_000,
      force: false,
      auth,
      fetch: fetchFn,
    });
    expect(calls.filter((p) => p === "/v8/management/requests/api-call")).toHaveLength(1);

    // 5. At 10m: vendor usage api-call runs again on schedule; profile stays cached.
    claudeUtilization = 27;
    await loadProviderUsageSummary({ config: {}, now: t0 + TEN_MINUTES_MS, force: false, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(calls.filter((p) => p === "/v8/management/requests/api-call")).toHaveLength(2);
    expect(calls.filter((p) => p === "/api/oauth/profile")).toHaveLength(1);
    // Settled cached reading reflects the new value on the next read.
    const afterRefresh = await loadProviderUsageSummary({
      config: {},
      now: t0 + TEN_MINUTES_MS + 1_000,
      force: false,
      auth,
      fetch: fetchFn,
    });
    expect(afterRefresh.providers.find((p) => p.profileId === "cliproxy:a1")?.windows[0]?.usedPercent).toBe(27);
  });

  it("backs off on vendor 429 by doubling the 10 min (or honoring Retry-After) while keeping stale last-good windows", async () => {
    const t0 = Date.parse("2026-12-01T22:00:00Z");
    const auth = routerAuths([{ ref: "idx-a1", type: "claude", prefix: "a1" }]);

    let apiCalls = 0;
    let profileCalls = 0;
    let nextResponse: () => Response = () =>
      json({
        status_code: 200,
        body: JSON.stringify({
          five_hour: { utilization: 22, resets_at: "2026-12-02T01:00:00Z" },
          seven_day: { utilization: 55, resets_at: "2026-12-07T00:00:00Z" },
        }),
      });
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v8/management/credentials") {
        return json({ files: [] });
      }
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { url?: string }) : undefined;
      if (body?.url?.endsWith("/api/oauth/profile")) {
        profileCalls += 1;
        return json({ status_code: 200, body: JSON.stringify({ account: { has_claude_pro: true } }) });
      }
      apiCalls += 1;
      return nextResponse();
    }) as unknown as typeof fetch;

    // Initial successful read at t0.
    await loadProviderUsageSummary({ config: {}, now: t0, auth, fetch: fetchFn });
    expect(apiCalls).toBe(1);
    expect(profileCalls).toBe(1);

    // At t0 + 10m, vendor answers 429 with no Retry-After -> backs off 20m (doubles 10m).
    nextResponse = () => json({ status_code: 429, body: JSON.stringify({ error: "throttled" }) });
    await loadProviderUsageSummary({ config: {}, now: t0 + TEN_MINUTES_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(2);

    // At t0 + 20m (10m after 429): must NOT retry yet; retains last-good windows marked stale.
    const backedOff = await loadProviderUsageSummary({ config: {}, now: t0 + 20 * MINUTE_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(2);
    const a1Stale = backedOff.providers.find((p) => p.profileId === "cliproxy:a1");
    expect(a1Stale).toMatchObject({
      stale: true,
      nextRefreshAt: t0 + 30 * MINUTE_MS,
      refreshIssue: { message: "HTTP 429" },
      windows: [
        { label: "5h", usedPercent: 22, resetAt: Date.parse("2026-12-02T01:00:00Z") },
        { label: "Week", usedPercent: 55, resetAt: Date.parse("2026-12-07T00:00:00Z") },
      ],
    });

    // At t0 + 30m (20m after 429): retries; vendor answers 429 with Retry-After: 3000 (50m).
    nextResponse = () =>
      json({ status_code: 429, header: { "Retry-After": ["3000"] }, body: JSON.stringify({ error: "throttled" }) });
    await loadProviderUsageSummary({ config: {}, now: t0 + 30 * MINUTE_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(3);

    // At t0 + 70m (40m after second 429, still before 50m Retry-After): must NOT retry yet.
    await loadProviderUsageSummary({ config: {}, now: t0 + 70 * MINUTE_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(3);

    // At t0 + 80m (50m after second 429): retries and recovers.
    nextResponse = () =>
      json({
        status_code: 200,
        body: JSON.stringify({ five_hour: { utilization: 10, resets_at: "2026-12-02T01:00:00Z" } }),
      });
    await loadProviderUsageSummary({ config: {}, now: t0 + 80 * MINUTE_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(4);
    expect(profileCalls).toBe(1);
  });

  it("marks vendor 401 Signed out, keeps stale last-good windows, and does not retry until the next 10-min slot", async () => {
    const t0 = Date.parse("2026-12-01T22:00:00Z");
    const auth = routerAuths([{ ref: "idx-a1", type: "claude", prefix: "a1" }]);

    let apiCalls = 0;
    let profileCalls = 0;
    let statusCode = 200;
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v8/management/credentials") {
        return json({ files: [] });
      }
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { url?: string }) : undefined;
      if (body?.url?.endsWith("/api/oauth/profile")) {
        profileCalls += 1;
        return json({ status_code: 200, body: JSON.stringify({ account: { has_claude_pro: true } }) });
      }
      apiCalls += 1;
      if (statusCode === 401) {
        return json({ status_code: 401, body: JSON.stringify({ error: "unauthorized" }) });
      }
      return json({
        status_code: 200,
        body: JSON.stringify({ five_hour: { utilization: 35, resets_at: "2026-12-02T01:00:00Z" } }),
      });
    }) as unknown as typeof fetch;

    // First good read at t0.
    await loadProviderUsageSummary({ config: {}, now: t0, auth, fetch: fetchFn });
    expect(apiCalls).toBe(1);
    expect(profileCalls).toBe(1);

    // Vendor returns 401 at t0 + 10m.
    statusCode = 401;
    await loadProviderUsageSummary({ config: {}, now: t0 + TEN_MINUTES_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(2);

    // Within the next 10-min slot (even at +15s or +5m or forced): no retry; stale windows + needs-sign-in kept.
    const held = await loadProviderUsageSummary({
      config: {},
      now: t0 + TEN_MINUTES_MS + 15_000,
      force: true,
      auth,
      fetch: fetchFn,
    });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(2);
    expect(held.providers.find((p) => p.profileId === "cliproxy:a1")).toMatchObject({
      stale: true,
      status: "needs-sign-in",
      refreshIssue: { message: "Signed out", retryAt: t0 + 2 * TEN_MINUTES_MS },
      windows: [{ label: "5h", usedPercent: 35, resetAt: Date.parse("2026-12-02T01:00:00Z") }],
    });

    // At t0 + 20m (next slot): retries.
    await loadProviderUsageSummary({ config: {}, now: t0 + 2 * TEN_MINUTES_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(apiCalls).toBe(3);
  });

  it("never retries an outer management 401 across the router and multiple derived accounts (1 network call total)", async () => {
    const t0 = Date.parse("2026-12-01T22:00:00Z");
    const auth = routerAuths([
      { ref: "idx-a1", type: "claude", prefix: "a1" },
      { ref: "idx-a3", type: "claude", prefix: "a3" },
      { ref: "idx-a6", type: "codex", prefix: "a6" },
    ]);
    const rawFetch = vi.fn(async () => json({ error: "invalid management key" }, 401)) as unknown as typeof fetch;

    const first = await loadProviderUsageSummary({ config: {}, now: t0, auth, fetch: rawFetch });
    expect(rawFetch).toHaveBeenCalledTimes(1);
    for (const snap of first.providers) {
      expect(snap).toMatchObject({
        error: "Management key rejected",
        refreshIssue: { retryAt: t0 + ROUTER_REJECTED_KEY_HOLD_MS },
      });
    }

    // Subsequent loads (fast retry window, 2m, 10m, forced, 6h) must send zero additional requests.
    await loadProviderUsageSummary({ config: {}, now: t0 + 15_000, auth, fetch: rawFetch });
    await loadProviderUsageSummary({ config: {}, now: t0 + 2 * MINUTE_MS, auth, fetch: rawFetch });
    await loadProviderUsageSummary({ config: {}, now: t0 + TEN_MINUTES_MS, force: true, auth, fetch: rawFetch });
    await loadProviderUsageSummary({ config: {}, now: t0 + 6 * 60 * MINUTE_MS, auth, fetch: rawFetch });
    expect(rawFetch).toHaveBeenCalledTimes(1);
  });

  it("benches a derived router account on a fresh 100% window through the same usage-meter strategy as a direct account", async () => {
    const t0 = Date.parse("2026-12-01T22:00:00Z");
    const resetAt = Date.parse("2026-12-02T01:00:00Z");
    const auth = routerAuths([{ ref: "idx-a1", type: "claude", prefix: "a1" }]);
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v8/management/credentials") {
        return json({ files: [] });
      }
      return json({
        status_code: 200,
        body: JSON.stringify({
          five_hour: { utilization: 100, resets_at: "2026-12-02T01:00:00Z" },
          seven_day: { utilization: 40, resets_at: "2026-12-07T00:00:00Z" },
        }),
      });
    }) as unknown as typeof fetch;

    const summary = await loadProviderUsageSummary({ config: {}, now: t0, auth, fetch: fetchFn });
    const a1 = summary.providers.find((p) => p.profileId === "cliproxy:a1");
    expect(a1?.status).toBe("blocked");
    expect(
      usageMeterStrategy.evaluate({
        providerId: "cliproxy",
        providerType: "cliproxy",
        now: t0,
        usage: a1 ?? null,
      }),
    ).toEqual({ until: resetAt, reason: "5h-limit" });
  });

  it("orchestrates Antigravity (omitting disabled 3p-5h while staying active), Kimi, and Grok/xAI on the same 10-minute schedule with zero reads on page load", async () => {
    const t0 = Date.parse("2026-12-02T09:44:00Z");
    setDerivedStore(["a2", "a7", "a8"]);

    const apiCalls: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v8/management/credentials") {
        return json({
          files: [
            {
              auth_index: "idx-ag",
              provider: "antigravity",
              account_type: "oauth",
              status: "active",
              project_id: "proj-a2",
            },
            { auth_index: "idx-kimi", provider: "kimi", account_type: "oauth", status: "active" },
            { auth_index: "idx-xai", provider: "xai", account_type: "oauth", status: "active" },
          ],
        });
      }
      const body = JSON.parse(String(init?.body)) as { url: string };
      apiCalls.push(body.url);
      if (body.url.includes("retrieveUserQuotaSummary")) {
        return json({
          status_code: 200,
          body: JSON.stringify({
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [{ window: "5h", remainingFraction: 0.75, resetTime: "2026-12-02T12:42:24Z" }],
              },
              {
                displayName: "Claude and GPT models",
                buckets: [
                  { window: "weekly", remainingFraction: 0, resetTime: "2026-12-03T23:31:07Z" },
                  { window: "5h", disabled: true, remainingFraction: 1 },
                ],
              },
            ],
          }),
        });
      }
      if (body.url.includes("loadCodeAssist")) {
        return json({
          status_code: 200,
          body: JSON.stringify({ paidTier: { id: "g1-ultra-tier", name: "Google AI Ultra" } }),
        });
      }
      if (body.url.includes("api.kimi.com/coding/v1/usages")) {
        return json({
          status_code: 200,
          body: JSON.stringify({ usage: { used: 20, limit: 100, reset_time: "2026-12-08T00:00:00Z" } }),
        });
      }
      if (body.url.includes("api.kimi.com/coding/v1/me")) {
        return json({ status_code: 200, body: JSON.stringify({ user_id: "u1", user_level_name: "Pro" }) });
      }
      if (body.url.includes("cli-chat-proxy.grok.com/v1/billing")) {
        return json({
          status_code: 200,
          body: JSON.stringify({
            config: {
              creditUsagePercent: 12,
              currentPeriod: { type: "weekly", start: "2026-11-30T00:00:00Z", end: "2026-12-07T00:00:00Z" },
            },
          }),
        });
      }
      return json({ status_code: 200, body: JSON.stringify({}) });
    }) as unknown as typeof fetch;

    const auth = routerAuths([
      { ref: "idx-ag", type: "antigravity", prefix: "a2" },
      { ref: "idx-kimi", type: "kimi", prefix: "a7" },
      { ref: "idx-xai", type: "xai", prefix: "a8" },
    ]);

    const first = await loadProviderUsageSummary({ config: {}, now: t0, auth, fetch: fetchFn });
    const a2 = first.providers.find((p) => p.profileId === "cliproxy:a2");
    const a7 = first.providers.find((p) => p.profileId === "cliproxy:a7");
    const a8 = first.providers.find((p) => p.profileId === "cliproxy:a8");
    expect(a2).toMatchObject({
      plan: "Google AI Ultra",
      status: "active",
      windows: [
        { label: "Gemini Models · 5h", usedPercent: 25, accountWide: false },
        { label: "Claude and GPT models · Week", usedPercent: 100, blocked: true, accountWide: false },
      ],
    });
    expect(a7).toMatchObject({
      plan: "Pro",
      status: "active",
      windows: [{ label: "Week", usedPercent: 20 }],
    });
    expect(a8).toMatchObject({
      status: "active",
      windows: [{ label: "Week", usedPercent: 12 }],
    });

    const callsAfterFirst = apiCalls.length;
    // Page reload 30 seconds later must trigger zero vendor api-call reads.
    await loadProviderUsageSummary({ config: {}, now: t0 + 30_000, force: false, auth, fetch: fetchFn });
    expect(apiCalls).toHaveLength(callsAfterFirst);
  });

  it("refreshes a Claude router account's plan immediately on a usage reset (Max 5x -> Max 20x) and on force refresh within the 6h cache window", async () => {
    const t0 = Date.parse("2026-12-11T09:10:00Z");
    setDerivedStore(["a8"]);

    let profileCalls = 0;
    let tier = "default_claude_max_5x";
    let fiveHour: { utilization: number; resets_at?: string } = {
      utilization: 45,
      resets_at: "2026-12-11T14:00:00Z",
    };
    let sevenDay: { utilization: number; resets_at?: string } = {
      utilization: 60,
      resets_at: "2026-12-17T00:00:00Z",
    };

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v8/management/credentials") {
        return json({ files: [] });
      }
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { url?: string }) : undefined;
      if (body?.url?.endsWith("/api/oauth/profile")) {
        profileCalls += 1;
        return json({
          status_code: 200,
          body: JSON.stringify({
            account: { has_claude_max: true, has_claude_pro: false },
            organization: { organization_type: "claude_max", rate_limit_tier: tier },
          }),
        });
      }
      return json({
        status_code: 200,
        body: JSON.stringify({ five_hour: fiveHour, seven_day: sevenDay }),
      });
    }) as unknown as typeof fetch;

    const auth = routerAuths([{ ref: "idx-a8", type: "claude", prefix: "a8" }]);

    // 1. Initial read captures Claude Max 5x at t0.
    const first = await loadProviderUsageSummary({ config: {}, now: t0, auth, fetch: fetchFn });
    expect(first.providers.find((p) => p.profileId === "cliproxy:a8")).toMatchObject({
      plan: "Claude Max 5x",
      planObservedAt: t0,
    });
    expect(profileCalls).toBe(1);

    // 2. 10m later, normal utilization growth stays on cached plan (zero extra profile call).
    fiveHour = { utilization: 55, resets_at: "2026-12-11T14:00:00Z" };
    await loadProviderUsageSummary({ config: {}, now: t0 + TEN_MINUTES_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(profileCalls).toBe(1);

    // 3. 20m later (well inside 6h TTL), account upgrades to Max 20x and usage resets to 0%/0%.
    tier = "default_claude_max_20x";
    fiveHour = { utilization: 0 };
    sevenDay = { utilization: 0 };
    await loadProviderUsageSummary({ config: {}, now: t0 + 2 * TEN_MINUTES_MS, auth, fetch: fetchFn });
    await flushBackgroundRefresh();
    expect(profileCalls).toBe(2);
    const afterUpgrade = await loadProviderUsageSummary({
      config: {},
      now: t0 + 2 * TEN_MINUTES_MS + 1_000,
      auth,
      fetch: fetchFn,
    });
    expect(afterUpgrade.providers.find((p) => p.profileId === "cliproxy:a8")).toMatchObject({
      plan: "Claude Max 20x",
      planObservedAt: t0 + 2 * TEN_MINUTES_MS,
    });

    // 4. Explicit force refresh bypasses the 6h cache even with unchanged 0%/0% windows.
    tier = "default_claude_max_5x";
    const forced = await loadProviderUsageSummary({
      config: {},
      now: t0 + 2 * TEN_MINUTES_MS + 60_000,
      force: true,
      auth,
      fetch: fetchFn,
    });
    expect(profileCalls).toBe(3);
    expect(forced.providers.find((p) => p.profileId === "cliproxy:a8")).toMatchObject({
      plan: "Claude Max 5x",
      planObservedAt: t0 + 2 * TEN_MINUTES_MS + 60_000,
    });
  });

  it("gates the router daily plan backstop so a 403 /api/oauth/profile does not hammer every 10 minutes when fetchedAt >= 24h", async () => {
    const t0 = Date.parse("2026-12-11T10:00:00Z");
    const staleFetchedAt = t0 - 25 * 60 * 60 * 1000;
    let profileCalls = 0;

    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth-files")) {
        return json({
          files: [
            {
              auth_index: "idx-a8",
              type: "claude",
              status: "active",
              email: "d3@example.com",
            },
          ],
        });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { url?: string };
      if (parsed.url?.includes("/api/oauth/profile")) {
        profileCalls += 1;
        return json({ status_code: 403, body: JSON.stringify({ error: "forbidden" }) });
      }
      return json({
        status_code: 200,
        body: JSON.stringify({
          five_hour: { utilization: 25, resets_at: "2026-12-11T15:00:00Z" },
          seven_day: { utilization: 10, resets_at: "2026-12-18T10:00:00Z" },
        }),
      });
    }) as unknown as typeof fetch;

    const auth = routerAuths([{ ref: "idx-a8", type: "claude", prefix: "a8" }]).map((entry) => ({
      ...entry,
      account: {
        ...entry.account,
        plan: "Claude Max 5x",
        fetchedAt: staleFetchedAt,
      },
    }));

    // 6 polls across 1 hour (t0, +10m, +20m, +30m, +40m, +50m): the daily backstop triggers once at t0,
    // then the 30-min miss cache holds so at most 2 profile calls occur in 60 min (<= 1 per 30 min).
    for (let i = 0; i < 6; i += 1) {
      await loadProviderUsageSummary({ config: {}, now: t0 + i * TEN_MINUTES_MS, auth, fetch: fetchFn });
      await flushBackgroundRefresh();
    }
    expect(profileCalls).toBeLessThanOrEqual(2);
  });
});
