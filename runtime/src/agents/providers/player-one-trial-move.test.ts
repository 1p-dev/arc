/**
 * The once-only move of trial plan accounts from Player One Provider to Player One Trial (T-1207, two Player One
 * extensions, step 2): what moves and what stays, the Vault grant before any revoke, a run cut short at each step
 * finishing on the next, and the old trial ref still naming the trial.
 */
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_PLAN_PROFILE_MARKER } from "../../canon/player-one-plans.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultGrant } from "../../vault/types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeModelRef } from "../model-selection.js";
import type { RoutingReferenceRewrite } from "../routing/store.js";
import {
  PLAYER_ONE_TRIAL_MOVE_PENDING_KEY,
  type PlayerOneTrialMoveDeps,
  renameTrialPlanAccounts,
  runPlayerOneTrialMove,
  trialMoveRoutingRewrite,
} from "./player-one-trial-move.js";

function planCredential(provider: string, planId: string) {
  return {
    type: "api_key" as const,
    provider,
    keyRef: { source: "vault" as const, provider: "player-one", id: `item-${planId}` },
    metadata: {
      vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER,
      playerOnePlanId: planId,
      displayName: `Player One · ${planId}`,
    },
  };
}

/** An install before the move: a trial plan in use, a paid plan, and the operator's own key, with settings on each. */
function legacyStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "player-one-provider:plan-free-trial": planCredential("player-one-provider", "free-trial"),
      "player-one-provider:plan-pro": planCredential("player-one-provider", "pro"),
      "player-one-provider:default": { type: "api_key", provider: "player-one-provider", key: "sk-own" }, // secret-scan-ok: fake
    },
    order: { "player-one-provider": ["player-one-provider:plan-free-trial", "player-one-provider:default"] },
    lastGood: { "player-one-provider": "player-one-provider:plan-free-trial" },
    accountPlace: { "player-one-provider:plan-free-trial": "routable", "player-one-provider:default": "routable" },
    operatorDisabled: { "player-one-provider:plan-free-trial": { setAt: 1 } },
    usageStats: { "player-one-provider:plan-free-trial": { lastUsed: 5 } },
  } as AuthProfileStore;
}

const TIERS = new Map<string, unknown>([
  ["free-trial", "free-trial"],
  ["pro", "paid"],
]);

/** A Vault that keeps each item's grants, and can be asked who may use an item now. */
function fakeVault() {
  const grants = new Map<string, VaultGrant[]>();
  const metadata = new Map<string, Record<string, unknown>>();
  const log: string[] = [];
  let next = 0;
  for (const planId of ["free-trial", "pro"]) {
    grants.set(`item-${planId}`, [
      {
        id: `g${next++}`,
        itemId: `item-${planId}`,
        principalType: "integration",
        principalId: "provider:player-one-provider",
        effect: "allow",
        actions: ["use"],
      } as VaultGrant,
    ]);
    metadata.set(`item-${planId}`, {
      tags: ["managed", "player-one-ai", "provider", "player-one-provider"],
      provenance: {
        sourceType: "player-one-plan",
        sourceId: `player-one-plan:${planId}`,
        provider: "player-one-provider",
      },
    });
  }
  const service = {
    findImportedItem: async (_ctx: unknown, sourceId: string) => {
      const planId = sourceId.replace(/^player-one-plan:/, "");
      const id = `item-${planId}`;
      return grants.has(id) ? { id, metadata: metadata.get(id) } : undefined;
    },
    listItemGrants: async (_ctx: unknown, itemId: string) => [...(grants.get(itemId) ?? [])],
    grantItem: async (_ctx: unknown, grant: { itemId: string; principalId: string }) => {
      const made = {
        id: `g${next++}`,
        itemId: grant.itemId,
        principalType: "integration",
        principalId: grant.principalId,
        effect: "allow",
        actions: ["use"],
      } as VaultGrant;
      grants.set(grant.itemId, [...(grants.get(grant.itemId) ?? []), made]);
      log.push(`grant ${grant.itemId} ${grant.principalId}`);
      return made;
    },
    revokeGrant: async (_ctx: unknown, grantId: string) => {
      for (const [itemId, list] of grants) {
        const gone = list.find((grant) => grant.id === grantId);
        if (gone) {
          grants.set(
            itemId,
            list.filter((grant) => grant.id !== grantId),
          );
          log.push(`revoke ${itemId} ${gone.principalId}`);
        }
      }
    },
    updateItemMetadata: async (_ctx: unknown, itemId: string, next: Record<string, unknown>) => {
      metadata.set(itemId, next);
    },
  } as unknown as VaultService;
  const users = (itemId: string) =>
    (grants.get(itemId) ?? []).map((grant) => grant.principalId).toSorted((a, b) => String(a).localeCompare(String(b)));
  return { service, users, log, metadata };
}

