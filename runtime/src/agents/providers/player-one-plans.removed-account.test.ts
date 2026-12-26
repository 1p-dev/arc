// A plan account that is removed, or replaced when its trial becomes a paid plan, leaves the account pools and the
// harnesses' lists, and Player One Trial's row goes with its last account: against a real Vault and routing.db in a temp
// folder and a fake plan source. Nothing here reaches the platform.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_PLAN_MARKER_PROVIDER_ID, PLAYER_ONE_TRIAL_PROVIDER_ID } from "../../canon/player-one-plans.js";
import type { PlayerOnePlanCheck } from "../../plugin-sdk/player-one-plans.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles.js";
import { readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import {
  closeRoutingStore,
  readHarnessPoolValue,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
} from "../routing/store.js";
import { removePlayerOnePlansForOwnAccount } from "./player-one-plans-own-account.js";
import {
  type PlayerOnePlanDeps,
  readPlayerOnePlanMarker,
  runPlayerOnePlanCheck,
  usePlayerOnePlan,
} from "./player-one-plans.js";
import type { ProviderRecord } from "./store.js";

const NOW = 1_765_000_000_000;
const ROUTER = "cliproxy:default";
const TRIAL = "player-one-trial:plan-trial";
const SECOND = "player-one-trial:plan-second";
const PAID = "player-one-provider:plan-trial";
// secret-scan-ok: fake plan keys the fake source hands out
const PLANS: Array<{ id: string; name: string; key: string; tier?: "paid" }> = [
  { id: "trial", name: "Free trial", key: "p1-trial-key-0001" },
  { id: "second", name: "Second trial", key: "p1-second-key-0001" },
];

describe("a removed Player One AI plan account", () => {
  let root: string;
  let vault: VaultStore;
  let authStore: AuthProfileStore;
  let rows: Map<string, ProviderRecord>;
  let plans: typeof PLANS;
  let reconcilePools: ReturnType<typeof vi.fn<() => void>>;
  let deps: Partial<PlayerOnePlanDeps>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-plans-removed-"));
    closeRoutingStore();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    vault = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    const service = new VaultService({ store: vault });
    await service.initialize();
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    rows = new Map();
    plans = PLANS;
    reconcilePools = vi.fn<() => void>();
    deps = {
      getSource: () => ({
        id: "fake-cloud",
        check: async (): Promise<PlayerOnePlanCheck> => ({ status: "ok", plans }),
        notify: async () => {},
      }),
      getVaultService: async () => service,
      loadAuthProfileStore: () => authStore,
      upsertAuthProfileWithLock: async ({ profileId, credential }) => {
        authStore.profiles[profileId] = credential;
        return authStore;
      },
      removeAuthProfilesWithLock: async (profileIds) => {
        for (const profileId of profileIds) {
          delete authStore.profiles[profileId];
        }
        return true;
      },
      getProvider: (id) => rows.get(id),
      upsertProvider: (record, updatedBy) => {
        rows.set(record.id, { ...record, updatedBy, position: rows.get(record.id)?.position ?? rows.size });
      },
      deleteProvider: (id) => {
        rows.delete(id);
      },
      emitCatalogChanged: () => {},
      applyPlanModel: () => true,
      now: () => NOW,
      timeoutMs: 200,
      notifyTimeoutMs: 200,
      switchedOffProviders: () => new Set(),
      moveLegacyTrialAccounts: async () => undefined,
      reconcilePools,
      refreshPaidPlanDiscovery: () => {},
    };
    await runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    expect(Object.keys(authStore.profiles).toSorted()).toEqual([SECOND, TRIAL]);
    expect(rows.has(PLAYER_ONE_TRIAL_PROVIDER_ID)).toBe(true);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [TRIAL, ROUTER, SECOND],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "work",
      name: "Work",
      isDefault: false,
      accountOrder: [SECOND, "openai:default", TRIAL],
      strategy: { kind: "inherit" },
    });
    writeHarnessPoolValue("claude", {
      accounts: [{ profileId: TRIAL }, { profileId: "openai:default" }, { profileId: SECOND }],
      out: [TRIAL],
      poolId: "work",
    });
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    vault.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const connectRouter = () => {
    authStore.profiles[ROUTER] = {
      type: "api_key",
      provider: "cliproxy",
      keyRef: { source: "vault", provider: "player-one", id: "item-cliproxy" },
    } as AuthProfileCredential;
    return removePlayerOnePlansForOwnAccount(ROUTER, deps);
  };

  it("leaves every pool, and the trial is no longer listed, when a router replaces it", async () => {
    expect(await connectRouter()).toMatchObject({ status: "removed" });

    expect(readAccountPool("default")?.accountOrder).toEqual([ROUTER]);
    expect(readAccountPool("work")?.accountOrder).toEqual(["openai:default"]);
    expect(readHarnessPoolValue("claude")).toEqual({ accounts: [{ profileId: "openai:default" }], poolId: "work" });
    expect(rows.has(PLAYER_ONE_TRIAL_PROVIDER_ID)).toBe(false);
    // The marker's row stays, so no later check adds the trial back by itself.
    const marker = readPlayerOnePlanMarker(rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
    expect(marker?.removedPlanIds).toEqual(["second", "trial"]);
  });

  it("keeps the trial's row and the other trial's places while another trial account is held", async () => {
    plans = PLANS.filter((plan) => plan.id === "second");
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);

    expect(Object.keys(authStore.profiles)).toEqual([SECOND]);
    expect(readAccountPool("default")?.accountOrder).toEqual([ROUTER, SECOND]);
    expect(readAccountPool("work")?.accountOrder).toEqual([SECOND, "openai:default"]);
    expect(rows.has(PLAYER_ONE_TRIAL_PROVIDER_ID)).toBe(true);
  });

  it("gives its places to the paid plan it becomes, and the trial is no longer listed", async () => {
    plans = [{ ...PLANS[0], tier: "paid" }];
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);

    expect(Object.keys(authStore.profiles)).toEqual([PAID]);
    expect(readAccountPool("default")?.accountOrder).toEqual([PAID, ROUTER]);
    expect(readAccountPool("work")?.accountOrder).toEqual(["openai:default", PAID]);
    expect(readHarnessPoolValue("claude")).toEqual({ accounts: [{ profileId: "openai:default" }], poolId: "work" });
    expect(rows.has(PLAYER_ONE_TRIAL_PROVIDER_ID)).toBe(false);
  });

  it("keeps the trial listed when one of two trials becomes a paid plan", async () => {
    plans = [{ ...PLANS[0], tier: "paid" }, PLANS[1]];
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);

    expect(Object.keys(authStore.profiles).toSorted()).toEqual([PAID, SECOND]);
    expect(rows.has(PLAYER_ONE_TRIAL_PROVIDER_ID)).toBe(true);
  });

  it("keeps a trial row the operator wrote", async () => {
    rows.set(PLAYER_ONE_TRIAL_PROVIDER_ID, { ...rows.get(PLAYER_ONE_TRIAL_PROVIDER_ID)!, updatedBy: "operator" });
    expect(await connectRouter()).toMatchObject({ status: "removed" });
    expect(rows.has(PLAYER_ONE_TRIAL_PROVIDER_ID)).toBe(true);
  });

  it("gets its row and a pool again when the operator uses the plan again", async () => {
    await connectRouter();
    reconcilePools.mockClear();
    await usePlayerOnePlan("trial", deps);

    expect(authStore.profiles[TRIAL]).toBeDefined();
    expect(rows.get(PLAYER_ONE_TRIAL_PROVIDER_ID)).toMatchObject({ enabled: true, updatedBy: "plan-check" });
    expect(reconcilePools).toHaveBeenCalledTimes(1);
  });
});
