import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileBinding } from "./auth-profile-rotation.js";
import {
  __testing,
  isAuthProfileRotationWorthy,
  runWithAuthProfileRotation,
  stripCredentialHeaders,
} from "./auth-profile-rotation.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { providerAccountFailureTesting } from "./cooldown/provider-account-failure.js";
import { FailoverError } from "./failover-error.js";

const loadAuthProfileStoreForRuntime = vi.fn();
const markAuthProfileFailure = vi.fn(async (_params: { profileId: string; reason: string }) => {});
const noteGenuineProviderRateLimitAsync = vi.fn(async (_params: { profileId: string }) => {});
const getApiKeyForModel = vi.fn();
const prepareProviderRuntimeAuth = vi.fn(async () => undefined);

const MODEL = {
  provider: "anthropic",
  id: "claude-haiku-4-5-20251001",
  api: "anthropic-messages",
} as unknown as Model<Api>;

/** Two anthropic accounts in an explicit order, neither cooled. */
function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:one": { type: "api_key", provider: "anthropic", key: "sk-one" },
      "anthropic:two": { type: "api_key", provider: "anthropic", key: "sk-two" },
    },
    order: { anthropic: ["anthropic:one", "anthropic:two"] },
    usageStats: {},
  } as AuthProfileStore;
}

