import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { applyProviderCooldownOnFailure } from "./evaluate.js";
import {
  closeCooldownStore,
  getActiveCooldown,
  setCooldown,
  setCooldownDbPathForTests,
} from "./store.js";
import type { RateLimitEvent, UsageProvider } from "./types.js";
import { setUsageLoaderForTests } from "./usage-provider.js";

const NOW = 1_700_000_000_000;
const WEEK = NOW + 5 * 24 * 60 * 60_000;

const maxed: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Week", usedPercent: 100, resetAt: WEEK }],
};
const underLimit: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "Week", usedPercent: 40, resetAt: WEEK }],
};

/** A usage provider that returns a fixed snapshot (no throttle in the way). */
function fakeUsage(snapshot: ProviderUsageSnapshot | null): UsageProvider {
  return { getUsageNow: async () => snapshot };
}

function events(...ats: number[]): RateLimitEvent[] {
  return ats.map((at) => ({ at }));
}

describe("applyProviderCooldownOnFailure", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-evaluate-"));
    setCooldownDbPathForTests(path.join(root, "cooldowns.db"));
  });

  afterEach(() => {
    closeCooldownStore();
    setCooldownDbPathForTests(null);
    setUsageLoaderForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("cools a meter provider ONLY when a fresh read confirms 100%", async () => {
    const active = await applyProviderCooldownOnFailure(
      { providerId: "anthropic", providerType: "anthropic", now: NOW },
      fakeUsage(maxed),
    );
    expect(active).toMatchObject({ providerId: "anthropic", until: WEEK, reason: "weekly-limit" });
    expect(getActiveCooldown("anthropic", NOW)?.until).toBe(WEEK);
  });

  it("does NOT cool a meter provider when the fresh read is under the limit", async () => {
    const active = await applyProviderCooldownOnFailure(
      { providerId: "anthropic", providerType: "anthropic", now: NOW },
      fakeUsage(underLimit),
    );
    expect(active).toBeNull();
    expect(getActiveCooldown("anthropic", NOW)).toBeNull();
  });

  it("does NOT cool when the fresh read could not be obtained (null snapshot)", async () => {
    const active = await applyProviderCooldownOnFailure(
      { providerId: "anthropic", providerType: "anthropic", now: NOW },
      fakeUsage(null),
    );
    expect(active).toBeNull();
  });

  it("lifts a meter cooldown when a fresh read disproves the limit", async () => {
    setCooldown("anthropic", { until: WEEK, reason: "weekly-limit", scope: "Week" }, NOW);
    await applyProviderCooldownOnFailure(
      { providerId: "anthropic", providerType: "anthropic", now: NOW + 1 },
      fakeUsage(underLimit),
    );
    expect(getActiveCooldown("anthropic", NOW + 1)).toBeNull();
  });

  it("does NOT lift a generic cooldown on a meter read", async () => {
    setCooldown(
      "anthropic",
      { until: NOW + 60 * 60_000, reason: "rate-limit-burst", scope: "rate-limit" },
      NOW,
    );
    await applyProviderCooldownOnFailure(
      { providerId: "anthropic", providerType: "anthropic", now: NOW + 1 },
      fakeUsage(underLimit),
    );
    expect(getActiveCooldown("anthropic", NOW + 1)?.reason).toBe("rate-limit-burst");
  });

  it("does NOT lift a meter cooldown on an inconclusive (null) read", async () => {
    setCooldown("anthropic", { until: WEEK, reason: "weekly-limit", scope: "Week" }, NOW);
    await applyProviderCooldownOnFailure(
      { providerId: "anthropic", providerType: "anthropic", now: NOW + 1 },
      fakeUsage(null),
    );
    expect(getActiveCooldown("anthropic", NOW + 1)?.reason).toBe("weekly-limit");
  });

  it("cools a non-meter provider on a genuine rate-limit burst", async () => {
    const active = await applyProviderCooldownOnFailure(
      {
        providerId: "openrouter",
        providerType: "openrouter",
        now: NOW,
        rateLimitEvents: events(NOW - 60_000, NOW - 30_000, NOW),
      },
      null,
    );
    expect(active).toMatchObject({ providerId: "openrouter", reason: "rate-limit-burst" });
  });

  it("does not cool a non-meter provider below the burst threshold", async () => {
    const active = await applyProviderCooldownOnFailure(
      { providerId: "openrouter", providerType: "openrouter", now: NOW, rateLimitEvents: events(NOW) },
      null,
    );
    expect(active).toBeNull();
  });

  it("resolves the provider's own usage provider when none is injected (meter path)", async () => {
    setUsageLoaderForTests(async () => ({ updatedAt: 0, providers: [maxed] }));
    const active = await applyProviderCooldownOnFailure({
      providerId: "anthropic",
      providerType: "anthropic",
      now: NOW,
    });
    expect(active?.reason).toBe("weekly-limit");
  });

  it("resolves to the generic path for a provider with no usage meter", async () => {
    const active = await applyProviderCooldownOnFailure({
      providerId: "openrouter",
      providerType: "openrouter",
      now: NOW,
      rateLimitEvents: events(NOW - 1000, NOW - 500, NOW),
    });
    expect(active?.reason).toBe("rate-limit-burst");
  });
});