type Harness = {
  store: AuthProfileStore;
  vault: ReturnType<typeof fakeVault>;
  rewrites: RoutingReferenceRewrite[];
  pools: Array<Record<string, string>>;
  redirects: Array<Record<string, string>>;
  trialRow: number;
  deps: (failAt?: string) => Partial<PlayerOneTrialMoveDeps>;
};

function harness(store = legacyStore()): Harness {
  const h: Harness = {
    store,
    vault: fakeVault(),
    rewrites: [],
    pools: [],
    redirects: [],
    trialRow: 0,
    deps: (failAt) => {
      const fail = (step: string) => {
        if (failAt === step) {
          throw new Error(`cut at ${step}`);
        }
      };
      let writes = 0;
      return {
        readStore: () => h.store,
        planTiers: () => TIERS,
        getVaultService: async () => h.vault.service,
        updateStore: async (updater) => {
          writes += 1;
          fail(`store-write-${writes}`);
          const copy = structuredClone(h.store);
          if (updater(copy)) {
            h.store = copy;
          }
          return h.store;
        },
        routing: async (rewrite) => {
          fail("routing");
          h.rewrites.push(rewrite);
        },
        rewritePools: (entries) => {
          fail("pools");
          h.pools.push(entries);
        },
        redirectProfiles: (entries) => {
          h.redirects.push(entries);
        },
        ensureTrialRow: () => {
          h.trialRow += 1;
        },
      };
    },
  };
  return h;
}

