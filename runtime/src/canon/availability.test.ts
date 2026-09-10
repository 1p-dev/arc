import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore, ProfileUsageStats } from "../agents/auth-profiles/types.js";
import {
  isProfileInCooldown,
  isProfileInUsageCooldown,
  resolveProfileUnusableUntil,
} from "../agents/auth-profiles/usage.js";
import {
  aggregateProviderAvailability,
  hasActiveOAuthRefreshBackoff,
  hasInFlightOAuthRefresh,
  hasTerminalOAuthRefreshEvidence,
  isAccountUsable,
  isProviderSwitchedOff,
  registerAvailabilityFaultHook,
  resolveAccountAvailability,
  resolveOperatorDisabledProviderIds,
  resolveOperatorIgnoredModelKeys,
  resolveUnusableUntil,
} from "./availability.js";

const NOW = 1_787_200_000_000;
const PAST = NOW - 60_000;
const FUTURE = NOW + 60_000;
const LATER = NOW + 120_000;

// The parity matrix: every combination of the four windows (absent, expired,
// active) across bypass and ordinary providers, checked against the REAL
// pre-canon predicates in auth-profiles/usage.ts. This pin is what makes the
// derivation a legal copy until usage.ts converts to thin wrappers.
const WINDOW_STATES = [undefined, PAST, FUTURE] as const;
function refreshState(kind: "transient" | "terminal" | "in_flight", retryAt: number) {
  // Full OAuthRefreshFailureState shape so the same fixture feeds both the
  // canon derivation and the pre-canon usage.ts predicates.
  return { credentialHash: "hash", kind, attemptCount: 1, failedAt: PAST, retryAt };
}

const REFRESH_STATES = [
  undefined,
  refreshState("transient", PAST),
  refreshState("transient", FUTURE),
  refreshState("terminal", FUTURE),
  refreshState("in_flight", FUTURE),
];
const PROVIDERS = ["anthropic", "openrouter"] as const;

function storeFor(provider: string, stats: ProfileUsageStats): AuthProfileStore {
  return {
    version: 1,
    profiles: { [`${provider}:default`]: { type: "api_key", provider, key: "k" } },
    usageStats: { [`${provider}:default`]: stats },
  };
}

describe("availability parity with the pre-canon predicates", () => {
  it("matches isProfileInCooldown / isProfileInUsageCooldown / resolveProfileUnusableUntil over the full window matrix", () => {
    for (const provider of PROVIDERS) {
      for (const cooldownUntil of WINDOW_STATES) {
        for (const disabledUntil of WINDOW_STATES) {
          for (const usageCooldownUntil of WINDOW_STATES) {
            for (const oauthRefreshFailure of REFRESH_STATES) {
              const stats: ProfileUsageStats = {
                cooldownUntil,
                disabledUntil,
                usageCooldownUntil,
                oauthRefreshFailure,
              };
              const label = JSON.stringify({ provider, stats });
              const store = storeFor(provider, stats);
              const profileId = `${provider}:default`;
              const verdict = resolveAccountAvailability({ stats, provider, now: NOW });

              expect(!isAccountUsable(verdict), label).toBe(isProfileInCooldown(store, profileId, NOW));
              expect(verdict.state === "cooled" && verdict.kind === "usage", label).toBe(
                isProfileInUsageCooldown(store, profileId, NOW),
              );
              expect(resolveUnusableUntil(stats), label).toBe(resolveProfileUnusableUntil(stats));
            }
          }
        }
      }
    }
  });

  it("reports the dominant arm with today's precedence", () => {
    expect(
      resolveAccountAvailability({
        stats: {
          usageCooldownUntil: FUTURE,
          disabledUntil: LATER,
          usageCooldownReason: "weekly-limit",
        },
        provider: "anthropic",
        now: NOW,
      }),
    ).toEqual({ state: "cooled", kind: "usage", until: FUTURE, reason: "weekly-limit" });
    expect(
      resolveAccountAvailability({
        stats: { disabledUntil: FUTURE, disabledReason: "billing", cooldownUntil: LATER },
        provider: "anthropic",
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "failure", until: FUTURE, reason: "billing" });
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: { kind: "transient", retryAt: FUTURE } },
        provider: "anthropic",
        now: NOW,
      }),
    ).toEqual({ state: "cooled", kind: "refresh", until: FUTURE });
  });

  it("keeps the aggregator bypass, except for usage cooldowns", () => {
    expect(
      resolveAccountAvailability({
        stats: { disabledUntil: FUTURE, cooldownUntil: FUTURE },
        provider: "openrouter",
        now: NOW,
      }),
    ).toEqual({ state: "available" });
    expect(
      resolveAccountAvailability({
        stats: { usageCooldownUntil: FUTURE },
        provider: "openrouter",
        now: NOW,
      }).state,
    ).toBe("cooled");
  });
});

