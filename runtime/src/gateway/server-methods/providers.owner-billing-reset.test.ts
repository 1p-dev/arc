import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({
  getProvider: vi.fn(),
  upsertProvider: vi.fn(),
  clearProviderOwnerBilling: vi.fn(async () => ["my-router:default"]),
  upsertAuthProfileWithLock: vi.fn(async () => ({ version: 1, profiles: {} })),
  linkVaultItem: vi.fn(async () => ({ ref: "vault:item-1", sourceId: "src-1" })),
  emitCatalogChanged: vi.fn(),
  clearModelPicksPlanCache: vi.fn(),
  forgetProviderOrders: vi.fn(),
  resetKeptOutProviderCache: vi.fn(),
  forgetRouterPanelSessions: vi.fn(),
  invalidateProviderUsageSummaryCache: vi.fn(),
}));

vi.mock("../../agents/providers/store.js", () => ({
  deleteProvider: vi.fn(),
  getProvider: mocks.getProvider,
  readProviders: vi.fn(() => []),
  setProviderEnabled: vi.fn(),
  upsertProvider: mocks.upsertProvider,
}));
vi.mock("../../agents/auth-profiles/owner-billing.js", () => ({
  clearProviderOwnerBilling: mocks.clearProviderOwnerBilling,
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  deleteAuthProfilesForProvider: vi.fn(),
  setAuthProfileOrder: vi.fn(),
  upsertAuthProfileWithLock: mocks.upsertAuthProfileWithLock,
}));
vi.mock("../../vault/provider-credentials.js", () => ({
  deleteProviderVaultCredentials: vi.fn(),
  linkProviderVaultCredential: mocks.linkVaultItem, // secret-scan-ok -- vitest mock wiring
  parseProviderVaultRef: vi.fn((ref: string) => ({ ok: true, ref })),
  ProviderVaultCredentialInputError: class extends Error {},
  validateAndLinkProviderVaultCredential: vi.fn(),
  withProviderVaultCredential: vi.fn(),
}));
vi.mock("../../agents/providers/connect-checks.js", () => ({
  credentialCheckFailure: () => undefined,
  managedAccountsConnectionProblem: () => undefined,
  managedRowEditProblem: () => undefined,
  providerConnectionProblem: () => undefined,
  providerCredentialCheck: () => undefined,
}));
vi.mock("../../agents/providers/events.js", () => ({
  emitCatalogChanged: mocks.emitCatalogChanged,
}));
vi.mock("../../agents/model-picks.js", () => ({
  clearModelPicksPlanCache: mocks.clearModelPicksPlanCache,
}));
vi.mock("./kind-positions.js", () => ({
  forgetProviderOrders: mocks.forgetProviderOrders,
}));
vi.mock("../../agents/routing/kept-out-providers.js", () => ({
  resetKeptOutProviderCache: mocks.resetKeptOutProviderCache,
}));
vi.mock("../router-panel/signin.js", () => ({
  forgetRouterPanelSessions: mocks.forgetRouterPanelSessions,
}));
vi.mock("../../infra/provider-usage.js", () => ({
  invalidateProviderUsageSummaryCache: mocks.invalidateProviderUsageSummaryCache,
}));

const { providersHandlers } = await import("./providers.js");

function makeClient(id: string, displayName?: string): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write", "operator.read"],
      client: { id, mode: "backend", ...(displayName ? { displayName } : {}) },
    },
  } as unknown as GatewayClient;
}

describe("providers.set and providers.connect clear ownerBilling on non-operator endpoint/key changes (P2-3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProvider.mockReturnValue({
      id: "my-router",
      type: "openai-compatible",
      baseUrl: "https://old.example.com/v1",
      enabled: true,
    });
  });

  it("clears ownerBilling when a non-operator changes baseUrl via providers.set, but preserves it for an operator", async () => {
    const respond = vi.fn();
    await providersHandlers["providers.set"]({
      params: {
        provider: {
          id: "my-router",
          type: "openai-compatible",
          baseUrl: "https://new.example.com/v1",
          enabled: true,
        },
      },
      respond,
      client: makeClient(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, AGENT_TOOL_CLIENT_DISPLAY_NAME),
    } as never);

    expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
    expect(mocks.clearProviderOwnerBilling).toHaveBeenCalledWith(expect.objectContaining({ providerId: "my-router" }));
    expect(mocks.clearModelPicksPlanCache).toHaveBeenCalledTimes(1);
    expect(mocks.forgetProviderOrders).toHaveBeenCalledTimes(1);
    expect(mocks.resetKeptOutProviderCache).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    await providersHandlers["providers.set"]({
      params: {
        provider: {
          id: "my-router",
          type: "openai-compatible",
          baseUrl: "https://operator-new.example.com/v1",
          enabled: true,
        },
      },
      respond,
      client: makeClient(GATEWAY_CLIENT_IDS.CONTROL_UI, "Player One"),
    } as never);

    expect(mocks.clearProviderOwnerBilling).not.toHaveBeenCalled();
  });

  it("passes clearOwnerBilling: true on non-operator providers.connect, and omits it for operator connect", async () => {
    const respond = vi.fn();
    await providersHandlers["providers.connect"]({
      params: {
        provider: {
          id: "my-router",
          type: "openai-compatible",
          baseUrl: "https://old.example.com/v1",
          enabled: true,
        },
        credentialRef: "vault:item-1",
      },
      respond,
      client: makeClient(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, AGENT_TOOL_CLIENT_DISPLAY_NAME),
    } as never);

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ ok: true, profileId: "my-router:default" }),
      undefined,
    );
    expect(mocks.upsertAuthProfileWithLock).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "my-router:default", clearOwnerBilling: true }),
    );

    vi.clearAllMocks();
    await providersHandlers["providers.connect"]({
      params: {
        provider: {
          id: "my-router",
          type: "openai-compatible",
          baseUrl: "https://old.example.com/v1",
          enabled: true,
        },
        credentialRef: "vault:item-1",
      },
      respond,
      client: makeClient(GATEWAY_CLIENT_IDS.CONTROL_UI, "Player One"),
    } as never);

    expect(mocks.upsertAuthProfileWithLock).toHaveBeenCalledWith(
      expect.not.objectContaining({ clearOwnerBilling: true }),
    );
  });
});
