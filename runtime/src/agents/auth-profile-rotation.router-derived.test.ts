import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelAccountRefusals } from "../canon/model-account-refusal.js";
import { __testing, runWithAuthProfileRotation } from "./auth-profile-rotation.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { clearRouterManagementViews, setRouterManagementView } from "./providers/router-management-view.js";
import type { RouterManagementAccount } from "./providers/router-provider.types.js";

// Router full integration, S3: a derived router account serves only its own models. A turn on a model one derived
// account lacks passes it over and is served by the next account (the router's own, pooled one), without a request to
// the account that would refuse it.

const loadAuthProfileStoreForRuntime = vi.fn();
const getApiKeyForModel = vi.fn();
const prepareProviderRuntimeAuth = vi.fn(async () => undefined);

const MODEL = { provider: "cliproxy", id: "gemini-4-neon-xhigh", api: "openai-completions" } as unknown as Model<Api>;
const KEY_REF = { source: "vault", provider: "player-one", id: "item-cliproxy-client" };

function derived(prefix: string) {
  return {
    type: "api_key",
    provider: "cliproxy",
    keyRef: KEY_REF,
    metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: prefix },
  };
}

function account(prefix: string, models: string[]): RouterManagementAccount {
  return {
    ref: `ref-${prefix}`,
    type: prefix === "a1" ? "claude" : "antigravity",
    signIn: true,
    disabled: false,
    unavailable: false,
    requiresSignIn: false,
    quotaBlocked: false,
    cooldowns: [],
    models: models.map((id) => ({ id })),
    prefix,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearModelAccountRefusals();
  loadAuthProfileStoreForRuntime.mockReturnValue({
    version: 1,
    profiles: {
      "cliproxy:a1": derived("a1"),
      "cliproxy:a2": derived("a2"),
      "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
    },
    order: { cliproxy: ["cliproxy:a1", "cliproxy:a2", "cliproxy:default"] },
    usageStats: {},
  } as unknown as AuthProfileStore);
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
});

afterEach(() => {
  __testing.setDepsForTest(null);
  clearRouterManagementViews();
});

describe("a derived router account's own models (router full integration S3)", () => {
  it("passes over a derived account without the model, and serves from the next one", async () => {
    setRouterManagementView("cliproxy", {
      observedAt: 1,
      accounts: [account("a1", ["claude-opus-5-5"]), account("a2", ["gemini-4-neon-xhigh"])],
    });
    const seen: (string | undefined)[] = [];
    const result = await runWithAuthProfileRotation({
      model: MODEL,
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        return "answered";
      },
    });
    expect(result).toBe("answered");
    expect(seen).toEqual(["cliproxy:a2"]);
  });

  it("asks every account as before when the router's read is missing", async () => {
    const seen: (string | undefined)[] = [];
    await runWithAuthProfileRotation({
      model: MODEL,
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        return "answered";
      },
    });
    expect(seen).toEqual(["cliproxy:a1"]);
  });
});