describe("the class-P injection seam (W5)", () => {
  afterEach(() => registerAvailabilityFaultHook(null));

  it("lets an injected fault outrank derived state", () => {
    registerAvailabilityFaultHook(() => ({
      state: "cooled",
      kind: "transient",
      until: FUTURE,
    }));
    const verdict = resolveAccountAvailability({
      stats: {},
      provider: "anthropic",
      profileId: "anthropic:default",
      now: NOW,
    });
    expect(verdict).toEqual({ state: "cooled", kind: "transient", until: FUTURE });
  });

  it("keeps a durable operator disable outranking an injected fault (coexistence rule 1)", () => {
    registerAvailabilityFaultHook(() => ({
      state: "cooled",
      kind: "transient",
      until: FUTURE,
    }));
    const verdict = resolveAccountAvailability({
      provider: "anthropic",
      profileId: "anthropic:default",
      operatorDisable: { setAt: PAST },
      now: NOW,
    });
    expect(verdict).toEqual({ state: "disabled", source: "operator" });
  });

  it("recomputes from durable state the moment the hook stops answering (rule 2, structural)", () => {
    registerAvailabilityFaultHook(() => null);
    const verdict = resolveAccountAvailability({
      stats: { cooldownUntil: FUTURE },
      provider: "anthropic",
      profileId: "anthropic:default",
      now: NOW,
    });
    expect(verdict).toEqual({ state: "cooled", kind: "transient", until: FUTURE });
  });
});

describe("provider-level aggregation over account verdicts (ruling 23)", () => {
  it("is available while any account is", () => {
    expect(
      aggregateProviderAvailability([{ state: "cooled", kind: "transient", until: FUTURE }, { state: "available" }]),
    ).toEqual({ state: "available" });
    expect(aggregateProviderAvailability([])).toEqual({ state: "available" });
  });

  it("recovers with its first account: earliest until wins across arms", () => {
    expect(
      aggregateProviderAvailability([
        { state: "cooled", kind: "usage", until: LATER },
        { state: "disabled", source: "failure", until: FUTURE, reason: "billing" },
      ]),
    ).toEqual({ state: "disabled", source: "failure", until: FUTURE, reason: "billing" });
  });

  it("reports operator-disabled only when every account is", () => {
    expect(
      aggregateProviderAvailability([
        { state: "disabled", source: "operator" },
        { state: "cooled", kind: "transient", until: FUTURE },
      ]),
    ).toEqual({ state: "cooled", kind: "transient", until: FUTURE });
    expect(
      aggregateProviderAvailability([
        { state: "disabled", source: "operator" },
        { state: "disabled", source: "operator", until: FUTURE },
      ]),
    ).toEqual({ state: "disabled", source: "operator" });
    expect(
      aggregateProviderAvailability([
        { state: "disabled", source: "operator", until: LATER },
        { state: "disabled", source: "operator", until: FUTURE },
      ]),
    ).toEqual({ state: "disabled", source: "operator", until: FUTURE });
  });
});