describe("what the move takes along", () => {
  it("moves the trial plan account with its settings, and leaves the paid plan and the operator's key", () => {
    const store = legacyStore();
    const moved = renameTrialPlanAccounts(store, TIERS);
    expect(moved).toEqual({ "player-one-provider:plan-free-trial": "player-one-trial:plan-free-trial" });
    expect(store.profiles["player-one-trial:plan-free-trial"]).toMatchObject({
      provider: "player-one-trial",
      keyRef: { id: "item-free-trial" },
      metadata: { [PLAYER_ONE_TRIAL_MOVE_PENDING_KEY]: "1", playerOnePlanId: "free-trial" },
    });
    expect(store.profiles["player-one-provider:plan-free-trial"]).toBeUndefined();
    expect(store.profiles["player-one-provider:plan-pro"]?.provider).toBe("player-one-provider");
    expect(store.profiles["player-one-provider:default"]).toEqual(
      legacyStore().profiles["player-one-provider:default"],
    );
    expect(store.accountPlace).toEqual({
      "player-one-trial:plan-free-trial": "routable",
      "player-one-provider:default": "routable",
    });
    expect(store.operatorDisabled).toEqual({ "player-one-trial:plan-free-trial": { setAt: 1 } });
    expect(store.usageStats).toEqual({ "player-one-trial:plan-free-trial": { lastUsed: 5 } });
    expect(store.order).toEqual({
      "player-one-provider": ["player-one-provider:default"],
      "player-one-trial": ["player-one-trial:plan-free-trial"],
    });
    expect(store.lastGood).toEqual({ "player-one-trial": "player-one-trial:plan-free-trial" });
  });

  it("takes a plan with no tier recorded as the trial", () => {
    const store = legacyStore();
    expect(Object.keys(renameTrialPlanAccounts(store, new Map()))).toEqual([
      "player-one-provider:plan-free-trial",
      "player-one-provider:plan-pro",
    ]);
  });

  it("rewrites routing rows naming the old trial ref or the moved account, and nothing else", () => {
    const rewrite = trialMoveRoutingRewrite(
      new Map([["player-one-provider:plan-free-trial", "player-one-trial:plan-free-trial"]]),
    );
    expect(
      rewrite.chain([
        "player-one-provider/player-one-ai",
        "player-one-provider/claude-opus-5-5",
        "anthropic/claude-opus-5-5@player-one-provider:plan-free-trial",
      ]),
    ).toEqual([
      "player-one-trial/player-one-ai",
      "player-one-provider/claude-opus-5-5",
      "anthropic/claude-opus-5-5@player-one-trial:plan-free-trial",
    ]);
    expect(rewrite.chain(["player-one-provider/claude-opus-5-5"])).toBeUndefined();
    expect(rewrite.rowKey("player-one-provider/player-one-ai")).toBe("player-one-trial/player-one-ai");
    expect(rewrite.rowKey("player-one-provider/claude-opus-5-5")).toBeUndefined();
    expect(rewrite.harnessPool({ accounts: ["player-one-provider:plan-free-trial", "anthropic:default"] })).toEqual({
      accounts: ["player-one-trial:plan-free-trial", "anthropic:default"],
    });
    expect(rewrite.providerOrder(["player-one-provider"])).toBeUndefined();
  });

  it("reads a stored pin to the old trial ref as the trial's, leaving Player One Provider's real rows alone", () => {
    expect(normalizeModelRef("player-one-provider", "player-one-ai")).toEqual({
      provider: "player-one-trial",
      model: "player-one-ai",
    });
    expect(normalizeModelRef("player-one-provider", "claude-opus-5-5").provider).toBe("player-one-provider");
  });
});

