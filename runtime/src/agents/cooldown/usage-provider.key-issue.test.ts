import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import { loadProviderUsageSummary, resetProviderUsageSummaryCacheForTests } from "../../infra/provider-usage.load.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveAccountUsageProvider, setUsageLoaderForTests } from "./usage-provider.js";

const resolveProviderUsageSnapshotWithPlugin = vi.hoisted(() =>
  vi.fn(async (_params?: unknown): Promise<unknown> => null),
);

vi.mock("../../plugins/provider-runtime.js", () => ({
  resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
  resolveProviderUsageSnapshotWithPlugin,
}));

const NOW = Date.UTC(2026, 10, 30, 20, 0, 0);
const cfg = { plugins: { enabled: false } } as PlayerOneConfig;

/**
 * Review P3-1 of #677: the cooldown reader and the usage reads share one orchestrator entry per account
 * (`profile:<id>`), so the snapshot a cooldown read commits is the one the header shows until the next read is due.
 * A bad key read by the cooldown path must therefore be described as a key's problem there too.
 */
describe("a stored key's failed read from the cooldown path (B-5b)", () => {
  beforeEach(() => {
    resetProviderUsageSummaryCacheForTests();
    setUsageLoaderForTests(null);
    resolveProviderUsageSnapshotWithPlugin.mockReset();
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValue({
      provider: "kimi",
      displayName: "Kimi Code",
      windows: [],
      error: "HTTP 401: invalid key",
    });
  });

  it("asks the header for a new key, not a reconnect, on its next look", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "kimi:default": { type: "api_key", provider: "kimi", key: "kimi-bad-key" } }, // secret-scan-ok: inert fixture
      usageStats: {},
    };
    const meter = resolveAccountUsageProvider({ provider: "kimi", profileId: "kimi:default", store, cfg });
    await meter?.getUsageNow(NOW);
    expect(resolveProviderUsageSnapshotWithPlugin).toHaveBeenCalledTimes(1);

    // The header's own read of the same key a few seconds later, before even the first-read retry (15 s) is due:
    // it gets the snapshot the cooldown read committed.
    const headerAuth: ProviderAuth = {
      provider: "kimi",
      token: "kimi-bad-key", // secret-scan-ok: inert fixture
      profileId: "kimi:default",
      credentialType: "api_key",
    };
    const summary = await loadProviderUsageSummary({ now: NOW + 5_000, auth: [headerAuth], config: cfg });

    expect(resolveProviderUsageSnapshotWithPlugin).toHaveBeenCalledTimes(1);
    const kimi = summary.providers.find((p) => p.profileId === "kimi:default");
    expect(kimi?.issue?.action).toBe("replace_credential");
  });
});
