import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelAccountRefusals } from "../canon/model-account-refusal.js";
import { __testing, runWithAuthProfileRotation } from "./auth-profile-rotation.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./auth-profiles/types.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";

// Virtual accounts serve only their own models (`servedModels`). A turn on a model one virtual
// account lacks passes it over and is served by the next serving account without spending a request
// on the account that would refuse it.

const loadAuthProfileStoreForRuntime = vi.fn();
const getApiKeyForModel = vi.fn();
const prepareProviderRuntimeAuth = vi.fn(async () => undefined);

const MODEL = { provider: "google", id: "gemini-4-neon-xhigh", api: "openai-completions" } as unknown as Model<Api>;
const KEY_REF = { source: "vault" as const, provider: "player-one", id: "item-cliproxy-client" };

function virtualAccount(prefix: string, servedModels: string[]): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "google",
    keyRef: KEY_REF,
    accountKind: "subscription",
    servedModels,
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `ref-${prefix}`,
      label: "CLIProxyAPI",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearModelAccountRefusals();
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => {
      throw new Error("unused");
    },
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  });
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
  clearVirtualAccountAdaptersForTests();
  __testing.setDepsForTest(null);
});

describe("virtual account model filtering during auth profile rotation", () => {
  it("passes over a virtual account that does not serve the model, and serves from the next one", async () => {
    loadAuthProfileStoreForRuntime.mockReturnValue({
      version: 1,
      profiles: {
        "google:via:cliproxy:a1": virtualAccount("a1", ["claude-opus-5-5"]),
        "google:via:cliproxy:a2": virtualAccount("a2", ["gemini-4-neon-xhigh"]),
        "google:direct": { type: "api_key", provider: "google", keyRef: KEY_REF },
      },
      order: { google: ["google:via:cliproxy:a1", "google:via:cliproxy:a2", "google:direct"] },
      usageStats: {},
    } as unknown as AuthProfileStore);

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
    expect(seen).toEqual(["google:via:cliproxy:a2"]);
  });

  it("asks every direct account when no virtual account filtering applies", async () => {
    loadAuthProfileStoreForRuntime.mockReturnValue({
      version: 1,
      profiles: {
        "google:a1": { type: "api_key", provider: "google", keyRef: KEY_REF },
        "google:a2": { type: "api_key", provider: "google", keyRef: KEY_REF },
      },
      order: { google: ["google:a1", "google:a2"] },
      usageStats: {},
    } as unknown as AuthProfileStore);

    const seen: (string | undefined)[] = [];
    await runWithAuthProfileRotation({
      model: MODEL,
      fallback: { apiKey: "inherited" },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        return "answered";
      },
    });
    expect(seen).toEqual(["google:a1"]);
  });
});