beforeEach(() => {
  vi.clearAllMocks();
  loadAuthProfileStoreForRuntime.mockReturnValue(makeStore());
  prepareProviderRuntimeAuth.mockResolvedValue(undefined);
  getApiKeyForModel.mockImplementation(async (params: { profileId?: string }) => ({
    apiKey: `key-for-${params.profileId}`, // secret-scan-ok -- test fixture, not a credential
    profileId: params.profileId,
    source: `profile:${params.profileId}`,
    mode: "api-key" as const,
  }));
  __testing.setDepsForTest({
    loadAuthProfileStoreForRuntime,
    getApiKeyForModel,
    prepareProviderRuntimeAuth,
  } as unknown as Parameters<typeof __testing.setDepsForTest>[0]);
  providerAccountFailureTesting.setDepsForTest({
    markAuthProfileFailure,
    noteGenuineProviderRateLimitAsync,
  } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
});

afterEach(() => {
  __testing.setDepsForTest(null);
  providerAccountFailureTesting.setDepsForTest(null);
});

describe("runWithAuthProfileRotation", () => {
  it("moves to the next account when the first one's credential is rejected", async () => {
    const seen: (string | undefined)[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "anthropic:one") {
          throw new Error("403 terminated");
        }
        return "summary";
      },
    });

    expect(result).toBe("summary");
    expect(seen).toEqual(["anthropic:one", "anthropic:two"]);
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure.mock.calls[0]?.[0]).toMatchObject({
      profileId: "anthropic:one",
      reason: "auth",
    });
  });

  it("records a genuine rate limit only against the failing account before sibling success", async () => {
    const seen: (string | undefined)[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      now: () => 1_700_000_000_000,
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "anthropic:one") {
          throw new Error("429 rate limit exceeded");
        }
        return "summary";
      },
    });

    expect(result).toBe("summary");
    expect(seen).toEqual(["anthropic:one", "anthropic:two"]);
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

  it("rotates past a profile whose oauth refresh is deferred and serves from the sibling (#483)", async () => {
    const seen: (string | undefined)[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "anthropic:one") {
          throw new FailoverError(
            "OAuth token refresh for anthropic is temporarily delayed. Retry after 2970 seconds.",
            {
              reason: "overloaded",
              provider: "anthropic",
              profileId: "anthropic:one",
              code: "oauth_refresh_retry_deferred",
              retryAfterMs: 2_970_000,
            },
          );
        }
        return "summary";
      },
    });

    expect(result).toBe("summary");
    expect(seen).toEqual(["anthropic:one", "anthropic:two"]);
  });

  it("leads with the healthy sibling when a profile sits in refresh backoff (#483)", async () => {
    const now = Date.now();
    const store = makeStore();
    store.usageStats = {
      "anthropic:one": {
        oauthRefreshFailure: {
          credentialHash: "hash-one",
          kind: "transient",
          attemptCount: 9,
          failedAt: now - 60 * 60_000,
          retryAt: now + 30 * 60_000,
        },
      },
    };
    loadAuthProfileStoreForRuntime.mockReturnValue(store);

    const seen: (string | undefined)[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        return "summary";
      },
    });

    expect(result).toBe("summary");
    expect(seen).toEqual(["anthropic:two"]);
  });

  it("propagates a non-auth failure from the first attempt without burning accounts", async () => {
    const attempt = vi.fn(async () => {
      throw new Error("prompt is too long: 219281 tokens > 200000 maximum");
    });

    await expect(
      runWithAuthProfileRotation({
        model: MODEL,
        preferredProfileId: "anthropic:one",
        fallback: { apiKey: "inherited" },
        attempt,
      }),
    ).rejects.toThrow(/prompt is too long/);

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
  });

  it("moves on from an account with too many requests open, and rests no account", async () => {
    const seen: (string | undefined)[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "anthropic:one") {
          throw new Error("429: API key concurrency limit reached: 1 active requests of 1 allowed.");
        }
        return "summary";
      },
    });

    expect(result).toBe("summary");
    expect(seen).toEqual(["anthropic:one", "anthropic:two"]);
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
  });

  it("does not rotate on a transient provider throttle", async () => {
    const attempt = vi.fn(async () => {
      throw new Error("Rate limited");
    });

    await expect(
      runWithAuthProfileRotation({
        model: MODEL,
        preferredProfileId: "anthropic:one",
        fallback: { apiKey: "inherited" },
        attempt,
      }),
    ).rejects.toThrow(/Rate limited/);

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
  });

  it("throws the last auth failure once every account is exhausted", async () => {
    const events: string[] = [];
    await expect(
      runWithAuthProfileRotation({
        model: MODEL,
        preferredProfileId: "anthropic:one",
        fallback: { apiKey: "inherited" },
        onEvent: (event) => events.push(event.kind),
        attempt: async () => {
          throw new Error("401 unauthorized");
        },
      }),
    ).rejects.toThrow(/401 unauthorized/);

    expect(markAuthProfileFailure).toHaveBeenCalledTimes(2);
    expect(events).toContain("exhausted");
  });

  it("asks the next account when the one Arc placed was switched off, though all are only when picked", async () => {
    loadAuthProfileStoreForRuntime.mockReturnValue({
      ...makeStore(),
      accountPlace: { "anthropic:one": "not_routable", "anthropic:two": "not_routable" },
      arcUse: { "anthropic:one": { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    });
    const seen: (string | undefined)[] = [];
    await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      preferredPlaced: true,
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        return "summary";
      },
    });
    expect(seen).toEqual(["anthropic:two"]);
  });

  it("asks nobody when the caller's own account is off in Arc and the other is only when picked", async () => {
    loadAuthProfileStoreForRuntime.mockReturnValue({
      ...makeStore(),
      accountPlace: { "anthropic:one": "not_routable", "anthropic:two": "not_routable" },
      arcUse: { "anthropic:one": { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    });
    const attempt = vi.fn(async () => "summary");

    await expect(
      runWithAuthProfileRotation({
        model: MODEL,
        preferredProfileId: "anthropic:one",
        fallback: { apiKey: "inherited" },
        attempt,
      }),
    ).rejects.toMatchObject({ reason: "no_usable_account", code: "not_used_in_arc", profileId: "anthropic:one" });

    expect(attempt).not.toHaveBeenCalled();
  });

  it("uses the caller's own binding verbatim when the provider has no profiles", async () => {
    loadAuthProfileStoreForRuntime.mockReturnValue({
      version: 1,
      profiles: {},
      order: {},
      usageStats: {},
    } as AuthProfileStore);
    const attempt = vi.fn(async (_binding: AuthProfileBinding) => "summary");

    await runWithAuthProfileRotation({
      model: MODEL,
      fallback: { apiKey: "env-key" },
      inheritedHeaders: { authorization: "Bearer inherited", "anthropic-beta": "oauth" },
      attempt,
    });

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt.mock.calls[0]?.[0]).toMatchObject({
      apiKey: "env-key",
      rotated: false,
      // Untouched: nothing rotated, so the runtime credential still belongs.
      headers: { authorization: "Bearer inherited", "anthropic-beta": "oauth" },
    });
  });

  it("drops the previous account's credential headers once it rotates", async () => {
    const bindings: { rotated: boolean; headers?: Record<string, string> }[] = [];
    await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      inheritedHeaders: { authorization: "Bearer one", "anthropic-beta": "oauth-2025-04-20" },
      attempt: async (binding) => {
        bindings.push({ rotated: binding.rotated, headers: binding.headers });
        if (binding.profileId === "anthropic:one") {
          throw new Error("403 terminated");
        }
        return "summary";
      },
    });

    expect(bindings[0]).toEqual({
      rotated: false,
      headers: { authorization: "Bearer one", "anthropic-beta": "oauth-2025-04-20" },
    });
    // The stale bearer would have overridden the rotated key and silently
    // re-sent the dead account: rotation that changes nothing.
    expect(bindings[1]).toEqual({
      rotated: true,
      headers: { "anthropic-beta": "oauth-2025-04-20" },
    });
  });

  it("skips an account whose credential cannot be resolved and keeps going", async () => {
    getApiKeyForModel.mockImplementation(async (params: { profileId?: string }) => {
      if (params.profileId === "anthropic:one") {
        throw new Error("keychain unavailable");
      }
      return {
        apiKey: "key-for-two",
        profileId: params.profileId,
        source: "profile:two",
        mode: "api-key" as const,
      };
    });
    const events: string[] = [];

    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      onEvent: (event) => events.push(event.kind),
      attempt: async () => "summary",
    });

    expect(result).toBe("summary");
    expect(events).toContain("resolve_failed");
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
  });

  it("keeps header credentials on the first attempt when no account was named", async () => {
    // A runtime credential can live only in a header. Stripping it because the
    // caller had no pin would break a provider that never rotated at all.
    const attempt = vi.fn(async (_binding: AuthProfileBinding) => "summary");
    await runWithAuthProfileRotation({
      model: MODEL,
      fallback: { apiKey: "inherited" },
      inheritedHeaders: { "cf-aig-authorization": "Bearer gateway" },
      attempt,
    });

    expect(attempt.mock.calls[0]?.[0]).toMatchObject({
      rotated: false,
      headers: { "cf-aig-authorization": "Bearer gateway" },
    });
  });

  it("carries a provider plugin's rewritten base url onto the binding", async () => {
    prepareProviderRuntimeAuth.mockResolvedValue({
      baseUrl: "https://gateway.example/anthropic",
    } as never);
    const attempt = vi.fn(async (_binding: AuthProfileBinding) => "summary");

    await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      attempt,
    });

    expect(attempt.mock.calls[0]?.[0]).toMatchObject({
      baseUrl: "https://gateway.example/anthropic",
    });
  });
});

