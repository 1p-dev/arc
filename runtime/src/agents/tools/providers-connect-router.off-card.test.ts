/**
 * `providers` action=connect_router when the router provider or account stays off:
 * verifies the minted key directly against the router, keeps whatever was off staying off,
 * handles in-place rotation (`rotate: true`) while off, and raises the non-blocking
 * turn-on card for agent calls (never for operator-extension calls).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { ProviderRecord } from "../providers/store.js";

vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async () => undefined,
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const { executeConnectRouter, executeConnectRouterAsOperator } = await import("./providers-connect-router.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const ENDPOINT = "https://router.example.test/v1";
const CALL = {
  action: "connect_router",
  baseUrl: "https://router.example.test",
  managementKey: { source: "vault", provider: "player-one", id: "mgmt-1" },
};
const MINTED_REF = { source: "vault" as const, provider: "player-one" as const, id: "minted-1" };

function tokenOf(answer: { message?: string }): string {
  return /confirm: "([^"]+)"/.exec(answer.message ?? "")?.[1] ?? "";
}

function routerDeps(over: { providerStayedOff?: boolean; accountStayedOff?: boolean; mintedKeyExists?: boolean }) {
  const cardLines: string[] = [];
  const verifyKey = vi.fn(async () => ({ ok: true as const }));
  const verifyLive = vi.fn(async () => ({ ok: false as const, message: "refused while off" }));
  const record: ProviderRecord = {
    id: "cliproxy",
    type: "cliproxy",
    baseUrl: ENDPOINT,
    enabled: !over.providerStayedOff,
    discovery: true,
    position: 0,
    meta: { routerPanel: { managementKeyVaultItemId: "mgmt-1" } },
  };
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        keyRef: MINTED_REF,
      },
    },
    ...(over.accountStayedOff ? { operatorDisabled: { "cliproxy:default": { setAt: 1_700_000_000_000 } } } : {}),
  };
  const deps = {
    getProvider: () => record,
    readStore: () => store,
    mintedKeyExists: async () => over.mintedKeyExists === true,
    projectOf: () => "default",
    validate: async () => ({
      ok: true as const,
      item: { id: "mgmt-1", name: "Router Mgmt" },
      facts: { kind: "api-key", version: 1, materialFingerprint: "fp-1", sourceType: "manual" },
    }),
    makeKey: () => "a".repeat(48),
    store: async () => ({ ref: MINTED_REF, sourceId: "src-minted", created: true }),
    readMintedKey: async () => ({
      ok: true as const,
      sourceId: "src-minted",
      ref: MINTED_REF,
      value: "b".repeat(48),
      boundEndpoint: ENDPOINT,
    }),
    replaceStoredKey: async () => ({ ref: MINTED_REF, sourceId: "src-minted", created: false }),
    discard: async () => undefined,
    addKey: async () => ({ ok: true as const }),
    addRotatedKey: async () => ({ ok: true as const }),
    removeKey: async () => ({ ok: true as const }),
    recordRotation: () => undefined,
    flushCaches: async () => undefined,
    connect: async () => ({
      profileId: "cliproxy:default",
      ...(over.providerStayedOff ? { providerStayedOff: true } : {}),
      ...(over.accountStayedOff ? { accountStayedOff: true } : {}),
    }),
    verifyKey,
    verifyLive,
    link: () => undefined,
    refreshDiscovery: () => undefined,
    nameAccounts: async () => ({ ok: true as const, named: [], unverified: [], unknown: [] }),
    readUsedFor: async () => ({
      profileId: "cliproxy:default",
      stepOpen: false,
      rows: [
        {
          kind: "chat",
          label: "Chat",
          billing: "Pay per use",
          place: "routable",
          routable: true,
          phrase: "pay_per_use",
          canBill: true,
        },
      ],
    }),
    readReplaceConfirm: async () => ({
      provider: "cliproxy",
      existingProfileId: "cliproxy:default",
      existingBaseUrl: ENDPOINT,
      keyLabel: "Router client key",
      isMintedKey: false,
      managementKeyLinked: true,
      syncedAccountCount: 0,
      poolNames: [],
      sameRouter: true,
      fingerprint: "replace-fp",
    }),
    turnOnCard: {
      readStore: () => store,
      providerRows: () => [record],
      readDiscoveredModels: () => [],
      enableProvider: vi.fn(() => true),
      enableAccount: vi.fn(async () => true),
      afterEnabled: vi.fn(),
      card: {
        askOperator: (ask: { line: string }) => {
          cardLines.push(ask.line);
          return new Promise<boolean | null>(() => {});
        },
        deliverNote: async () => undefined,
        recordNote: async () => undefined,
        askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
        waiting: {
          keep: async () => undefined,
          markAnswered: async () => undefined,
          forget: async () => undefined,
        },
      },
    },
  };
  return { deps, cardLines, verifyKey, verifyLive };
}

describe("providers action=connect_router with switched-off provider or account", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    clearTakeOnCardsForTest();
  });

  it("verifies the minted key directly without rolling back, raises a non-blocking turn-on card, and avoids claiming it is live", async () => {
    const { deps, cardLines, verifyKey, verifyLive } = routerDeps({
      providerStayedOff: true,
      accountStayedOff: true,
    });
    const first = await executeConnectRouter(CALL, CTX, deps as never);
    expect(first.error).toBe("confirm_required");
    const confirmValue = tokenOf(first as { message?: string });

    const second = await executeConnectRouter(
      { ...CALL, confirm: confirmValue, reason: "Reconnect router" },
      CTX,
      deps as never,
    );
    expect(second).toMatchObject({
      status: "ok",
      provider: "cliproxy",
      profile: "cliproxy:default",
      providerStayedOff: true,
      accountStayedOff: true,
      turnOnPending: true,
      turnOnApprovalId: expect.any(String),
    });
    expect(verifyKey).toHaveBeenCalledTimes(1);
    expect(verifyLive).not.toHaveBeenCalled();
    expect(cardLines).toHaveLength(1);
    expect(cardLines[0]).toContain('Turn provider "CLIProxyAPI"');
    const note = String(second.note);
    expect(note).toContain("I asked the operator on a card");
    expect(note).toContain("Once it is back on, it will be used automatically for: Chat (Pay per use).");
    expect(note).not.toContain("Used automatically now:");
    expect(note).not.toContain("Connected:");
  });

  it("rotates an Arc-minted client key in place while the router or account is off without rolling back, and raises a turn-on card", async () => {
    const { deps, cardLines, verifyKey, verifyLive } = routerDeps({
      providerStayedOff: true,
      accountStayedOff: true,
      mintedKeyExists: true,
    });
    const rotated = await executeConnectRouter({ ...CALL, rotate: true }, CTX, deps as never);
    expect(rotated).toMatchObject({
      status: "ok",
      rotated: true,
      provider: "cliproxy",
      profile: "cliproxy:default",
      providerStayedOff: true,
      accountStayedOff: true,
      turnOnPending: true,
      turnOnApprovalId: expect.any(String),
    });
    expect(verifyKey).toHaveBeenCalledTimes(1);
    expect(verifyLive).not.toHaveBeenCalled();
    expect(cardLines).toHaveLength(1);
    expect(cardLines[0]).toContain('Turn provider "CLIProxyAPI"');
    expect(String(rotated.note)).not.toContain("Used automatically now:");
  });

  it("reports providerStayedOff without raising an agent chat card on executeConnectRouterAsOperator", async () => {
    const { deps, cardLines, verifyKey } = routerDeps({ providerStayedOff: true });
    const result = await executeConnectRouterAsOperator(
      "hosted-router",
      {
        baseUrl: "https://router.example.test",
        managementKeyRef: { source: "vault", id: "mgmt-1" },
      },
      deps as never,
    );
    expect(result).toMatchObject({ ok: true, alreadyConnected: false, providerStayedOff: true });
    expect(verifyKey).toHaveBeenCalledTimes(1);
    expect(cardLines).toEqual([]);

    const already = await executeConnectRouterAsOperator(
      "hosted-router",
      {
        baseUrl: "https://router.example.test",
        managementKeyRef: { source: "vault", id: "mgmt-1" },
      },
      {
        ...deps,
        mintedKeyExists: async () => true,
        findMintedKeyRef: async () => MINTED_REF,
      } as never,
    );
    expect(already).toMatchObject({ ok: true, alreadyConnected: true, providerStayedOff: true });
  });
});
