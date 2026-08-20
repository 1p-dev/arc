import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing as providerResultTesting, registerDispatchFaultHook } from "../canon/provider-result.js";
import { __testing as rotationTesting, runWithAuthProfileRotation } from "./auth-profile-rotation.js";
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
