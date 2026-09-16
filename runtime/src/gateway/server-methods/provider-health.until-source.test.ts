import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { buildProviderHealthSnapshot } from "./provider-health.js";

/**
 * [0.3.244 shakedown, abnormality 17] Two sources held a reset time for the
 * same openai-codex account and disagreed: `providers.health.issues[]` gave
 * `until 2026-09-27T06:00Z` while the Codex harness's own refusal said "try
 * again at Sep 24th, 2026 5:00 AM". Neither figure was ours to compute -- the
 * health one is the provider's usage meter reporting its maxed weekly window's
 * own reset -- but nothing on the row said so, so a reader holding both numbers
 * had to guess which was authoritative.
 *
 * The row now says whose figure it is, from the canon predicate that already
 * tells a provider-stated window from a floor we inferred.
 */

const NOW = Date.parse("2026-09-16T16:18:00.075Z");
/** The shakedown's own reading: the wham meter's weekly window reset. */
const CODEX_WEEKLY_RESET = Date.parse("2026-09-27T06:00:09.000Z");

function storeWith(usageStats: AuthProfileStore["usageStats"], expires = NOW + 3_600_000): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openai-codex:d2": {
        type: "oauth",
        provider: "openai-codex",
        access: "test",
        refresh: "test",
        expires,
      },
    },
    usageStats,
  } as AuthProfileStore;
}

function onlyIssue(usageStats: AuthProfileStore["usageStats"]) {
  const snapshot = buildProviderHealthSnapshot(storeWith(usageStats), NOW, []);
  expect(snapshot.issues).toHaveLength(1);
  return snapshot.issues[0];
}

describe("providers.health says whose figure `until` is", () => {
  it("marks a maxed usage window's own reset as the provider's", () => {
    const issue = onlyIssue({
      "openai-codex:d2": {
        usageCooldownUntil: CODEX_WEEKLY_RESET,
        usageCooldownReason: "weekly-limit",
        lastFailureAt: Date.parse("2026-08-30T22:16:37.430Z"),
      },
    });
    expect(issue.source).toBe("usage_cooldown");
    expect(issue.until).toBe(CODEX_WEEKLY_RESET);
    expect(issue.untilSource).toBe("provider");
    // The window is still named, so a reader knows WHICH window the provider
    // stated and not merely that it stated one.
    expect(issue.stateReason).toBe("weekly-limit");
  });

  it("marks the flat hour after a rate-limit burst as ours", () => {
    const issue = onlyIssue({
      "openai-codex:d2": {
        usageCooldownUntil: NOW + 3_600_000,
        usageCooldownReason: "rate-limit-burst",
      },
    });
    expect(issue.source).toBe("usage_cooldown");
    expect(issue.untilSource).toBe("derived");
    expect(issue.stateReason).toBe("rate-limit-burst");
  });

  it("marks the transient failover backoff as ours", () => {
    const issue = onlyIssue({
      "openai-codex:d2": { cooldownUntil: NOW + 30_000, failureCounts: { auth: 1 } },
    });
    expect(issue.source).toBe("cooldown");
    expect(issue.untilSource).toBe("derived");
  });

  it("marks a disable window as ours", () => {
    const issue = onlyIssue({
      "openai-codex:d2": { disabledUntil: NOW + 60_000, disabledReason: "billing" },
    });
    expect(issue.source).toBe("disabled");
    expect(issue.untilSource).toBe("derived");
  });

  it("says nothing about a source when the row carries no until at all", () => {
    const store = storeWith(
      {
        "openai-codex:d2": {
          oauthRefreshFailure: { kind: "terminal", failedAt: NOW - 1_000, credentialHash: "sha", attemptCount: 1 },
        },
      },
      NOW - 1,
    );
    const issue = buildProviderHealthSnapshot(store, NOW, []).issues[0];
    expect(issue.source).toBe("oauth_refresh");
    expect(issue).not.toHaveProperty("until");
    expect(issue).not.toHaveProperty("untilSource");
  });
});
