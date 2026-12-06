import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelAccountRefusals, isModelRefusedByAccount } from "../canon/model-account-refusal.js";
import { __testing, type AuthProfileRotationEvent, runWithAuthProfileRotation } from "./auth-profile-rotation.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { providerAccountFailureTesting } from "./cooldown/provider-account-failure.js";
import { isFailoverError } from "./failover-error.js";

/**
 * Ruling 27 for a refusal that benches nothing (#732).
 *
 * A ChatGPT-subscription account that lacks a plan-gated model refuses it by
 * name. The verdict is about THIS account and THIS model, so the walk owes the
 * tenant's other accounts a try before it leaves the model -- and owes none of
 * them a bench, because no credential did anything wrong.
 */

const loadAuthProfileStoreForRuntime = vi.fn();
const markAuthProfileFailure = vi.fn(async (_params: { profileId: string; reason: string }) => {});
const noteGenuineProviderRateLimitAsync = vi.fn(async (_params: { profileId: string }) => {});
const getApiKeyForModel = vi.fn();
const prepareProviderRuntimeAuth = vi.fn(async () => undefined);

const REFUSAL = "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.";

const MODEL = {
  provider: "openai-codex",
  id: "gpt-6-astra",
  api: "openai-codex-responses",
} as unknown as Model<Api>;

/** Three connected ChatGPT subscription accounts, none cooled. */
function makeStore(): AuthProfileStore {
  const expires = Date.now() + 3_600_000;
  return {
    version: 1,
    profiles: {
      "openai-codex:one": {
        type: "oauth",
        provider: "openai-codex",
        access: "access-one",
        refresh: "refresh-one",
        expires,
      },
      "openai-codex:two": {
        type: "oauth",
        provider: "openai-codex",
        access: "access-two",
        refresh: "refresh-two",
        expires,
      },
      "openai-codex:three": {
        type: "oauth",
        provider: "openai-codex",
        access: "access-three",
        refresh: "refresh-three",
        expires,
      },
    },
    order: { "openai-codex": ["openai-codex:one", "openai-codex:two", "openai-codex:three"] },
    usageStats: {},
  } as unknown as AuthProfileStore;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearModelAccountRefusals();
  loadAuthProfileStoreForRuntime.mockReturnValue(makeStore());
  prepareProviderRuntimeAuth.mockResolvedValue(undefined);
  getApiKeyForModel.mockImplementation(async (params: { profileId?: string }) => ({
    apiKey: `key-for-${params.profileId}`, // secret-scan-ok -- test fixture, not a credential
    profileId: params.profileId,
    source: `profile:${params.profileId}`,
    mode: "oauth" as const,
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
  clearModelAccountRefusals();
});

describe("a model one account lacks walks the tenant's other accounts (#732)", () => {
  it("serves from the second account when the first refuses the model, benching nothing", async () => {
    const seen: (string | undefined)[] = [];
    const events: AuthProfileRotationEvent[] = [];

    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "openai-codex:one",
      fallback: { apiKey: "inherited" },
      onEvent: (event) => events.push(event),
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "openai-codex:one") {
          throw new Error(REFUSAL);
        }
        return "answered";
      },
    });

    expect(result).toBe("answered");
    expect(seen).toEqual(["openai-codex:one", "openai-codex:two"]);
    // Nothing is the account's fault, so nothing is benched profile-wide.
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
    expect(noteGenuineProviderRateLimitAsync).not.toHaveBeenCalled();
    // One line per account tried, naming the reason.
    expect(events).toContainEqual({
      kind: "rotate",
      from: "openai-codex:one",
      to: "openai-codex:two",
      reason: "model_unavailable_on_account",
      message: REFUSAL,
    });
  });

  it("tries all three, then surfaces the refusal for the model chain to act on", async () => {
    const seen: (string | undefined)[] = [];

    await expect(
      runWithAuthProfileRotation({
        model: MODEL,
        preferredProfileId: "openai-codex:one",
        fallback: { apiKey: "inherited" },
        attempt: async (binding) => {
          seen.push(binding.profileId);
          throw new Error(REFUSAL);
        },
      }),
    ).rejects.toThrow(REFUSAL);

    expect(seen).toEqual(["openai-codex:one", "openai-codex:two", "openai-codex:three"]);
    expect(markAuthProfileFailure).not.toHaveBeenCalled();
  });

  it("memoises each refusal per account and per model", async () => {
    await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "openai-codex:one",
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        if (binding.profileId === "openai-codex:one") {
          throw new Error(REFUSAL);
        }
        return "answered";
      },
    });

    expect(
      isModelRefusedByAccount({ provider: "openai-codex", modelId: "gpt-6-astra", profileId: "openai-codex:one" }),
    ).toBe(true);
    // The account that SERVED is never memoed, and neither is an untried one.
    expect(
      isModelRefusedByAccount({ provider: "openai-codex", modelId: "gpt-6-astra", profileId: "openai-codex:two" }),
    ).toBe(false);
  });

  it("does not knock on a door that refused within the memo window", async () => {
    const seen: (string | undefined)[] = [];
    const attempt = async (binding: { profileId?: string }) => {
      seen.push(binding.profileId);
      if (binding.profileId === "openai-codex:one" || binding.profileId === "openai-codex:two") {
        throw new Error(REFUSAL);
      }
      return "answered";
    };

    await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "openai-codex:one",
      fallback: { apiKey: "inherited" },
      attempt,
    });
    expect(seen).toEqual(["openai-codex:one", "openai-codex:two", "openai-codex:three"]);

    seen.length = 0;
    await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "openai-codex:one",
      fallback: { apiKey: "inherited" },
      attempt,
    });
    // The second turn goes straight to the account that can serve.
    expect(seen).toEqual(["openai-codex:three"]);
  });

  it("leaves the model without dispatching once every account has refused it", async () => {
    const seen: (string | undefined)[] = [];
    const attempt = async (binding: { profileId?: string }) => {
      seen.push(binding.profileId);
      throw new Error(REFUSAL);
    };

    await expect(
      runWithAuthProfileRotation({ model: MODEL, fallback: { apiKey: "inherited" }, attempt }),
    ).rejects.toThrow();
    expect(seen).toHaveLength(3);

    seen.length = 0;
    const error = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: { apiKey: "inherited" },
      attempt,
    }).catch((err: unknown) => err);

    // No provider was asked anything: the memo already knows the answer, and
    // the reason is the one the model chain reads to move to the next model.
    expect(seen).toEqual([]);
    expect(isFailoverError(error)).toBe(true);
    expect(isFailoverError(error) ? error.reason : null).toBe("model_unavailable_on_account");
  });

  it("control: a credential rejection still benches and still rotates", async () => {
    const seen: (string | undefined)[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      preferredProfileId: "openai-codex:one",
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "openai-codex:one") {
          throw new Error("401 Unauthorized");
        }
        return "answered";
      },
    });

    expect(result).toBe("answered");
    expect(seen).toEqual(["openai-codex:one", "openai-codex:two"]);
    expect(markAuthProfileFailure).toHaveBeenCalledTimes(1);
    expect(
      isModelRefusedByAccount({ provider: "openai-codex", modelId: "gpt-6-astra", profileId: "openai-codex:one" }),
    ).toBe(false);
  });
});
