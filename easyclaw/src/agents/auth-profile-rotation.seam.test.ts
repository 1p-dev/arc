import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing as providerResultTesting, registerDispatchFaultHook } from "../canon/provider-result.js";
import {
  __testing as rotationTesting,
  type AuthProfileRotationEvent,
  runWithAuthProfileRotation,
} from "./auth-profile-rotation.js";
import { __testing as rescueTesting } from "./auth-profiles/oauth-refresh-rescue.js";
import type { ProviderOAuthRefreshResult } from "./auth-profiles/provider-refresh.js";
import { providerAccountFailureTesting } from "./cooldown/provider-account-failure.js";
import type { AuthProfileStore } from "./auth-profiles.js";

const MODEL = { provider: "acme", id: "acme-1", api: "openai-completions" } as never;

const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "acme:a": { type: "api_key", provider: "acme", key: "ka" },
    "acme:b": { type: "api_key", provider: "acme", key: "kb" },
  },
};

function wireDeps(markSpy: ReturnType<typeof vi.fn>) {
  rotationTesting.setDepsForTest({
    loadAuthProfileStoreForRuntime: () => STORE,
    getApiKeyForModel: async ({ profileId }: { profileId?: string }) => ({
      apiKey: `key-${profileId}`,
      mode: "api_key",
      profileId,
    }),
    prepareProviderRuntimeAuth: async () => undefined,
  } as never);
  providerAccountFailureTesting.setDepsForTest({
    markAuthProfileFailure: markSpy as never,
    noteGenuineProviderRateLimitAsync: vi.fn() as never,
  });
}

afterEach(() => {
  rotationTesting.setDepsForTest(null);
  providerAccountFailureTesting.setDepsForTest(null);
  providerResultTesting.setDepsForTest(null);
  providerResultTesting.clearRegistryForTest();
  rescueTesting.setRefreshForTest(null);
});

describe("rotation through the canon dispatch seam", () => {
  it("classifies a real failure exactly once and records the seam's verdict", async () => {
    const mark = vi.fn(async (_params: { reason: string }) => {});
    wireDeps(mark);
    const classify = vi.fn(() => ({
      failoverReason: "auth" as const,
      profileFailureReason: "auth" as const,
      shouldRotate: true,
      genuineRateLimit: false,
      message: "401 unauthorized",
    }));
    providerResultTesting.setDepsForTest({ genericClassify: classify });

    const attempts: string[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: {},
      attempt: async (binding) => {
        attempts.push(binding.profileId ?? "none");
        if (attempts.length === 1) {
          throw new Error("401 unauthorized");
        }
        return "served";
      },
    });

    expect(result).toBe("served");
    expect(attempts).toHaveLength(2);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark.mock.calls[0][0]).toMatchObject({ reason: "auth" });
  });

  it("routes an injected class-O fault through rotation but refuses durable writes", async () => {
    const mark = vi.fn(async () => {});
    wireDeps(mark);
    const classify = vi.fn();
    providerResultTesting.setDepsForTest({ genericClassify: classify as never });

    let faults = 0;
    registerDispatchFaultHook(({ profileId }) => {
      if (profileId === "acme:a" && faults++ === 0) {
        return {
          error: new Error("injected: account a unavailable"),
          assessment: {
            verdict: "auth",
            profileFailureReason: "auth",
            shouldRotate: true,
            injected: { faultId: "drill-1" },
            evidence: {},
          },
        };
      }
      return null;
    });

    const attempts: string[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: {},
      attempt: async (binding) => {
        attempts.push(binding.profileId ?? "none");
        return "served";
      },
    });

    expect(result).toBe("served");
    // The fault consumed account a without a real attempt; b served for real.
    expect(attempts).toEqual(["acme:b"]);
    expect(classify).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
  });
});

