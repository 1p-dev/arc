import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import type { UsageProviderId } from "./provider-usage.types.js";

const resolveProviderUsageAuthWithPluginMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
);

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageAuthWithPlugin: resolveProviderUsageAuthWithPluginMock,
}));

import { resolveProviderAuths } from "./provider-usage.auth.js";

type UsageAuthCtx = {
  resolveApiKeyFromConfigAndStore: (options?: { providerIds?: string[] }) => string | undefined;
  resolveApiKey: (options?: { providerIds?: string[] }) => Promise<string | undefined>;
};

function ctxOf(raw: unknown): UsageAuthCtx {
  return (raw as { context: UsageAuthCtx }).context;
}

/** The Kimi Code plugin's own resolveUsageAuth (extensions/kimi-coding/index.ts): the async helper, its three ids. */
function kimiLikePlugin() {
  resolveProviderUsageAuthWithPluginMock.mockImplementation(async (raw: unknown) => {
    const token = await ctxOf(raw).resolveApiKey({ providerIds: ["kimi", "kimi-code", "kimi-coding"] }); // secret-scan-ok: resolver call, no literal
    return token ? { token } : null;
  });
}

/** Z.AI's and MiniMax's resolveUsageAuth: the synchronous helper only. */
function syncHelperPlugin(providerIds?: string[]) {
  resolveProviderUsageAuthWithPluginMock.mockImplementation(async (raw: unknown) => {
    const token = ctxOf(raw).resolveApiKeyFromConfigAndStore(providerIds ? { providerIds } : {}); // secret-scan-ok: resolver call, no literal
    return token ? { token } : null;
  });
}

function useStore(profiles: Record<string, unknown>) {
  replaceRuntimeAuthProfileStoreSnapshots([{ store: { version: 1, profiles } as AuthProfileStore }]);
}

