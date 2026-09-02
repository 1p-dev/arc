import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing, attemptOAuthRefreshRescue } from "./oauth-refresh-rescue.js";
import type { ProviderOAuthRefreshResult } from "./provider-refresh.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

const NOW = 1_700_000_000_000;
const FUTURE = NOW + 7 * 24 * 60 * 60_000; // the lie: a week of claimed validity
const PROFILE_ID = "openai-codex:d1";

const OAUTH_CRED: OAuthCredential = {
  type: "oauth",
  provider: "openai-codex",
  access: "stale-access",
  refresh: "alive-refresh",
  expires: FUTURE,
};

function makeStore(overrides?: Partial<AuthProfileStore>): AuthProfileStore {
  return {
    version: 1,
    profiles: { [PROFILE_ID]: OAUTH_CRED },
    ...overrides,
  } as AuthProfileStore;
}

const AUTH_ASSESSMENT = { verdict: "auth", profileFailureReason: "auth" } as const;

function stubRefresh(result: ProviderOAuthRefreshResult) {
  const stub = vi.fn(async () => result);
  __testing.setRefreshForTest(stub as never);
  return stub;
}

function updatedResult(store: AuthProfileStore): ProviderOAuthRefreshResult {
  return { status: "updated", store, credential: { ...OAUTH_CRED, access: "fresh-access" } };
}

afterEach(() => {
  __testing.setRefreshForTest(null);
});