describe("the agent disable arm ({9a2} ruling: distinct arm, ladder, above fault)", () => {
  afterEach(() => registerAvailabilityFaultHook(null));

  it("reports its own source and who set it, never the operator's", () => {
    const verdict = resolveAccountAvailability({
      stats: { usageCooldownUntil: FUTURE, disabledUntil: LATER },
      provider: "anthropic",
      agentDisable: { setAt: PAST, until: LATER, by: "main" },
      now: NOW,
    });
    expect(verdict).toEqual({ state: "disabled", source: "agent", until: LATER, by: "main" });
  });

  it("yields to a standing operator disable (operator > agent)", () => {
    expect(
      resolveAccountAvailability({
        provider: "anthropic",
        operatorDisable: { setAt: PAST },
        agentDisable: { setAt: PAST, by: "main" },
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "operator" });
  });

  it("outranks an injected fault: durable truth beats the ephemeral drill (agent > fault)", () => {
    // Same cleanup contract as the W5 seam block: the hook is a slot, cleared
    // in afterEach -- a leaked hook silently rewrites every later verdict.
    registerAvailabilityFaultHook(() => ({ state: "cooled", kind: "usage", until: LATER }));
    expect(
      resolveAccountAvailability({
        provider: "anthropic",
        agentDisable: { setAt: PAST, by: "main" },
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "agent", by: "main" });
  });

  it("outranks every derived state below it (agent > usage/failure/transient/refresh)", () => {
    expect(
      resolveAccountAvailability({
        stats: {
          usageCooldownUntil: FUTURE,
          disabledUntil: LATER,
          cooldownUntil: FUTURE,
          oauthRefreshFailure: { kind: "transient", retryAt: FUTURE },
        },
        provider: "anthropic",
        agentDisable: { setAt: PAST, by: "worker-3" },
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "agent", by: "worker-3" });
  });

  it("treats an absent until as standing, and falls through once a timed one expires", () => {
    expect(
      resolveAccountAvailability({
        provider: "anthropic",
        agentDisable: { setAt: PAST, by: "main" },
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "agent", by: "main" });
    expect(
      resolveAccountAvailability({
        stats: { cooldownUntil: FUTURE },
        provider: "anthropic",
        agentDisable: { setAt: PAST, until: PAST, by: "main" },
        now: NOW,
      }),
    ).toEqual({ state: "cooled", kind: "transient", until: FUTURE });
  });

  it("blocks use like any disable", () => {
    expect(
      isAccountUsable(
        resolveAccountAvailability({
          provider: "anthropic",
          agentDisable: { setAt: PAST, by: "main" },
          now: NOW,
        }),
      ),
    ).toBe(false);
  });
});

describe("the operator disable arm (rulings 19 + 21)", () => {
  it("outranks every derived state for the reported truth", () => {
    const verdict = resolveAccountAvailability({
      stats: { usageCooldownUntil: FUTURE, disabledUntil: LATER },
      provider: "anthropic",
      operatorDisable: { setAt: PAST, until: LATER },
      now: NOW,
    });
    expect(verdict).toEqual({ state: "disabled", source: "operator", until: LATER });
  });

  it("treats an absent until as permanent", () => {
    expect(
      resolveAccountAvailability({
        provider: "anthropic",
        operatorDisable: { setAt: PAST },
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "operator" });
  });

  it("falls through to the derived truth once a timed disable expires", () => {
    expect(
      resolveAccountAvailability({
        stats: { cooldownUntil: FUTURE },
        provider: "anthropic",
        operatorDisable: { setAt: PAST, until: PAST },
        now: NOW,
      }),
    ).toEqual({ state: "cooled", kind: "transient", until: FUTURE });
  });

  it("applies to bypass providers too", () => {
    expect(
      resolveAccountAvailability({
        provider: "openrouter",
        operatorDisable: { setAt: PAST },
        now: NOW,
      }).state,
    ).toBe("disabled");
  });
});

// The three honest witnesses of refresh-chain state (#498/#499). Surfaces key
// "Signed out" on terminal evidence ALONE; seams key the rescue gates on the
// latter two. A bare auth-classified dispatch failure earns none of the three.
describe("oauth refresh evidence predicates", () => {
  it("terminal evidence is the kind, nothing else", () => {
    expect(hasTerminalOAuthRefreshEvidence({ kind: "terminal" })).toBe(true);
    expect(hasTerminalOAuthRefreshEvidence({ kind: "in_flight" })).toBe(false);
    expect(hasTerminalOAuthRefreshEvidence({ kind: "transient", retryAt: FUTURE })).toBe(false);
    expect(hasTerminalOAuthRefreshEvidence(undefined)).toBe(false);
  });

  it("in-flight is a pending exchange, never a verdict", () => {
    expect(hasInFlightOAuthRefresh({ kind: "in_flight" })).toBe(true);
    expect(hasInFlightOAuthRefresh({ kind: "terminal" })).toBe(false);
    expect(hasInFlightOAuthRefresh(undefined)).toBe(false);
  });

  it("backoff is transient-with-live-retryAt, expiring by derivation", () => {
    expect(hasActiveOAuthRefreshBackoff({ kind: "transient", retryAt: FUTURE }, NOW)).toBe(true);
    expect(hasActiveOAuthRefreshBackoff({ kind: "transient", retryAt: PAST }, NOW)).toBe(false);
    expect(hasActiveOAuthRefreshBackoff({ kind: "transient" }, NOW)).toBe(false);
    expect(hasActiveOAuthRefreshBackoff({ kind: "terminal" }, NOW)).toBe(false);
    expect(hasActiveOAuthRefreshBackoff(undefined, NOW)).toBe(false);
  });
});

// The provider arm of operator intent (#488): one derivation consumed by route
// compile, run-primary admission and the annotation. Pinned here so a consumer
// can never re-derive it with a different notion of "off".
describe("terminal refresh evidence is a standing failure disable (ruling 27)", () => {
  const terminal = {
    credentialHash: "hash",
    kind: "terminal" as const,
    attemptCount: 14,
    failedAt: PAST,
  };

  it("disables the account with no window; nothing but a reconnect (cleared evidence) lifts it", () => {
    const verdict = resolveAccountAvailability({
      stats: { oauthRefreshFailure: terminal, disabledUntil: PAST },
      provider: "openai-codex",
      now: NOW,
    });
    expect(verdict).toEqual({ state: "disabled", source: "failure", reason: "auth_permanent" });
    expect(isAccountUsable(verdict)).toBe(false);
    // The old escalating window lapsing changes nothing.
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: terminal, disabledUntil: PAST, cooldownUntil: PAST },
        provider: "openai-codex",
        now: LATER,
      }).state,
    ).toBe("disabled");
    // Evidence cleared (a reconnect wrote a new credential): available again.
    expect(
      resolveAccountAvailability({
        stats: { disabledUntil: PAST },
        provider: "openai-codex",
        now: NOW,
      }),
    ).toEqual({ state: "available" });
  });

  it("sits below the operator and usage arms in the ladder, above the transient windows", () => {
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: terminal },
        provider: "openai-codex",
        operatorDisable: { setAt: PAST },
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "operator" });
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: terminal, usageCooldownUntil: FUTURE },
        provider: "openai-codex",
        now: NOW,
      }),
    ).toMatchObject({ state: "cooled", kind: "usage" });
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: terminal, cooldownUntil: FUTURE },
        provider: "openai-codex",
        now: NOW,
      }),
    ).toMatchObject({ state: "disabled", source: "failure", reason: "auth_permanent" });
    // Above the timed failure window too: a bench may have written
    // disabledUntil, but a dead chain reports standing, never with an until.
    const benchedAndDead = resolveAccountAvailability({
      stats: {
        oauthRefreshFailure: terminal,
        disabledUntil: FUTURE,
        disabledReason: "auth_permanent",
      },
      provider: "openai-codex",
      now: NOW,
    });
    expect(benchedAndDead).toEqual({
      state: "disabled",
      source: "failure",
      reason: "auth_permanent",
    });
    expect("until" in benchedAndDead).toBe(false);
  });

  it("serves on a credential the refresh could not renew until it expires, with the deadline as a warning", () => {
    // Amended 2026-09-11 (operator: "warning"): the account that still had two
    // hours of valid token was being refused with the two on their limits.
    const live = resolveAccountAvailability({
      stats: { oauthRefreshFailure: terminal },
      provider: "anthropic",
      credentialExpiresAt: FUTURE,
      now: NOW,
    });
    expect(live).toEqual({ state: "available", warning: { kind: "reconnect_before", until: FUTURE } });
    expect(isAccountUsable(live)).toBe(true);
    // At expiry the standing disable begins, as before.
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: terminal },
        provider: "anthropic",
        credentialExpiresAt: PAST,
        now: NOW,
      }),
    ).toEqual({ state: "disabled", source: "failure", reason: "auth_permanent" });
    // A usage window still outranks the live credential.
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: terminal, usageCooldownUntil: FUTURE, usageCooldownReason: "weekly-limit" },
        provider: "anthropic",
        credentialExpiresAt: FUTURE,
        now: NOW,
      }).state,
    ).toBe("cooled");
  });

  it("a transient refresh backoff is still only a cooled window", () => {
    expect(
      resolveAccountAvailability({
        stats: { oauthRefreshFailure: { ...terminal, kind: "transient", retryAt: FUTURE } },
        provider: "openai-codex",
        now: NOW,
      }),
    ).toMatchObject({ state: "cooled", kind: "refresh", until: FUTURE });
  });
});