// The #498 refresh rescue at this seam, through the REAL helper (its gates
// read the real policy table and store) with only the exchange stubbed.
describe("oauth refresh rescue at the rotation seam (#498)", () => {
  const WEEK = 7 * 24 * 60 * 60_000;

  function oauthStore(): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        // The lie shape: the store claims a week of validity while the
        // provider rejects the access token.
        "acme:a": {
          type: "oauth",
          provider: "acme",
          access: "stale-a",
          refresh: "alive-a",
          expires: Date.now() + WEEK,
        },
        "acme:b": {
          type: "oauth",
          provider: "acme",
          access: "ok-b",
          refresh: "alive-b",
          expires: Date.now() + WEEK,
        },
      },
    };
  }

  function wireOAuthDeps(
    mark: ReturnType<typeof vi.fn>,
    store: AuthProfileStore,
    seenStores: AuthProfileStore[],
  ) {
    rotationTesting.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => store,
      getApiKeyForModel: async (params: { profileId?: string; store: AuthProfileStore }) => {
        seenStores.push(params.store);
        return { apiKey: `key-${params.profileId}`, mode: "oauth", profileId: params.profileId };
      },
      prepareProviderRuntimeAuth: async () => undefined,
    } as never);
    providerAccountFailureTesting.setDepsForTest({
      markAuthProfileFailure: mark as never,
      noteGenuineProviderRateLimitAsync: vi.fn() as never,
    });
    providerResultTesting.setDepsForTest({
      genericClassify: () => ({
        failoverReason: "auth" as const,
        profileFailureReason: "auth" as const,
        shouldRotate: true,
        genuineRateLimit: false,
        message: "401 token expired",
      }),
    });
  }

  it("lie shape: refresh fires, the SAME account retries on the fresh store, nothing benches", async () => {
    const mark = vi.fn(async (_params: { profileId?: string; reason?: string }) => {});
    const stale = oauthStore();
    const fresh = oauthStore();
    fresh.profiles["acme:a"] = { ...fresh.profiles["acme:a"], access: "fresh-a" } as never;
    const seenStores: AuthProfileStore[] = [];
    wireOAuthDeps(mark, stale, seenStores);
    const refresh = vi.fn(
      async (): Promise<ProviderOAuthRefreshResult> => ({
        status: "updated",
        store: fresh,
        credential: fresh.profiles["acme:a"] as never,
      }),
    );
    rescueTesting.setRefreshForTest(refresh as never);

    const events: AuthProfileRotationEvent[] = [];
    const attempts: string[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: {},
      attempt: async (binding) => {
        attempts.push(binding.profileId ?? "none");
        if (attempts.length === 1) {
          throw new Error("401 token expired");
        }
        return "served";
      },
      onEvent: (event) => events.push(event),
    });

    expect(result).toBe("served");
    // Same account twice -- rescue, not rotation.
    expect(attempts).toEqual(["acme:a", "acme:a"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "acme:a", source: "reactive_rescue", force: true }),
    );
    // The retry resolved against the POST-REFRESH snapshot, not the lying one.
    expect(seenStores[1]).toBe(fresh);
    // A rescued attempt records no durable verdict.
    expect(mark).not.toHaveBeenCalled();
    expect(events).toEqual([{ kind: "refresh_rescue", profileId: "acme:a", outcome: "refreshed" }]);
  });

  it("terminal half: a failed refresh earns today's bench-and-rotate, no loop", async () => {
    const mark = vi.fn(async (_params: { profileId?: string; reason?: string }) => {});
    const seenStores: AuthProfileStore[] = [];
    wireOAuthDeps(mark, oauthStore(), seenStores);
    const refresh = vi.fn(
      async (): Promise<ProviderOAuthRefreshResult> => ({
        status: "exchange_failed",
        diagnostic: { code: "invalid_refresh_token" } as never,
        message: "OAuth refresh returned an invalid response (code invalid_refresh_token)",
      }),
    );
    rescueTesting.setRefreshForTest(refresh as never);

    const events: AuthProfileRotationEvent[] = [];
    const attempts: string[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: {},
      attempt: async (binding) => {
        attempts.push(binding.profileId ?? "none");
        if (binding.profileId === "acme:a") {
          throw new Error("401 token expired");
        }
        return "served";
      },
      onEvent: (event) => events.push(event),
    });

    expect(result).toBe("served");
    expect(attempts).toEqual(["acme:a", "acme:b"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    // The verdict is earned: the original failure benches and rotation runs.
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "acme:a", reason: "auth" }),
    );
    expect(events[0]).toEqual({
      kind: "refresh_rescue",
      profileId: "acme:a",
      outcome: "refresh_failed",
    });
    expect(events[1]).toMatchObject({ kind: "rotate", from: "acme:a", to: "acme:b" });
  });

  it("bounded once: a second auth failure after a successful rescue benches and rotates", async () => {
    const mark = vi.fn(async (_params: { profileId?: string; reason?: string }) => {});
    const store = oauthStore();
    const seenStores: AuthProfileStore[] = [];
    wireOAuthDeps(mark, store, seenStores);
    const refresh = vi.fn(
      async (): Promise<ProviderOAuthRefreshResult> => ({
        status: "updated",
        store,
        credential: store.profiles["acme:a"] as never,
      }),
    );
    rescueTesting.setRefreshForTest(refresh as never);

    const attempts: string[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: {},
      attempt: async (binding) => {
        attempts.push(binding.profileId ?? "none");
        if (binding.profileId === "acme:a") {
          throw new Error("401 token expired");
        }
        return "served";
      },
    });

    expect(result).toBe("served");
    // a fails, rescue, a fails AGAIN (real auth problem), bench + rotate to b.
    expect(attempts).toEqual(["acme:a", "acme:a", "acme:b"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledTimes(1);
  });

  it("a drill never spends a real refresh", async () => {
    const mark = vi.fn(async () => {});
    const seenStores: AuthProfileStore[] = [];
    wireOAuthDeps(mark, oauthStore(), seenStores);
    const refresh = vi.fn();
    rescueTesting.setRefreshForTest(refresh as never);

    let faults = 0;
    registerDispatchFaultHook(({ profileId }) => {
      if (profileId === "acme:a" && faults++ === 0) {
        return {
          error: new Error("injected: signed_out drill"),
          assessment: {
            verdict: "auth",
            profileFailureReason: "auth",
            shouldRotate: true,
            injected: { faultId: "drill-1" },
            evidence: {},
          },
        };
      }
      return null;
    });

    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: {},
      attempt: async () => "served",
    });

    expect(result).toBe("served");
    expect(refresh).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
  });
});
