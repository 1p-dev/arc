// T-1208 (P1-1): account-test.ts routerProbe must anchor same-origin wire filtering to the
// validated approved proxy baseUrl (e.g. a host in PLAYER_ONE_EXTRA_PROXY_HOSTS) instead of known.baseUrl,
// and fail closed on any unapproved host without invoking probeProviderRouterCapabilities.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { accountTestHandlers } from "./account-test.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  resolveAccountConnection: vi.fn(),
  providerAccessStatus: vi.fn(),
  probeProviderAccount: vi.fn(),
  resolveProviderWireBaseUrls: vi.fn(),
  probeProviderRouterCapabilities: vi.fn(),
  resolveRouterPluginScopeForCapability: vi.fn(),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));
vi.mock("../../agents/providers/account-test/own-tests.js", () => ({
  findProviderOwnTest: () => undefined,
}));
vi.mock("../../agents/providers/provider-access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/provider-access.js")>()),
  resolveAccountConnection: mocks.resolveAccountConnection,
  providerAccessStatus: mocks.providerAccessStatus,
}));
vi.mock("../../agents/providers/account-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/account-probe.js")>()),
  probeProviderAccount: mocks.probeProviderAccount,
}));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  resolveProviderWireBaseUrls: mocks.resolveProviderWireBaseUrls,
  probeProviderRouterCapabilities: mocks.probeProviderRouterCapabilities,
}));
vi.mock("../../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.js")>()),
  resolveRouterPluginScopeForCapability: mocks.resolveRouterPluginScopeForCapability,
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

async function runAccountTestRpc(params: { provider: string; account: string }) {
  let payload: unknown;
  await accountTestHandlers["providers.testAccount"]({
    params,
    respond: (_ok: boolean, res: unknown) => {
      payload = res;
    },
    context: {
      loadGatewayModelCatalog: async () => [
        { provider: "player-one-provider", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
      ],
    },
  } as unknown as Parameters<(typeof accountTestHandlers)["providers.testAccount"]>[0]);
  return payload as { result?: { ok?: boolean; routerCapabilities?: unknown } };
}

describe("account-test routerProbe for approved Player One proxy hosts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue({
      version: 1,
      profiles: {
        "player-one-provider:default": {
          type: "api_key",
          provider: "player-one-provider",
          key: "sk-synth-key", // secret-scan-ok: inert test fixture
        },
      },
    });
    mocks.providerAccessStatus.mockReturnValue({ ok: true });
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "player-one-provider",
      model: "claude-haiku-5-5",
      profileId: "player-one-provider:default",
      status: "ok",
      latencyMs: 50,
    });
    mocks.resolveRouterPluginScopeForCapability.mockReturnValue({
      pluginIds: ["player-one-provider"],
      bundledIds: ["player-one-provider"],
      bundledOnly: true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("anchors wire filtering to PLAYER_ONE_EXTRA_PROXY_HOSTS and invokes probeProviderRouterCapabilities with extra-host wires", async () => {
    vi.stubEnv("PLAYER_ONE_EXTRA_PROXY_HOSTS", "proxy.example.com");
    mocks.resolveAccountConnection.mockResolvedValue({
      ok: true,
      apiKey: "sk-synth-extra-key", // secret-scan-ok: inert test fixture
      baseUrl: "https://proxy.example.com",
    });
    mocks.resolveProviderWireBaseUrls.mockReturnValue({
      "anthropic-messages": "https://proxy.example.com",
      "openai-responses": "https://proxy.example.com/v1",
      "openai-completions": "https://proxy.example.com/v1",
      "google-generative-ai": "https://proxy.example.com/v1beta",
    });
    mocks.probeProviderRouterCapabilities.mockResolvedValue({
      checkedAt: 1,
      wires: { "anthropic-messages": "verified" },
      promptCache: "unverified",
      nativeAnthropicWire: "verified",
      thinking: "unverified",
      sessionAffinity: "unverified",
      notices: [],
    });

    const res = await runAccountTestRpc({
      provider: "player-one-provider",
      account: "player-one-provider:default",
    });

    expect(res.result?.ok).toBe(true);
    expect(mocks.probeProviderRouterCapabilities).toHaveBeenCalledTimes(1);
    expect(mocks.probeProviderRouterCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "player-one-provider",
        context: expect.objectContaining({
          baseUrl: "https://proxy.example.com",
          wireBaseUrls: {
            "anthropic-messages": "https://proxy.example.com",
            "openai-responses": "https://proxy.example.com/v1",
            "openai-completions": "https://proxy.example.com/v1",
            "google-generative-ai": "https://proxy.example.com/v1beta",
          },
        }),
      }),
    );
  });

  it("fails closed on an unapproved baseUrl without calling probeProviderRouterCapabilities", async () => {
    mocks.resolveAccountConnection.mockResolvedValue({
      ok: true,
      apiKey: "sk-synth-never-sent", // secret-scan-ok: inert test fixture
      baseUrl: "https://proxy.example.com",
    });

    await runAccountTestRpc({
      provider: "player-one-provider",
      account: "player-one-provider:default",
    });

    expect(mocks.probeProviderRouterCapabilities).not.toHaveBeenCalled();
  });

  it("allows an operator-extension owner of a curated provider to run routerProbe while refusing an untrusted scope", async () => {
    mocks.resolveRouterPluginScopeForCapability.mockReturnValue({
      pluginIds: ["player-one-provider"],
      bundledIds: [],
      operatorIds: ["player-one-provider"],
      bundledOnly: true,
    });
    mocks.resolveAccountConnection.mockResolvedValue({
      ok: true,
      apiKey: "sk-synth-op-key", // secret-scan-ok: inert test fixture
      baseUrl: "https://providers.1p.dev",
    });
    mocks.resolveProviderWireBaseUrls.mockReturnValue({
      "anthropic-messages": "https://providers.1p.dev",
    });
    mocks.probeProviderRouterCapabilities.mockResolvedValue({
      checkedAt: 2,
      wires: { "anthropic-messages": "verified" },
      promptCache: "unverified",
      nativeAnthropicWire: "verified",
      thinking: "unverified",
      sessionAffinity: "unverified",
      notices: [],
    });

    const opRes = await runAccountTestRpc({
      provider: "player-one-provider",
      account: "player-one-provider:default",
    });
    expect(opRes.result?.ok).toBe(true);
    expect(mocks.probeProviderRouterCapabilities).toHaveBeenCalledTimes(1);

    // Without bundledIds or operatorIds, a curated provider must still fail closed before resolving apiKey.
    mocks.probeProviderRouterCapabilities.mockClear();
    mocks.resolveAccountConnection.mockClear();
    mocks.resolveRouterPluginScopeForCapability.mockReturnValue({
      pluginIds: ["rogue-plugin"],
      bundledIds: [],
      bundledOnly: true,
    });

    await runAccountTestRpc({
      provider: "player-one-provider",
      account: "player-one-provider:default",
    });
    expect(mocks.probeProviderRouterCapabilities).not.toHaveBeenCalled();
  });
});