describe("a call held to its account (turn-end compaction, account placement part 6)", () => {
  /** Three accounts, so a placer's choice is visible against the order's next. */
  function threeAccounts(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
    const base = makeStore();
    return {
      ...base,
      profiles: {
        ...base.profiles,
        "anthropic:three": { type: "api_key", provider: "anthropic", key: "sk-three" },
      },
      order: { anthropic: ["anthropic:one", "anthropic:two", "anthropic:three"] },
      ...over,
    } as AuthProfileStore;
  }

  it("a compaction's move goes where the placer says, not to the order's next account", async () => {
    loadAuthProfileStoreForRuntime.mockReturnValue(threeAccounts());
    const seen: (string | undefined)[] = [];
    const offered: string[][] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "anthropic:one",
      fallback: { apiKey: "inherited" },
      chooseMove: (available) => {
        offered.push([...available]);
        return "anthropic:three";
      },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "anthropic:one") {
          throw new Error("429 rate limit exceeded");
        }
        return "summary";
      },
    });
    expect(result).toBe("summary");
    expect(seen).toEqual(["anthropic:one", "anthropic:three"]);
    expect(offered.at(-1)).toEqual(["anthropic:two", "anthropic:three"]);
  });
});

describe("isAuthProfileRotationWorthy", () => {
  it.each([
    ["403 terminated", "auth"],
    ["401 unauthorized", "auth"],
    ["invalid_api_key", "auth_permanent"],
    ["payment required", "billing"],
  ])("rotates on %s", (message, reason) => {
    const verdict = isAuthProfileRotationWorthy(new Error(message));
    expect(verdict.rotate).toBe(true);
    expect(verdict.reason).toBe(reason);
  });

  it.each(["prompt is too long: 219281 tokens > 200000 maximum", "Rate limited", "overloaded_error", "fetch failed"])(
    "does not rotate on %s",
    (message) => {
      expect(isAuthProfileRotationWorthy(new Error(message)).rotate).toBe(false);
    },
  );
});

describe("stripCredentialHeaders", () => {
  it("removes credential headers case-insensitively and keeps the rest", () => {
    expect(
      stripCredentialHeaders({
        Authorization: "Bearer x",
        "X-Api-Key": "k",
        "cf-aig-authorization": "g",
        "anthropic-beta": "oauth",
      }),
    ).toEqual({ "anthropic-beta": "oauth" });
  });

  it("returns the same object when there is nothing to strip", () => {
    const headers = { "anthropic-beta": "oauth" };
    expect(stripCredentialHeaders(headers)).toBe(headers);
  });

  it("passes undefined through", () => {
    expect(stripCredentialHeaders(undefined)).toBeUndefined();
  });
});
