import { beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({
  mintedKeyMoveProblem: vi.fn(
    async (_params: Record<string, unknown>) => "cliproxy:default uses a client key Arc made",
  ),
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
vi.mock("./providers-minted-binding.js", () => ({ mintedKeyMoveProblem: mocks.mintedKeyMoveProblem }));
vi.mock("../../infra/provider-usage.js", () => ({
  invalidateProviderUsageSummaryCache: mocks.invalidateProviderUsageSummaryCache,
}));

const { providersHandlers } = await import("./providers.js");

// review-750 P2-1: providers.set and providers.connect never move a row while an account's key is one Arc made for
// another address, the operator included; the refusal says how to go on (providers-minted-binding.ts).

function makeClient(id: string, displayName?: string): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write", "operator.read"],
      client: { id, mode: "backend", ...(displayName ? { displayName } : {}) },
    },
  } as unknown as GatewayClient;
}

const OPERATOR = makeClient(GATEWAY_CLIENT_IDS.CONTROL_UI, "Player One");
const ROW = { id: "cliproxy", type: "cliproxy", baseUrl: "https://router-a.example/v1", enabled: true };

describe("a row never moves away from a key Arc made for it", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProvider.mockReturnValue(ROW);
  });

  it("refuses providers.set to another address, even from the operator, and writes nothing", async () => {
    const respond = vi.fn();
    await providersHandlers["providers.set"]({
      params: { provider: { ...ROW, baseUrl: "https://router-b.example/v1" } },
      respond,
      client: OPERATOR,
    } as never);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("Arc made") }),
    );
    expect(mocks.upsertProvider).not.toHaveBeenCalled();
    expect(mocks.mintedKeyMoveProblem).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "cliproxy", nextEndpoint: "https://router-b.example/v1" }),
    );
  });

  it("asks nothing when providers.set keeps the address", async () => {
    const respond = vi.fn();
    await providersHandlers["providers.set"]({
      params: { provider: { ...ROW } },
      respond,
      client: OPERATOR,
    } as never);
    expect(mocks.mintedKeyMoveProblem).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
  });

  it("refuses providers.connect that moves the row, before any key is linked", async () => {
    const respond = vi.fn();
    await providersHandlers["providers.connect"]({
      params: {
        provider: { ...ROW, baseUrl: "https://router-b.example/v1" },
        credentialRef: "vault:item-1",
        profileLabel: "second",
      },
      respond,
      client: OPERATOR,
    } as never);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("Arc made") }),
    );
    expect(mocks.mintedKeyMoveProblem).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "cliproxy", exceptProfileId: "cliproxy:second" }),
    );
    expect(mocks.linkVaultItem).not.toHaveBeenCalled();
    expect(mocks.upsertProvider).not.toHaveBeenCalled();
  });
});