describe("operator-disabled provider ids", () => {
  const lower = (id: string) => id.trim().toLowerCase();

  it("only an EXPLICIT enabled=false row is intent; absence is not a disable", () => {
    const disabled = resolveOperatorDisabledProviderIds(
      [
        { id: "anthropic", enabled: false },
        { id: "openai", enabled: true },
      ],
      lower,
    );
    expect([...disabled]).toEqual(["anthropic"]);
    expect(isProviderSwitchedOff("anthropic", disabled, lower)).toBe(true);
    expect(isProviderSwitchedOff("openai", disabled, lower)).toBe(false);
    // No row at all: the store is not an allowlist.
    expect(isProviderSwitchedOff("google", disabled, lower)).toBe(false);
    expect(resolveOperatorDisabledProviderIds([], lower).size).toBe(0);
  });

  it("is alias-normalised through the caller's normaliser, so a spelling cannot defeat the switch", () => {
    const aliasing = (id: string) => (id.toLowerCase() === "kimi-code" ? "kimi" : id.toLowerCase());
    const disabled = resolveOperatorDisabledProviderIds([{ id: "Kimi", enabled: false }], aliasing);
    expect(isProviderSwitchedOff("kimi-code", disabled, aliasing)).toBe(true);
    expect(isProviderSwitchedOff("KIMI", disabled, aliasing)).toBe(true);
  });
});

describe("operator-ignored model keys (ruling 25)", () => {
  it("only operator_ignored is intent; the automatic flags are faults", () => {
    const ignored = resolveOperatorIgnoredModelKeys([
      { modelKey: "xai/grok-4.6", reason: "operator_ignored" },
      { modelKey: "anthropic/claude-opus-4-5", reason: "model_not_found" },
      { modelKey: "openai/gpt-5.2", reason: "not_in_catalog" },
    ]);
    expect([...ignored]).toEqual(["xai/grok-4.6"]);
    expect(resolveOperatorIgnoredModelKeys([]).size).toBe(0);
  });
});
