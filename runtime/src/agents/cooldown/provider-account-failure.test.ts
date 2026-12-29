import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { __testing as usageTesting } from "../auth-profiles/usage.js";
import { FailoverError } from "../failover-error.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import {
  createDirectProviderAccountFailureReporter,
  createProviderAccountFailureReporter,
  isAbortLikeError,
  providerAccountFailureTesting,
  toDirectProviderError,
} from "./provider-account-failure.js";

const NOW = 1_700_000_000_000;
const ensureAuthProfileStore = vi.fn((_agentDir?: string) => makeStore());
const markAuthProfileFailure = vi.fn(async (_params: { profileId: string; reason: string }) => {});
const markProfileProbeFloor = vi.fn(async (_params: { profileId: string; until: number }) => {});
const noteGenuineProviderRateLimitAsync = vi.fn(async (_params: { profileId: string }) => {});
const restAccountIfFullAsync = vi.fn(async (_params: { profileId: string }) => {});

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:one": { type: "api_key", provider: "anthropic", key: "test-key" },
      "anthropic:two": { type: "api_key", provider: "anthropic", key: "test-key-2" },
    },
    usageStats: {},
  } as AuthProfileStore;
}

function makeReporter() {
  return createProviderAccountFailureReporter({
    provider: "anthropic",
    profileId: "anthropic:one",
    store: makeStore(),
    runId: "run-1",
    now: () => NOW,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  ensureAuthProfileStore.mockImplementation(() => makeStore());
  markAuthProfileFailure.mockResolvedValue(undefined);
  markProfileProbeFloor.mockResolvedValue(undefined);
  noteGenuineProviderRateLimitAsync.mockResolvedValue(undefined);
  restAccountIfFullAsync.mockResolvedValue(undefined);
  providerAccountFailureTesting.setDepsForTest({
    ensureAuthProfileStore,
    markAuthProfileFailure,
    markProfileProbeFloor,
    noteGenuineProviderRateLimitAsync,
    restAccountIfFullAsync,
  } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
});

afterEach(() => {
  providerAccountFailureTesting.setDepsForTest(null);
  usageTesting.setDepsForTest(null);
  clearVirtualAccountAdaptersForTests();
});

describe("createProviderAccountFailureReporter", () => {
  it("records an auth failure in the transient profile state only", async () => {
    const verdict = await makeReporter().report(new Error("401 unauthorized"));

    expect(verdict).toMatchObject({
      failoverReason: "auth",
      profileFailureReason: "auth",
      shouldRotate: true,
      genuineRateLimit: false,
    });
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure.mock.calls[0]?.[0]).toMatchObject({
      profileId: "anthropic:one",
      reason: "auth",
      runId: "run-1",
    });
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("records a genuine rate limit in transient and deliberate cooldown state", async () => {
    const verdict = await makeReporter().report(new Error("429 rate limit exceeded"));

    expect(verdict).toMatchObject({
      failoverReason: "rate_limit",
      profileFailureReason: "rate_limit",
      shouldRotate: true,
      genuineRateLimit: true,
    });
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync.mock.calls[0]?.[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:one",
      now: NOW,
    });
  });

  it.each([
    ["bare Anthropic throttle", new Error("Rate limited"), "rate_limit"],
    ["provider overload", new FailoverError("Overloaded", { reason: "overloaded", status: 529 }), "overloaded"],
    ["timeout", new FailoverError("request timed out", { reason: "timeout" }), "timeout"],
    ["missing model", new FailoverError("model not found", { reason: "model_not_found" }), "model_not_found"],
  ])("records neither cooldown for %s", async (_label, error, reason) => {
    const verdict = await makeReporter().report(error);

    expect(verdict.failoverReason).toBe(reason);
    expect(verdict.profileFailureReason).toBeNull();
    expect(verdict.shouldRotate).toBe(false);
    expect(verdict.genuineRateLimit).toBe(false);
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("moves on from an account with too many requests open, and records nothing against it", async () => {
    const verdict = await makeReporter().report(
      new Error("429: API key concurrency limit reached: 1 active requests of 1 allowed."),
    );

    expect(verdict).toMatchObject({
      failoverReason: "rate_limit",
      profileFailureReason: null,
      shouldRotate: true,
      genuineRateLimit: false,
    });
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("rotates on a deferred oauth refresh even though it presents as overloaded (#483)", async () => {
    const verdict = await makeReporter().report(
      new FailoverError("OAuth token refresh for openai-codex is temporarily delayed. Retry after 2970 seconds.", {
        reason: "overloaded",
        provider: "openai-codex",
        profileId: "openai-codex:dead",
        code: "oauth_refresh_retry_deferred",
        retryAfterMs: 2_970_000,
      }),
    );

    expect(verdict).toMatchObject({
      failoverReason: "overloaded",
      shouldRotate: true,
      genuineRateLimit: false,
    });
  });

  it("keeps a terminal refresh rejection on the auth_permanent path (#480 seam)", async () => {
    const verdict = await makeReporter().report(
      new FailoverError("OAuth session for openai-codex can no longer be refreshed. Reconnect this provider account.", {
        reason: "auth_permanent",
        provider: "openai-codex",
        profileId: "openai-codex:dead",
        code: "oauth_refresh_reconnect_required",
      }),
    );

    expect(verdict).toMatchObject({
      failoverReason: "auth_permanent",
      profileFailureReason: "auth_permanent",
      shouldRotate: true,
    });
  });

  it("reports one attempt only once", async () => {
    const reporter = makeReporter();
    const first = await reporter.report(new Error("429 rate limit exceeded"));
    const second = await reporter.report(new Error("401 unauthorized"));

    expect(second).toBe(first);
    expect(second.failoverReason).toBe("rate_limit");
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
  });

  it("returns the verdict when either bookkeeping write fails", async () => {
    markAuthProfileFailure.mockRejectedValueOnce(new Error("store unavailable"));
    noteGenuineProviderRateLimitAsync.mockRejectedValueOnce(new Error("usage unavailable"));

    await expect(makeReporter().report(new Error("429 rate limit exceeded"))).resolves.toMatchObject({
      failoverReason: "rate_limit",
      shouldRotate: true,
    });
  });
});

describe("createDirectProviderAccountFailureReporter", () => {
  it("returns undefined without touching the store when no profileId was resolved", () => {
    expect(
      createDirectProviderAccountFailureReporter({
        provider: "anthropic",
        profileId: undefined,
      }),
    ).toBeUndefined();
    expect(
      createDirectProviderAccountFailureReporter({
        provider: "anthropic",
        profileId: "   ",
      }),
    ).toBeUndefined();
    expect(ensureAuthProfileStore).not.toHaveBeenCalled();
  });

  it("loads the store lazily only on failure and records one attempt once against the named account only", async () => {
    const reporter = createDirectProviderAccountFailureReporter({
      provider: "anthropic",
      profileId: "anthropic:one",
      modelId: "claude-haiku-4-5",
      agentDir: "/agent",
      now: () => NOW,
    });
    expect(reporter).toBeDefined();
    expect(ensureAuthProfileStore).not.toHaveBeenCalled();

    const first = await reporter!.report(new Error("429 rate limit exceeded"));
    const second = await reporter!.report(new Error("401 unauthorized"));

    expect(second).toBe(first);
    expect(ensureAuthProfileStore).toHaveBeenCalledTimes(1);
    expect(ensureAuthProfileStore).toHaveBeenCalledWith("/agent");
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure.mock.calls[0]?.[0]).toMatchObject({
      profileId: "anthropic:one",
      reason: "rate_limit",
    });
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
    expect(noteGenuineProviderRateLimitAsync.mock.calls[0]?.[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:one",
    });
  });

  it("fails open when loading the auth-profile store throws", async () => {
    ensureAuthProfileStore.mockImplementationOnce(() => {
      throw new Error("disk unreadable");
    });
    const reporter = createDirectProviderAccountFailureReporter({
      provider: "anthropic",
      profileId: "anthropic:one",
    });

    await expect(reporter!.report(new Error("429 rate limit exceeded"))).resolves.toMatchObject({
      failoverReason: "rate_limit",
      genuineRateLimit: true,
    });
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("recognizes AbortError and APIUserAbortError as abort-like", () => {
    expect(isAbortLikeError(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(true);
    expect(isAbortLikeError(Object.assign(new Error("aborted"), { name: "APIUserAbortError" }))).toBe(true);
    expect(isAbortLikeError(new Error("429 rate limit exceeded"))).toBe(false);
    expect(isAbortLikeError(null)).toBe(false);
  });

  it.each([
    [
      "format 400",
      Object.assign(new Error("400 invalid_request_error: thinking not supported"), { status: 400 }),
      "format",
    ],
    ["unknown", new FailoverError("unexpected provider error", { reason: "unknown" }), "unknown"],
    ["timeout", new FailoverError("request timed out", { reason: "timeout" }), "timeout"],
    ["overloaded", new FailoverError("Overloaded", { reason: "overloaded", status: 529 }), "overloaded"],
  ])("does not bench the account on %s", async (_label, error, expectedReason) => {
    const reporter = createDirectProviderAccountFailureReporter({
      provider: "anthropic",
      profileId: "anthropic:one",
      now: () => NOW,
    });

    const verdict = await reporter!.report(error);
    expect(verdict.failoverReason).toBe(expectedReason);
    expect(verdict.profileFailureReason).toBeNull();
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(markProfileProbeFloor).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it.each([
    ["rate_limit", new FailoverError("429 rate limit exceeded", { reason: "rate_limit", status: 429 }), "rate_limit"],
    ["billing", new FailoverError("402 payment required", { reason: "billing", status: 402 }), "billing"],
    ["auth", new FailoverError("401 unauthorized", { reason: "auth", status: 401 }), "auth"],
    ["auth_permanent", new FailoverError("403 forbidden", { reason: "auth_permanent", status: 403 }), "auth_permanent"],
    [
      "session_expired",
      new FailoverError("410 session expired", { reason: "session_expired", status: 410 }),
      "session_expired",
    ],
  ])("benches the account on %s", async (_label, error, expectedReason) => {
    const reporter = createDirectProviderAccountFailureReporter({
      provider: "anthropic",
      profileId: "anthropic:one",
      now: () => NOW,
    });

    const verdict = await reporter!.report(error);
    expect(verdict.profileFailureReason).toBe(expectedReason);
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure.mock.calls[0]?.[0]).toMatchObject({
      profileId: "anthropic:one",
      reason: expectedReason,
    });
  });

  it("preserves status and retryAfterMs from provider error objects through toDirectProviderError", async () => {
    const reporter = createDirectProviderAccountFailureReporter({
      provider: "anthropic",
      profileId: "anthropic:one",
      now: () => NOW,
    });

    await reporter!.report(
      toDirectProviderError(
        {
          stopReason: "error",
          errorMessage: "Too many requests, rate limit exceeded",
          status: 429,
          retryAfterMs: 45_000,
        },
        "fallback",
      ),
    );

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloor).toHaveBeenCalledTimes(1);
    expect(markProfileProbeFloor.mock.calls[0]?.[0]).toMatchObject({
      profileId: "anthropic:one",
      until: NOW + 45_000,
    });
    expect(noteGenuineProviderRateLimitAsync).toHaveBeenCalledTimes(1);
  });

  it("updates lastFailureAt on a virtual-account 429 days after an older failure", async () => {
    const day1 = Date.parse("2026-12-03T22:57:41Z");
    const day12 = Date.parse("2026-12-14T13:21:26Z");
    const resetAt = Date.parse("2026-12-14T17:00:53Z");
    const profileId = "openai-codex:via:cliproxy:a6";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: {
          type: "api_key",
          provider: "openai-codex",
          key: "router-key", // secret-scan-ok: inert test fixture
          accountKind: "subscription",
          servedModels: ["gpt-6.3-astra"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "a6-ref",
            label: "CLIProxyAPI",
          },
        },
      },
      usageStats: {
        [profileId]: {
          lastFailureAt: day1,
        },
      },
    };
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
    });
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => {
        throw new Error("unused");
      },
      classifyError: () => ({
        kind: "account_model_cooldown",
        retryAt: resetAt,
        reason: "model_cooldown",
        trace: { connectionProfileId: "cliproxy:default", status: 429 },
      }),
      connectionHealth: () => ({ healthy: true }),
    });

    const reporter = createProviderAccountFailureReporter({
      provider: "openai-codex",
      profileId,
      modelId: "gpt-6.3-astra",
      store,
      now: () => day12,
    });
    const verdict = await reporter.report(
      Object.assign(new Error('OpenAI API error (429): {"type":"usage_limit_reached"}'), { status: 429 }),
    );

    expect(verdict.failoverReason).toBe("rate_limit");
    expect(verdict.cooldownUntil).toBe(resetAt);
    expect(store.usageStats?.[profileId]?.lastFailureAt).toBe(day12);
    expect(store.usageStats?.[profileId]?.modelCooldowns?.["gpt-6.3-astra"]?.until).toBe(resetAt);
  });

  it.each([
    ["model_cooldown", 1],
    ["auth_unavailable", 0],
  ])("asks whether all of a router's account is used up after a limit on one model: %s", async (reason, times) => {
    const profileId = "openai-codex:via:cliproxy:a6";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: {
          type: "api_key",
          provider: "openai-codex",
          key: "router-key", // secret-scan-ok: inert test fixture
          accountKind: "subscription",
          servedModels: ["gpt-6.3-astra"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "a6-ref",
            label: "CLIProxyAPI",
          },
        },
      },
      usageStats: {},
    };
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
    });
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => {
        throw new Error("unused");
      },
      classifyError: () => ({
        kind: "account_model_cooldown",
        retryAt: NOW + 60_000,
        reason,
        trace: { connectionProfileId: "cliproxy:default", status: 429 },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    await createProviderAccountFailureReporter({
      provider: "openai-codex",
      profileId,
      modelId: "gpt-6.3-astra",
      store,
      now: () => NOW,
    }).report(Object.assign(new Error("limit"), { status: 429 }));
    expect(restAccountIfFullAsync).toHaveBeenCalledTimes(times);
  });

  it("updates lastFailureAt and usageCooldownStartedAt on a client-key router quota 429 days after an older failure", async () => {
    const day1 = Date.parse("2026-12-03T22:57:41Z");
    const day12 = Date.parse("2026-12-14T13:21:26Z");
    const profileId = "cliproxy:default";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: {
          type: "api_key",
          provider: "cliproxy",
          key: "router-key", // secret-scan-ok: inert test fixture
        },
      },
      usageStats: {
        [profileId]: {
          lastFailureAt: day1,
          usageCooldownUntil: day1 + 3_600_000,
          usageCooldownReason: "plan-limit",
          usageCooldownStartedAt: day1,
        },
      },
    };
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
    });

    const reporter = createProviderAccountFailureReporter({
      provider: "cliproxy",
      profileId,
      modelId: "gpt-6.3-astra",
      store,
      now: () => day12,
    });
    const verdict = await reporter.report(
      Object.assign(
        new Error(
          '429 {"error":{"type":"rate_limit_error","code":"rate_limit_exceeded","message":"API key subscription quota exhausted: limit reached"}}',
        ),
        { status: 429, headers: { "retry-after": "3600" } },
      ),
    );

    expect(verdict.genuineRateLimit).toBe(true);
    expect(store.usageStats?.[profileId]?.usageCooldownUntil).toBe(day12 + 3_600_000);
    expect(store.usageStats?.[profileId]?.usageCooldownStartedAt).toBe(day12);
    expect(store.usageStats?.[profileId]?.lastFailureAt).toBe(day12);
  });
});
