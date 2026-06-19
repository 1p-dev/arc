import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { noteProviderRateLimitAsync } from "./on-failure.js";
import { resetRateLimitLogForTests } from "./rate-limit-log.js";
import {
  closeCooldownStore,
  getActiveCooldown,
  setCooldownDbPathForTests,
} from "./store.js";
import { setUsageLoaderForTests } from "./usage-provider.js";

const NOW = 1_700_000_000_000;

function claudeUsage(usedPercent: number): ProviderUsageSnapshot {
  return {
    provider: "anthropic",
    displayName: "Claude",
    windows: [{ label: "Week", usedPercent, resetAt: NOW + 1_000_000 }],
  };
}

describe("noteProviderRateLimit (trigger)", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-onfailure-"));
    setCooldownDbPathForTests(path.join(root, "cooldowns.db"));
  });

  afterEach(() => {
    closeCooldownStore();
    setCooldownDbPathForTests(null);
    setUsageLoaderForTests(null);
    resetRateLimitLogForTests();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("ignores a transient throttle (no cooldown, nothing recorded)", async () => {
    await noteProviderRateLimitAsync({ provider: "openrouter", error: new Error("Rate limited"), now: NOW });
    expect(getActiveCooldown("openrouter", NOW)).toBeNull();
  });

  it("ignores non-rate-limit failures (timeout)", async () => {
    await noteProviderRateLimitAsync({ provider: "openrouter", error: new Error("request timed out"), now: NOW });
    expect(getActiveCooldown("openrouter", NOW)).toBeNull();
  });

  it("cools a generic provider after a burst of genuine rate-limits", async () => {
    for (const t of [NOW - 2000, NOW - 1000, NOW]) {
      await noteProviderRateLimitAsync({ provider: "openrouter", error: new Error("Rate limit exceeded"), now: t });
    }
    expect(getActiveCooldown("openrouter", NOW)?.reason).toBe("rate-limit-burst");
  });

  it("does not cool a generic provider below the burst threshold", async () => {
    await noteProviderRateLimitAsync({ provider: "openrouter", error: new Error("Rate limit exceeded"), now: NOW });
    expect(getActiveCooldown("openrouter", NOW)).toBeNull();
  });

  it("confirms live usage and cools a meter provider that is maxed", async () => {
    setUsageLoaderForTests(async () => ({ updatedAt: 0, providers: [claudeUsage(100)] }));
    await noteProviderRateLimitAsync({ provider: "anthropic", error: new Error("Rate limit exceeded"), now: NOW });
    expect(getActiveCooldown("anthropic", NOW)?.reason).toBe("weekly-limit");
  });

  it("does not cool a meter provider whose live usage is under the limit", async () => {
    setUsageLoaderForTests(async () => ({ updatedAt: 0, providers: [claudeUsage(40)] }));
    await noteProviderRateLimitAsync({ provider: "anthropic", error: new Error("Rate limit exceeded"), now: NOW });
    expect(getActiveCooldown("anthropic", NOW)).toBeNull();
  });
});
