import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { FailoverError } from "../failover-error.js";
import {
  createDirectProviderAccountFailureReporter,
  createProviderAccountFailureReporter,
  isAbortLikeError,
  providerAccountFailureTesting,
} from "./provider-account-failure.js";

const NOW = 1_700_000_000_000;
const ensureAuthProfileStore = vi.fn((_agentDir?: string) => makeStore());
const markAuthProfileFailure = vi.fn(async (_params: { profileId: string; reason: string }) => {});
const noteGenuineProviderRateLimitAsync = vi.fn(async (_params: { profileId: string }) => {});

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
  noteGenuineProviderRateLimitAsync.mockResolvedValue(undefined);
  providerAccountFailureTesting.setDepsForTest({
    ensureAuthProfileStore,
    markAuthProfileFailure,
    noteGenuineProviderRateLimitAsync,
  } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
});

afterEach(() => {
  providerAccountFailureTesting.setDepsForTest(null);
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
});
