// Player One plans sorted by tier (T-1207, two Player One extensions, step 3): a paid plan's account is Player One
// Provider's and shows real models; a free-trial plan's, or one with no tier or an unknown one, is Player One Trial's
// and shows "Player One AI". Against a real Vault in a temp folder and a fake plan source; nothing reaches the platform.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlayerOneAiModel } from "../../canon/player-one-plans.js";
import type { PlayerOnePlan, PlayerOnePlanCheck, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { accountKindForCredential, accountPlanZeroesCost } from "../account-plan-predicate.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import {
  playerOnePlanModelInUseOf,
  readPlayerOnePlanMarker,
  runPlayerOnePlanCheck,
  type PlayerOnePlanDeps,
} from "./player-one-plans.js";
import type { ProviderRecord } from "./store.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "test player one plan tiers",
};

function plan(id: string, tier: unknown): PlayerOnePlan {
  return {
    id,
    name: id,
    status: "active",
    key: `p1-${id}-key-0001`, // secret-scan-ok: fake plan key
    model: { ref: "anthropic/claude-haiku-5-5" },
    ...(tier === undefined ? {} : { tier: tier as PlayerOnePlan["tier"] }),
  };
}

describe("plans sorted by tier", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let authStore: AuthProfileStore;
  let rows: Map<string, ProviderRecord>;
  let answer: () => Promise<PlayerOnePlanCheck>;
  let moves: number;
  let deps: Partial<PlayerOnePlanDeps>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-plan-tiers-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    rows = new Map();
    moves = 0;
    answer = async () => ({ status: "ok", plans: [] });
    const source: PlayerOnePlanSource = { id: "fake-cloud", check: vi.fn(async () => await answer()) };
    deps = {
      getSource: () => source,
      getVaultService: async () => service,
      loadAuthProfileStore: () => authStore,
      upsertAuthProfileWithLock: vi.fn(async ({ profileId, credential }) => {
        authStore.profiles[profileId] = credential;
        return authStore;
      }),
      removeAuthProfilesWithLock: vi.fn(async (profileIds: readonly string[]) => {
        for (const profileId of profileIds) {
          delete authStore.profiles[profileId];
        }
        return true;
      }),
      getProvider: (id: string) => rows.get(id),
      upsertProvider: (record, updatedBy) => {
        rows.set(record.id, { ...record, updatedBy, position: rows.get(record.id)?.position ?? rows.size });
      },
      deleteProvider: (id: string) => {
        rows.delete(id);
      },
      emitCatalogChanged: vi.fn(),
      applyPlanModel: vi.fn(() => true),
      now: () => 1_765_000_000_000,
      timeoutMs: 200,
      switchedOffProviders: () => new Set(),
      moveLegacyTrialAccounts: async () => {
        moves += 1;
      },
    };
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const grantees = async (planId: string) => {
    const item = (await service.listItems(operator)).find(
      (entry) => entry.metadata.provenance?.sourceId === `player-one-plan:${planId}`,
    );
    return item ? (await service.listItemGrants(operator, item.id)).map((grant) => grant.principalId) : [];
  };

  it("writes a paid plan to Player One Provider, and free-trial, untiered or unknown ones to Player One Trial", async () => {
    answer = async () => ({
      status: "ok",
      plans: [plan("pro", "paid"), plan("trial", "free-trial"), plan("bare", undefined), plan("odd", "gold")],
    });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(Object.keys(authStore.profiles).toSorted()).toEqual([
      "player-one-provider:plan-pro",
      "player-one-trial:plan-bare",
      "player-one-trial:plan-odd",
      "player-one-trial:plan-trial",
    ]);
    expect(authStore.profiles["player-one-provider:plan-pro"]?.provider).toBe("player-one-provider");
    expect(authStore.profiles["player-one-trial:plan-trial"]?.provider).toBe("player-one-trial");
    expect(await grantees("pro")).toEqual(["provider:player-one-provider"]);
    expect(await grantees("trial")).toEqual(["provider:player-one-trial"]);
    // The trial's connection row is written beside the marker's, which stays on Player One Provider's row.
    expect(rows.get("player-one-trial")?.updatedBy).toBe("plan-check");
    expect(readPlayerOnePlanMarker(rows.get("player-one-provider"))).toBeDefined();
  });

  it("offers Player One AI for a trial plan only: a paid plan's model is never masked", async () => {
    answer = async () => ({ status: "ok", plans: [plan("pro", "paid")] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(playerOnePlanModelInUseOf(readPlayerOnePlanMarker(rows.get("player-one-provider")))).toBeUndefined();

    answer = async () => ({ status: "ok", plans: [plan("pro", "paid"), plan("trial", "free-trial")] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(playerOnePlanModelInUseOf(readPlayerOnePlanMarker(rows.get("player-one-provider")))?.planId).toBe("trial");
  });

  it("moves a plan between the providers when its tier changes, keeping its key granted to the new one only", async () => {
    answer = async () => ({ status: "ok", plans: [plan("p", "free-trial")] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(Object.keys(authStore.profiles)).toEqual(["player-one-trial:plan-p"]);

    answer = async () => ({ status: "ok", plans: [plan("p", "paid")] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(Object.keys(authStore.profiles)).toEqual(["player-one-provider:plan-p"]);
    expect(await grantees("p")).toEqual(["provider:player-one-provider"]);

    answer = async () => ({ status: "ok", plans: [plan("p", "free-trial")] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(Object.keys(authStore.profiles)).toEqual(["player-one-trial:plan-p"]);
    expect(await grantees("p")).toEqual(["provider:player-one-trial"]);
  });

  it("a paid plan's account bills as Included, as the trial's does", async () => {
    answer = async () => ({ status: "ok", plans: [plan("pro", "paid"), plan("trial", "free-trial")] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    const pro = authStore.profiles["player-one-provider:plan-pro"];
    const trialAccount = authStore.profiles["player-one-trial:plan-trial"];
    expect(accountKindForCredential("player-one-provider", pro)).toBe("included");
    expect(accountKindForCredential("player-one-trial", trialAccount)).toBe("included");
    expect(accountPlanZeroesCost("player-one-provider", pro)).toBe(true);
  });

  it("runs the move (or finishes a cut-short one) before it reads the accounts, on every check", async () => {
    let movedBeforeRead = false;
    deps.moveLegacyTrialAccounts = async () => {
      moves += 1;
      movedBeforeRead = vi.mocked(deps.upsertAuthProfileWithLock!).mock.calls.length === 0;
    };
    answer = async () => ({ status: "ok", plans: [plan("trial", "free-trial")] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(moves).toBe(1);
    expect(movedBeforeRead).toBe(true);
  });

  it("keys the hidden model on the trial alone", () => {
    expect(isPlayerOneAiModel("player-one-trial", "player-one-ai")).toBe(true);
    expect(isPlayerOneAiModel("player-one-provider", "player-one-ai")).toBe(false);
  });
});