describe("a move", () => {
  it("grants the trial before the rename, revokes Player One Provider's grant after, and clears the mark last", async () => {
    const h = harness();
    await runPlayerOneTrialMove(h.deps());
    const grantAt = h.vault.log.indexOf("grant item-free-trial provider:player-one-trial");
    const revokeAt = h.vault.log.indexOf("revoke item-free-trial provider:player-one-provider");
    expect(grantAt).toBeGreaterThanOrEqual(0);
    expect(revokeAt).toBeGreaterThan(grantAt);
    expect(h.vault.users("item-free-trial")).toEqual(["provider:player-one-trial"]);
    // The paid plan's key is untouched.
    expect(h.vault.users("item-pro")).toEqual(["provider:player-one-provider"]);
    expect(h.vault.metadata.get("item-free-trial")).toMatchObject({
      tags: ["managed", "player-one-ai", "provider", "player-one-trial"],
      aliases: ["player-one-trial:plan-free-trial"],
      provenance: { provider: "player-one-trial", consumers: ["provider:player-one-trial"] },
    });
    expect(h.store.profiles["player-one-trial:plan-free-trial"]?.metadata).not.toHaveProperty(
      PLAYER_ONE_TRIAL_MOVE_PENDING_KEY,
    );
    expect(h.redirects).toEqual([{ "player-one-provider:plan-free-trial": "player-one-trial:plan-free-trial" }]);
    expect(h.pools).toEqual([{ "player-one-provider:plan-free-trial": "player-one-trial:plan-free-trial" }]);
    expect(h.trialRow).toBe(1);
  });

  it("is a no-op the second time", async () => {
    const h = harness();
    await runPlayerOneTrialMove(h.deps());
    const after = structuredClone(h.store);
    const log = h.vault.log.length;
    expect(await runPlayerOneTrialMove(h.deps())).toEqual([]);
    expect(h.store).toEqual(after);
    expect(h.vault.log.length).toBe(log);
  });

  for (const cut of ["store-write-1", "routing", "pools", "store-write-2"]) {
    it(`cut at ${cut}: the key stays usable by the account, and the next run ends where an uncut one does`, async () => {
      const whole = harness();
      await runPlayerOneTrialMove(whole.deps());

      const h = harness();
      await expect(runPlayerOneTrialMove(h.deps(cut))).rejects.toThrow(`cut at ${cut}`);
      // Never usable by neither: the provider the account now sits under may use its key.
      const account = h.store.profiles["player-one-trial:plan-free-trial"] ? "player-one-trial" : "player-one-provider";
      expect(h.vault.users("item-free-trial")).toContain(`provider:${account}`);
      if (cut === "store-write-1") {
        // Step 0 ran before the rename: both providers may use the key, so a turn either side of the rename resolves it.
        expect(h.vault.users("item-free-trial")).toEqual(["provider:player-one-provider", "provider:player-one-trial"]);
      }
      const before = { rewrites: h.rewrites.length, pools: h.pools.length, redirects: h.redirects.length };
      await runPlayerOneTrialMove(h.deps());
      // The replay does phase 2 whole: the same routing rewrite, pools and redirects an uncut run does.
      const replay = {
        rewrites: h.rewrites.slice(before.rewrites),
        pools: h.pools.slice(before.pools),
        redirects: h.redirects.slice(before.redirects),
      };
      expect(replay.pools).toEqual(whole.pools);
      expect(replay.redirects).toEqual(whole.redirects);
      expect(replay.rewrites).toHaveLength(whole.rewrites.length);
      expect(replay.rewrites[0]?.rowKey("player-one-provider/player-one-ai")).toBe("player-one-trial/player-one-ai");
      expect(replay.rewrites[0]?.chain(["anthropic/x@player-one-provider:plan-free-trial"])).toEqual([
        "anthropic/x@player-one-trial:plan-free-trial",
      ]);
      expect(h.store).toEqual(whole.store);
      expect(h.vault.users("item-free-trial")).toEqual(whole.vault.users("item-free-trial"));
      expect(h.store.profiles["player-one-trial:plan-free-trial"]?.metadata).not.toHaveProperty(
        PLAYER_ONE_TRIAL_MOVE_PENDING_KEY,
      );
    });
  }

  it("finishes a move a cut-short run left marked, as a plan check's call does: phase 2 runs and the move clears the mark", async () => {
    const h = harness();
    await expect(runPlayerOneTrialMove(h.deps("routing"))).rejects.toThrow("cut at routing");
    expect(h.store.profiles["player-one-trial:plan-free-trial"]?.metadata).toHaveProperty(
      PLAYER_ONE_TRIAL_MOVE_PENDING_KEY,
      "1",
    );
    // No legacy account is left: only the mark says phase 2 is still to do.
    expect(Object.keys(h.store.profiles).filter((id) => id.startsWith("player-one-provider:plan-free"))).toEqual([]);
    expect(await runPlayerOneTrialMove(h.deps())).toEqual(["player-one-trial:plan-free-trial"]);
    expect(h.pools).toEqual([{ "player-one-provider:plan-free-trial": "player-one-trial:plan-free-trial" }]);
    expect(h.redirects).toEqual([{ "player-one-provider:plan-free-trial": "player-one-trial:plan-free-trial" }]);
    expect(h.store.profiles["player-one-trial:plan-free-trial"]?.metadata).not.toHaveProperty(
      PLAYER_ONE_TRIAL_MOVE_PENDING_KEY,
    );
  });

  it("writes nothing and revokes nothing when the store cannot be written", async () => {
    const h = harness();
    const deps = { ...h.deps(), updateStore: async () => null };
    expect(await runPlayerOneTrialMove(deps)).toEqual([]);
    expect(h.store).toEqual(legacyStore());
    expect(h.vault.log.filter((line) => line.startsWith("revoke"))).toEqual([]);
  });
});
