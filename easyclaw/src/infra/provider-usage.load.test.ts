import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../test-utils/provider-usage-fetch.js";
import {
  loadProviderUsageSummary,
  resetProviderUsageSummaryCacheForTests,
} from "./provider-usage.load.js";
import { ignoredErrors } from "./provider-usage.shared.js";
import {
  loadUsageWithAuth,
  type ProviderUsageAuth,
  usageNow,
} from "./provider-usage.test-support.js";

type ProviderAuth = ProviderUsageAuth<typeof loadProviderUsageSummary>;

const resolveProviderUsageSnapshotWithPlugin = vi.hoisted(() => vi.fn(async () => null));

vi.mock("../plugins/provider-runtime.js", () => ({
  resolveProviderUsageSnapshotWithPlugin,
}));

describe("provider-usage.load", () => {
  beforeEach(() => {
    resetProviderUsageSummaryCacheForTests();
    resolveProviderUsageSnapshotWithPlugin.mockReset();
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValue(null);
  });

  it("loads supported snapshots without calling Gemini usage", async () => {
    const mockFetch = createProviderUsageFetch(async (url) => {
      if (url.includes("api.github.com/copilot_internal/user")) {
        return makeResponse(200, {
          quota_snapshots: { chat: { percent_remaining: 80 } },
          copilot_plan: "Copilot Pro",
        });
      }
      if (url.includes("cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels")) {
        return makeResponse(200, {
          models: {
            "gemini-2.5-pro": {
              quotaInfo: { remainingFraction: 0.4, resetTime: "2026-01-08T01:00:00Z" },
            },
          },
        });
      }
      if (url.includes("cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota")) {
        return makeResponse(200, {
          buckets: [{ modelId: "gemini-2.5-pro", remainingFraction: 0.6 }],
        });
      }
      if (url.includes("chatgpt.com/backend-api/wham/usage")) {
        return makeResponse(200, {
          rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 10800 } },
          plan_type: "Plus",
        });
      }
      return makeResponse(404, "not found");
    });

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
    expect(
      summary.providers.find((provider) => provider.provider === "github-copilot")?.windows,
    ).toEqual([{ label: "Chat", usedPercent: 20 }]);
    expect(
      mockFetch.mock.calls.some(([input]) => String(input).includes("cloudcode-pa.googleapis.com")),
    ).toBe(false);
    expect(
      summary.providers.find((provider) => provider.provider === "openai-codex")?.windows[0]?.label,
    ).toBe("3h");
    expect(summary.providers.find((provider) => provider.provider === "xiaomi")?.windows).toEqual(
      [],
    );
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
    const mockFetch = createProviderUsageFetch(async (url) => {
      if (url.includes("api.anthropic.com/api/oauth/usage")) {
        return makeResponse(500, "boom");
      }
      return makeResponse(404, "not found");
    });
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

  it("renders a signed-out chip for a known account with no resolvable token", async () => {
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
      error: "Signed out",
      issue: {
        reason: "auth",
        action: "reconnect",
        attention: true,
      },
    });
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
          resolutionIssue: {
            reason: "auth_permanent",
            severity: "error",
            title: "Claude credentials rejected",
            message: "Reconnect this Claude account under Settings → Providers.",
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