describe("oauth refresh rescue (#498)", () => {
  it("rescues the lie shape: fresh-by-store token, auth verdict, ONE forced refresh", async () => {
    const store = makeStore();
    const refresh = stubRefresh(updatedResult(store));
    const rescued = new Set<string>();
    const outcome = await attemptOAuthRefreshRescue({
      store,
      profileId: PROFILE_ID,
      provider: "openai-codex",
      agentDir: "/agent",
      assessment: AUTH_ASSESSMENT,
      rescued,
      now: NOW,
    });
    expect(outcome).toEqual({ outcome: "refreshed", store });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith({
      profileId: PROFILE_ID,
      provider: "openai-codex",
      source: "reactive_rescue",
      agentDir: "/agent",
      force: true,
    });
    expect(rescued.has(PROFILE_ID)).toBe(true);
  });

  it("gate: policy — only the rescuable reason may spend a refresh", async () => {
    const refresh = stubRefresh(updatedResult(makeStore()));
    for (const assessment of [
      { verdict: "rate_limit", profileFailureReason: "rate_limit" } as const,
      // The terminal reason stays unrescuable: its evidence already proves
      // the chain or entitlement dead.
      { verdict: "auth_permanent", profileFailureReason: "auth_permanent" } as const,
      { verdict: "ok", profileFailureReason: null } as const,
    ]) {
      const outcome = await attemptOAuthRefreshRescue({
        store: makeStore(),
        profileId: PROFILE_ID,
        provider: "openai-codex",
        assessment,
        rescued: new Set(),
        now: NOW,
      });
      expect(outcome).toEqual({ outcome: "skipped", reason: "policy" });
    }
    expect(refresh).not.toHaveBeenCalled();
  });

  it("gate: injected — a drill must not spend a real exchange", async () => {
    const refresh = stubRefresh(updatedResult(makeStore()));
    const outcome = await attemptOAuthRefreshRescue({
      store: makeStore(),
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: { ...AUTH_ASSESSMENT, injected: { faultId: "fault-1" } },
      rescued: new Set(),
      now: NOW,
    });
    expect(outcome).toEqual({ outcome: "skipped", reason: "injected" });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("gate: oauth-type profiles only", async () => {
    const refresh = stubRefresh(updatedResult(makeStore()));
    const store = makeStore({
      profiles: { [PROFILE_ID]: { type: "api_key", provider: "openai-codex", key: "k" } },
    });
    const outcome = await attemptOAuthRefreshRescue({
      store,
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued: new Set(),
      now: NOW,
    });
    expect(outcome).toEqual({ outcome: "skipped", reason: "profile_not_oauth" });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("gate: bounded ONCE per profile per run", async () => {
    const store = makeStore();
    const refresh = stubRefresh(updatedResult(store));
    const rescued = new Set<string>();
    const first = await attemptOAuthRefreshRescue({
      store,
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued,
      now: NOW,
    });
    expect(first.outcome).toBe("refreshed");
    // The retry failed with auth AGAIN: the verdict is now earned.
    const second = await attemptOAuthRefreshRescue({
      store,
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued,
      now: NOW,
    });
    expect(second).toEqual({ outcome: "skipped", reason: "already_rescued" });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("gate: terminal latch — a dead chain is never re-spent", async () => {
    const refresh = stubRefresh(updatedResult(makeStore()));
    const store = makeStore({
      usageStats: {
        [PROFILE_ID]: {
          oauthRefreshFailure: {
            credentialHash: "hash",
            kind: "terminal",
            attemptCount: 3,
            failedAt: NOW - 60_000,
          },
        },
      },
    });
    const outcome = await attemptOAuthRefreshRescue({
      store,
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued: new Set(),
      now: NOW,
    });
    expect(outcome).toEqual({ outcome: "skipped", reason: "terminal_latch" });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("gate: active backoff blocks; an expired backoff does not (derivation, no sweep)", async () => {
    const store = makeStore({
      usageStats: {
        [PROFILE_ID]: {
          oauthRefreshFailure: {
            credentialHash: "hash",
            kind: "transient",
            attemptCount: 1,
            failedAt: NOW - 60_000,
            retryAt: NOW + 60_000,
          },
        },
      },
    });
    const refresh = stubRefresh(updatedResult(store));
    const blocked = await attemptOAuthRefreshRescue({
      store,
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued: new Set(),
      now: NOW,
    });
    expect(blocked).toEqual({ outcome: "skipped", reason: "active_backoff" });
    expect(refresh).not.toHaveBeenCalled();

    const lapsed = await attemptOAuthRefreshRescue({
      store,
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued: new Set(),
      now: NOW + 120_000,
    });
    expect(lapsed).toEqual({ outcome: "refreshed", store });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("terminal half: a failing exchange earns today's path and still spends the attempt", async () => {
    const refresh = stubRefresh({
      status: "exchange_failed",
      diagnostic: { code: "invalid_refresh_token" } as never,
      message: "OAuth refresh returned an invalid response (code invalid_refresh_token)",
    } as ProviderOAuthRefreshResult);
    const rescued = new Set<string>();
    const outcome = await attemptOAuthRefreshRescue({
      store: makeStore(),
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued,
      now: NOW,
    });
    expect(outcome).toEqual({
      outcome: "refresh_failed",
      message: "OAuth refresh returned an invalid response (code invalid_refresh_token)",
    });
    expect(rescued.has(PROFILE_ID)).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("terminal half: the machine's own suppression statuses surface as refresh_failed", async () => {
    stubRefresh({ status: "terminal_suppressed", attemptCount: 2, failedAt: NOW - 1000 });
    const outcome = await attemptOAuthRefreshRescue({
      store: makeStore(),
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued: new Set(),
      now: NOW,
    });
    expect(outcome).toEqual({ outcome: "refresh_failed", message: "terminal_suppressed" });
  });

  it("a throwing exchange is refresh_failed, never a loop", async () => {
    const refresh = vi.fn(async () => {
      throw new Error("network down");
    });
    __testing.setRefreshForTest(refresh as never);
    const rescued = new Set<string>();
    const outcome = await attemptOAuthRefreshRescue({
      store: makeStore(),
      profileId: PROFILE_ID,
      provider: "openai-codex",
      assessment: AUTH_ASSESSMENT,
      rescued,
      now: NOW,
    });
    expect(outcome).toEqual({ outcome: "refresh_failed", message: "network down" });
    expect(rescued.has(PROFILE_ID)).toBe(true);
  });
});
