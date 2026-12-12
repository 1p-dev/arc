import { describe, expect, it, vi } from "vitest";
import type { PlayerOnePlanCheck } from "../../plugin-sdk/player-one-plans.js";
import {
  runPlayerOnePlanCheck,
  waitForPlayerOnePlanCheckInFlight,
  type PlayerOnePlanDeps,
} from "./player-one-plans.js";

function makeDeps(params: {
  check: () => Promise<PlayerOnePlanCheck>;
  reconcilePools?: () => void;
  refreshPaidPlanDiscovery?: () => void;
}): Partial<PlayerOnePlanDeps> {
  const vault = {
    findImportedItem: async () => undefined,
    createItem: async () => ({ id: "item-1" }),
    listItemGrants: async () => [],
    grantItem: async () => ({
      id: "grant-1",
      principalType: "integration",
      principalId: "provider:player-one-provider",
      effect: "allow",
      actions: ["use"],
    }),
    revokeGrant: async () => {},
  };
  return {
    getSource: () => ({ id: "fake-cloud", check: params.check }),
    getVaultService: async () => vault as never,
    loadAuthProfileStore: () => ({ version: 1, profiles: {} }) as never,
    upsertAuthProfileWithLock: async () => ({ version: 1, profiles: {} }) as never,
    removeAuthProfilesWithLock: async () => true,
    getProvider: () => undefined,
    upsertProvider: () => ({}) as never,
    emitCatalogChanged: () => {},
    applyPlanModel: () => true,
    now: () => 1_700_000_000_000,
    timeoutMs: 5_000,
    notifyTimeoutMs: 1_000,
    switchedOffProviders: () => new Set(),
    moveLegacyTrialAccounts: async () => {},
    cleanRemovedPlanProviderRouting: async () => {},
    reconcilePools: params.reconcilePools ?? (() => {}),
    refreshPaidPlanDiscovery: params.refreshPaidPlanDiscovery ?? (() => {}),
  };
}

describe("Player One plan check wait and pool/discovery hooks (T-1212)", () => {
  it("waitForPlayerOnePlanCheckInFlight returns false on bounded timeout and true once the claim check finishes", async () => {
    expect(await waitForPlayerOnePlanCheckInFlight(50)).toBe(true);

    let finishCheck!: (res: PlayerOnePlanCheck) => void;
    const checkPromise = new Promise<PlayerOnePlanCheck>((resolve) => {
      finishCheck = resolve;
    });

    const reconcilePools = vi.fn();
    const refreshPaidPlanDiscovery = vi.fn();
    const running = runPlayerOnePlanCheck(
      { trigger: "claim" },
      makeDeps({
        check: () => checkPromise,
        reconcilePools,
        refreshPaidPlanDiscovery,
      }),
    );

    // Bounded timeout expires before the slow claim check completes.
    expect(await waitForPlayerOnePlanCheckInFlight(25)).toBe(false);

    // Now the claim check lands a paid Player One Provider plan.
    finishCheck({
      status: "ok",
      plans: [
        {
          id: "pro-plan",
          name: "Pro",
          tier: "paid",
          key: "p1-paid-inert-key-1", // secret-scan-ok: inert unit fixture
          baseUrl: "https://providers.1p.dev",
        },
      ],
    });

    expect(await waitForPlayerOnePlanCheckInFlight(1_000)).toBe(true);
    await running;

    expect(reconcilePools).toHaveBeenCalledTimes(1);
    expect(refreshPaidPlanDiscovery).toHaveBeenCalledTimes(1);
  });

  it("reconciles pools without kicking paid discovery for a free-trial plan", async () => {
    const reconcilePools = vi.fn();
    const refreshPaidPlanDiscovery = vi.fn();
    await runPlayerOnePlanCheck(
      { trigger: "claim" },
      makeDeps({
        check: async () => ({
          status: "ok",
          plans: [
            {
              id: "trial-1",
              name: "Starter Trial",
              tier: "free-trial",
              key: "p1-trial-inert-key-1", // secret-scan-ok: inert unit fixture
              baseUrl: "https://providers.1p.dev",
              model: {
                ref: "anthropic/claude-haiku-5-5",
                wire: "anthropic-messages",
                effort: "low",
                tools: [],
              },
            },
          ],
        }),
        reconcilePools,
        refreshPaidPlanDiscovery,
      }),
    );

    expect(reconcilePools).toHaveBeenCalledTimes(1);
    expect(refreshPaidPlanDiscovery).not.toHaveBeenCalled();
  });

  it("kicks paid-plan discovery when an existing paid player-one-provider plan rotates its key", async () => {
    const reconcilePools = vi.fn();
    const refreshPaidPlanDiscovery = vi.fn();
    const replaceItem = vi.fn(async () => ({ id: "item-existing" }));
    const vault = {
      findImportedItem: async () => ({
        id: "item-existing",
        status: "active",
        accessMode: "operator-managed",
        metadata: {},
      }),
      findItemsWithMaterial: async () => [],
      createItem: async () => ({ id: "item-new" }),
      replaceItem,
      listItemGrants: async () => [
        {
          id: "grant-1",
          principalType: "integration",
          principalId: "provider:player-one-provider",
          effect: "allow",
          actions: ["use"],
        },
      ],
      grantItem: async () => ({}),
      revokeGrant: async () => {},
    };
    await runPlayerOnePlanCheck(
      { trigger: "nudge" },
      {
        ...makeDeps({
          check: async () => ({
            status: "ok",
            plans: [
              {
                id: "pro-plan",
                name: "Pro",
                tier: "paid",
                key: "p1-paid-inert-key-rotated-2", // secret-scan-ok: inert unit fixture
                baseUrl: "https://providers.1p.dev",
              },
            ],
          }),
          reconcilePools,
          refreshPaidPlanDiscovery,
        }),
        getVaultService: async () => vault as never,
        loadAuthProfileStore: () =>
          ({
            version: 1,
            profiles: {
              "player-one-provider:plan-pro-plan": {
                type: "api_key",
                provider: "player-one-provider",
                name: "Pro",
                keyRef: { source: "vault", id: "item-existing" },
                metadata: { playerOnePlan: "pro-plan" },
              },
            },
          }) as never,
      },
    );

    expect(replaceItem).toHaveBeenCalledTimes(1);
    expect(reconcilePools).toHaveBeenCalledTimes(1);
    expect(refreshPaidPlanDiscovery).toHaveBeenCalledTimes(1);
  });
});