describe("resolveProviderAuths: one usage read per stored key (router plan v2, B-5b)", () => {
  beforeEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    resolveProviderUsageAuthWithPluginMock.mockReset();
    resolveProviderUsageAuthWithPluginMock.mockResolvedValue(null);
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
  });

  it("reads two keys of one provider apart, each with its own key and profileId", async () => {
    useStore({
      "kimi:default": { type: "api_key", provider: "kimi", key: "kimi-key-one" }, // secret-scan-ok: inert fixture
      "kimi:work": {
        type: "api_key",
        provider: "kimi-coding",
        key: "kimi-key-two", // secret-scan-ok: inert fixture
        metadata: { displayName: "Work" },
      },
    });
    kimiLikePlugin();

    const auths = await resolveProviderAuths({ providers: ["kimi"] });

    expect(auths).toEqual([
      { provider: "kimi", token: "kimi-key-one", profileId: "kimi:default", credentialType: "api_key" }, // secret-scan-ok: inert fixture
      {
        provider: "kimi",
        token: "kimi-key-two", // secret-scan-ok: inert fixture
        profileId: "kimi:work",
        displayName: "Work",
        credentialType: "api_key",
      },
    ]);
    expect(resolveProviderUsageAuthWithPluginMock).toHaveBeenCalledTimes(2);
  });

  it("gives one key the same single read as before, now stamped with its profileId", async () => {
    useStore({ "kimi:default": { type: "api_key", provider: "kimi", key: "kimi-only-key" } }); // secret-scan-ok: inert fixture
    kimiLikePlugin();

    await expect(resolveProviderAuths({ providers: ["kimi"] })).resolves.toEqual([
      { provider: "kimi", token: "kimi-only-key", profileId: "kimi:default", credentialType: "api_key" }, // secret-scan-ok: inert fixture
    ]);
    expect(resolveProviderUsageAuthWithPluginMock).toHaveBeenCalledTimes(1);
  });

  it("carries stored account metadata onto api-key usage auth when present", async () => {
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: { "kimi:default": { type: "api_key", provider: "kimi", key: "kimi-only-key" } }, // secret-scan-ok: inert fixture
          accounts: { "kimi:default": { email: "kimi@example.test", name: "Kimi Account" } }, // pii-ok: fake fixture address
        } as unknown as AuthProfileStore,
      },
    ]);
    kimiLikePlugin();

    await expect(resolveProviderAuths({ providers: ["kimi"] })).resolves.toEqual([
      {
        provider: "kimi",
        token: "kimi-only-key", // secret-scan-ok: inert fixture
        profileId: "kimi:default",
        account: { email: "kimi@example.test", name: "Kimi Account" }, // pii-ok: fake fixture address
        credentialType: "api_key",
      },
    ]);
  });

  it("restricts the synchronous helper to the one profile being read", async () => {
    useStore({
      "zai:default": { type: "api_key", provider: "zai", key: "zai-key-one" }, // secret-scan-ok: inert fixture
      "z-ai:second": { type: "api_key", provider: "z-ai", key: "zai-key-two" }, // secret-scan-ok: inert fixture
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "not-zai-key" }, // secret-scan-ok: inert fixture
    });
    syncHelperPlugin(["zai", "z-ai", "anthropic"]);

    const auths = await resolveProviderAuths({ providers: ["zai"] });

    expect(auths.map((auth) => [auth.profileId, auth.token])).toEqual([
      ["zai:default", "zai-key-one"],
      ["z-ai:second", "zai-key-two"],
    ]);
  });

  it("restricts a helper called with no ids (MiniMax, Xiaomi) to the provider's one profile", async () => {
    useStore({
      "minimax:a": { type: "api_key", provider: "minimax", key: "mm-key-a" }, // secret-scan-ok: inert fixture
      "minimax:b": { type: "token", provider: "minimax", token: "mm-token-b" }, // secret-scan-ok: inert fixture
    });
    syncHelperPlugin();

    const auths = await resolveProviderAuths({ providers: ["minimax"] });

    expect(auths.map((auth) => [auth.profileId, auth.token, auth.credentialType])).toEqual([
      ["minimax:a", "mm-key-a", "api_key"],
      ["minimax:b", "mm-token-b", "api_key"],
    ]);
  });

  it.skipIf(!isOptionalAddonPresent("player-one-provider"))(
    "adds nothing for a key the plugin resolves nothing for, and still reads the next",
    async () => {
      useStore({
        "player-one-provider:old": { type: "api_key", provider: "player-one-provider", key: "" },
        "player-one-provider:default": {
          type: "api_key",
          provider: "player-one-provider",
          key: "p1-live-key", // secret-scan-ok: inert fixture
        },
      });
      resolveProviderUsageAuthWithPluginMock.mockImplementation(async (raw: unknown) => {
        const token = await ctxOf(raw).resolveApiKey({ providerIds: ["player-one-provider"] }); // secret-scan-ok: resolver call, no literal
        return token ? { token } : null;
      });

      await expect(resolveProviderAuths({ providers: ["player-one-provider"] })).resolves.toEqual([
        {
          provider: "player-one-provider",
          token: "p1-live-key", // secret-scan-ok: inert fixture
          profileId: "player-one-provider:default",
          credentialType: "api_key",
        },
      ]);
      expect(resolveProviderUsageAuthWithPluginMock).toHaveBeenCalledTimes(2);
    },
  );

  it("never reads an OAuth or machine profile of an api-key provider, nor loads the plugin for none", async () => {
    useStore({
      "kimi:signin": { type: "oauth", provider: "kimi", access: "a", refresh: "r", expires: Date.now() + 60_000 },
      "kimi:computer": { type: "machine", provider: "kimi", nodeId: "node-1" },
    });
    kimiLikePlugin();

    await expect(resolveProviderAuths({ providers: ["kimi" as UsageProviderId] })).resolves.toEqual([]);
    expect(resolveProviderUsageAuthWithPluginMock).not.toHaveBeenCalled();
  });
});
