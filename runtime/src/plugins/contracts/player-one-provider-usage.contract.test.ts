import { describe, expect, it, vi } from "vitest";
import { resolveProviderUsageAuthWithPlugin, resolveProviderUsageSnapshotWithPlugin } from "../provider-runtime.js";

describe("player-one-provider usage hook contract", () => {
  it("resolves Vault-backed usage auth and fetches subscription usage even with plugins.enabled=false", async () => {
    const config = {
      plugins: { enabled: false },
      models: {
        providers: {
          "player-one-provider": {
            baseUrl: "https://providers.1p.dev/v1",
            api: "openai-completions" as const,
            models: [],
          },
        },
      },
    };

    const testClientKey = "test-p1-client";
    const resolveApiKey = vi.fn(async () => testClientKey);
    const auth = await resolveProviderUsageAuthWithPlugin({
      provider: "player-one-provider",
      config,
      env: {},
      context: {
        config,
        env: {},
        provider: "player-one-provider",
        resolveApiKey,
        resolveApiKeyFromConfigAndStore: vi.fn(),
        resolveOAuthToken: vi.fn(),
      },
    });
    expect(auth).toEqual({ token: testClientKey });

    const fetchFn = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            subscription: {
              name: "Pro",
              unlimited: false,
              blocked: false,
              windows: [
                {
                  id: "w-5h",
                  name: "5-hour",
                  period_seconds: 18000,
                  started: true,
                  blocked: false,
                  end_at: "2026-11-28T18:00:00Z",
                  dimensions: [
                    {
                      metric: "amount",
                      currency: "USD",
                      limit: 10,
                      used: 2,
                      remaining: 8,
                      used_percent: 20,
                      blocked: false,
                    },
                  ],
                },
              ],
            },
            concurrency: { limit: 0, current: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const snapshot = await resolveProviderUsageSnapshotWithPlugin({
      provider: "player-one-provider",
      config,
      env: {},
      context: {
        config,
        env: {},
        provider: "player-one-provider",
        token: testClientKey, // secret-scan-ok
        timeoutMs: 5000,
        fetchFn,
      },
    });

    expect(fetchFn).toHaveBeenCalledWith(
      "https://providers.1p.dev/v0/resource/plugins/cpa-key-billing/subscription",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(snapshot).toEqual({
      provider: "player-one-provider",
      displayName: "Player One",
      usageKind: "cpa-key-billing",
      plan: "Pro",
      windows: [
        {
          label: "5-hour",
          usedPercent: 20,
          resetAt: Date.parse("2026-11-28T18:00:00Z"),
        },
      ],
    });
  });

  it("refuses off-origin, non-443 port, and userinfo usage baseUrls without fetching under plugins.enabled=false", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    for (const badBaseUrl of [
      "https://providers.example.test",
      "https://providers.1p.dev:8443/v1",
      "https://user:secret@providers.1p.dev/v1", // pii-ok: synthetic hostile URL userinfo test fixture
      "http://providers.1p.dev",
    ]) {
      const config = {
        plugins: { enabled: false },
        models: {
          providers: {
            "player-one-provider": {
              baseUrl: badBaseUrl,
              api: "openai-completions" as const,
              models: [],
            },
          },
        },
      };

      const snapshot = await resolveProviderUsageSnapshotWithPlugin({
        provider: "player-one-provider",
        config,
        env: {},
        context: {
          config,
          env: {},
          provider: "player-one-provider",
          token: "sk-synth-usage-never-sent", // secret-scan-ok: synthetic test credential
          timeoutMs: 5000,
          fetchFn,
        },
      });

      expect(snapshot, badBaseUrl).toEqual({
        provider: "player-one-provider",
        displayName: "Player One",
        usageKind: "cpa-key-billing",
        windows: [],
      });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
