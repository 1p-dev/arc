// Player One AI plans (A-1201-11): the check that turns the platform's plans into accounts, against a real Vault in a
// temp folder and a fake plan source. Nothing here reaches the platform.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  PLAYER_ONE_PLAN_PROFILE_MARKER,
  PLAYER_ONE_PLAN_SOURCE_TYPE,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import type { PlayerOnePlan, PlayerOnePlanCheck, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { isPlatformManagedVaultItem } from "../../vault/managed-items.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import {
  clearRemovedPlayerOnePlan,
  installPlayerOnePlanModels,
  isRevision,
  keepPlayerOnePlanMarker,
  playerOnePlanModelInUseOf,
  readPlayerOnePlanMarker,
  recordPlayerOnePlanUsageNotice,
  recordRemovedPlayerOnePlan,
  runClaimPlayerOnePlanCheck,
  runNudgedPlayerOnePlanCheck,
  runPlayerOnePlanCheck,
  usePlayerOnePlan,
  type PlayerOnePlanCheckResult,
  type PlayerOnePlanDeps,
} from "./player-one-plans.js";
import type { ProviderRecord } from "./store.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "test player one plans",
};

// secret-scan-ok: fake plan keys the fake source hands out
const TRIAL_KEY = "p1-trial-key-0001";
const ROTATED_KEY = "p1-trial-key-0002";
const PRO_KEY = "p1-pro-key-0001";

function trial(overrides: Partial<PlayerOnePlan> = {}): PlayerOnePlan {
  return {
    id: "trial",
    name: "Free trial",
    status: "active",
    key: TRIAL_KEY,
    model: { ref: "anthropic/claude-haiku-5-5" },
    ...overrides,
  };
}

describe("Player One AI plan check", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let authStore: AuthProfileStore;
  let rows: Map<string, ProviderRecord>;
  let answer: () => Promise<PlayerOnePlanCheck>;
  let source: PlayerOnePlanSource | undefined;
  let deps: Partial<PlayerOnePlanDeps>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-plans-"));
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
    answer = async () => ({ status: "ok", plans: [trial()] });
    source = { id: "fake-cloud", check: vi.fn(async () => await answer()) };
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
      getProvider: vi.fn((id: string) => rows.get(id)),
      upsertProvider: vi.fn((record, updatedBy) => {
        rows.set(record.id, { ...record, updatedBy, position: rows.get(record.id)?.position ?? rows.size });
      }),
      emitCatalogChanged: vi.fn(),
      applyPlanModel: vi.fn(() => true),
      now: () => 1_765_000_000_000,
      timeoutMs: 200,
      switchedOffProviders: () => new Set(),
      moveLegacyTrialAccounts: async () => undefined,
    };
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const planItems = async () =>
    (await service.listItems(operator)).filter(
      (item) => item.metadata.provenance?.sourceType === PLAYER_ONE_PLAN_SOURCE_TYPE,
    );
  const marker = () => readPlayerOnePlanMarker(rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));

  it("with no plan source (self-hosted) asks nothing, writes nothing and creates no row", async () => {
    source = undefined;
    expect(await runClaimPlayerOnePlanCheck(deps)).toEqual({ status: "no-source" });
    expect(await runPlayerOnePlanCheck({ trigger: "request" }, deps)).toEqual({ status: "no-source" });
    expect(deps.getProvider).not.toHaveBeenCalled();
    expect(deps.upsertProvider).not.toHaveBeenCalled();
    expect(deps.upsertAuthProfileWithLock).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
    expect(await planItems()).toHaveLength(0);
  });

  it("at claim writes the plan account, its operator-managed key granted only to the provider, and the marker", async () => {
    const result = await runClaimPlayerOnePlanCheck(deps);
    expect(result).toMatchObject({ status: "ok", added: ["trial"], removed: [], rotated: [] });
    expect(JSON.stringify(result)).not.toContain(TRIAL_KEY);

    const items = await planItems();
    expect(items).toHaveLength(1);
    expect(items[0]?.accessMode).toBe("operator-managed");
    expect(isPlatformManagedVaultItem(items[0].metadata)).toBe(true);
    const grants = await service.listItemGrants(operator, items[0].id);
    // T-1207 two extensions: a plan with no tier is the trial's, so its key is granted to Player One Trial only.
    expect(grants.map((g) => [g.principalType, g.principalId, g.actions])).toEqual([
      ["integration", `provider:${PLAYER_ONE_TRIAL_PROVIDER_ID}`, ["use"]],
    ]);

    const credential = authStore.profiles["player-one-trial:plan-trial"]; // secret-scan-ok: a Vault reference
    expect(credential).toMatchObject({
      type: "api_key",
      provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
      keyRef: { source: "vault", provider: "player-one", id: items[0].id },
      metadata: { vaultManaged: PLAYER_ONE_PLAN_PROFILE_MARKER, displayName: "Player One · Free trial" },
    });
    expect(JSON.stringify(authStore)).not.toContain(TRIAL_KEY);

    // The marker stays on Player One Provider's row; the trial's account needs Player One Trial's row (T-1207).
    const row = rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    expect(row).toMatchObject({ id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID, enabled: true, discovery: false });
    expect(rows.get(PLAYER_ONE_TRIAL_PROVIDER_ID)).toMatchObject({ id: PLAYER_ONE_TRIAL_PROVIDER_ID, enabled: true });
    expect(marker()).toMatchObject({ outcome: "ok", trigger: "claim", plans: [{ id: "trial", name: "Free trial" }] });
    expect(JSON.stringify(row)).not.toContain(TRIAL_KEY);
    expect(deps.emitCatalogChanged).toHaveBeenCalledWith("player-one-plans");
  });

  it("stores only free-trial or paid tier in the plan marker and drops unknown tier values", async () => {
    answer = async () => ({
      status: "ok",
      plans: [
        trial({ id: "trial", name: "Free trial", tier: "free-trial" }),
        trial({ id: "pro", name: "Pro", tier: "paid", buyUrl: "https://1p.dev/upgrade" }),
        trial({ id: "custom", name: "Custom", tier: "enterprise" as unknown as "paid" }),
      ],
    });
    const result = await runClaimPlayerOnePlanCheck(deps);
    expect(result.status).toBe("ok");
    const stored = marker()?.plans ?? [];
    expect(stored.find((p) => p.id === "trial")?.tier).toBe("free-trial");
    expect(stored.find((p) => p.id === "pro")?.tier).toBe("paid");
    const custom = stored.find((p) => p.id === "custom");
    expect(custom).toBeDefined();
    expect("tier" in (custom ?? {})).toBe(false);
    expect(JSON.stringify(rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))).not.toContain("enterprise");
  });

  it("never checks again on a later sign-in, whatever the first outcome was", async () => {
    answer = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(await runClaimPlayerOnePlanCheck(deps)).toMatchObject({ status: "unreachable" });
    expect(marker()).toMatchObject({ outcome: "unreachable", trigger: "claim" });
    answer = async () => ({ status: "ok", plans: [trial()] });
    expect(await runClaimPlayerOnePlanCheck(deps)).toEqual({ status: "already-checked" });
    expect(source!.check).toHaveBeenCalledTimes(1);
    expect(authStore.profiles).toEqual({});
  });

  it("keeps the plan accounts when the platform cannot be reached (an error, a timeout or a malformed answer)", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    for (const failing of [
      async () => {
        throw new Error("boom");
      },
      () => new Promise<PlayerOnePlanCheck>(() => {}),
      async () => ({ status: "maybe" }) as unknown as PlayerOnePlanCheck,
    ]) {
      answer = failing;
      const result = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      expect(result).toMatchObject({ status: "unreachable", plans: [{ id: "trial", account: "connected" }] });
      expect(authStore.profiles["player-one-trial:plan-trial"]).toBeDefined();
      expect(await planItems()).toHaveLength(1);
      expect(marker()).toMatchObject({ outcome: "unreachable", plans: [{ id: "trial" }] });
    }
  });

  it("removes every plan account and key when the platform says there is none", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    answer = async () => ({ status: "none", plansUrl: "https://1p.dev/plans" });
    const result = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(result).toMatchObject({ status: "none", removed: ["trial"], plansUrl: "https://1p.dev/plans" });
    expect(authStore.profiles).toEqual({});
    expect(await planItems()).toHaveLength(0);
    expect(marker()).toMatchObject({ outcome: "none", plansUrl: "https://1p.dev/plans" });
  });

  it("replaces a rotated key in place, adds a new plan and drops one no longer listed", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    const [first] = await planItems();
    answer = async () => ({
      status: "ok",
      plans: [trial({ key: ROTATED_KEY }), { id: "pro", name: "Pro", key: PRO_KEY }],
    });
    const rotated = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(rotated).toMatchObject({ status: "ok", added: ["pro"], rotated: ["trial"], removed: [] });
    const items = await planItems();
    expect(items.map((item) => item.id)).toContain(first.id);
    const holding = await service.findItemsWithMaterial(operator, Buffer.from(ROTATED_KEY, "utf8"));
    expect(holding.map((item) => item.id)).toEqual([first.id]);

    answer = async () => ({ status: "ok", plans: [{ id: "pro", name: "Pro", key: PRO_KEY }] });
    const dropped = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(dropped).toMatchObject({ removed: ["trial"] });
    expect(Object.keys(authStore.profiles)).toEqual(["player-one-trial:plan-pro"]);
    expect((await planItems()).map((item) => item.metadata.provenance?.sourceId)).toEqual(["player-one-plan:pro"]);
  });

  it("does not add back a plan the operator removed while it is listed, and forgets the removal once it is not", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    delete authStore.profiles["player-one-trial:plan-trial"];
    recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
    expect(marker()?.removedPlanIds).toEqual(["trial"]);

    const again = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(again).toMatchObject({ status: "ok", added: [], plans: [{ id: "trial", account: "removed" }] });
    expect(authStore.profiles).toEqual({});
    expect(await planItems()).toHaveLength(0);
    expect(marker()?.removedPlanIds).toEqual(["trial"]);

    answer = async () => ({ status: "ok", plans: [{ id: "pro", name: "Pro", key: PRO_KEY }] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(marker()?.removedPlanIds).toBeUndefined();
  });

  it("Use this plan brings back a plan the operator removed: one check writes its account and key again", async () => {
    answer = async () => ({ status: "ok", plans: [trial(), { id: "pro", name: "Pro", key: PRO_KEY }] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    delete authStore.profiles["player-one-trial:plan-trial"];
    delete authStore.profiles["player-one-trial:plan-pro"];
    recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
    recordRemovedPlayerOnePlan("player-one-trial:plan-pro", deps);
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(await planItems()).toHaveLength(0);
    const checks = vi.mocked(source!.check).mock.calls.length;

    const result = await usePlayerOnePlan("trial", deps);
    expect(source!.check).toHaveBeenCalledTimes(checks + 1);
    expect(result).toMatchObject({
      status: "ok",
      added: ["trial"],
      plans: [
        { id: "trial", account: "connected" },
        { id: "pro", account: "removed" },
      ],
    });
    expect(authStore.profiles["player-one-trial:plan-trial"]).toBeDefined();
    expect(authStore.profiles["player-one-trial:plan-pro"]).toBeUndefined();
    expect(await planItems()).toHaveLength(1);
    expect(marker()).toMatchObject({ trigger: "request", removedPlanIds: ["pro"] });
  });

  it("Use this plan waits for a check already running, so that check cannot write the removal back", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    delete authStore.profiles["player-one-trial:plan-trial"];
    recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
    let release: () => void = () => {};
    answer = () =>
      new Promise<PlayerOnePlanCheck>((resolve) => {
        release = () => resolve({ status: "ok", plans: [trial()] });
      });
    const running = runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    await vi.waitFor(() => expect(source!.check).toHaveBeenCalledTimes(2));
    const used = usePlayerOnePlan("trial", deps);
    expect(marker()?.removedPlanIds).toEqual(["trial"]);
    answer = async () => ({ status: "ok", plans: [trial()] });
    release();
    expect(await running).toMatchObject({ plans: [{ id: "trial", account: "removed" }] });
    expect(await used).toMatchObject({
      status: "ok",
      added: ["trial"],
      plans: [{ id: "trial", account: "connected" }],
    });
    expect(source!.check).toHaveBeenCalledTimes(3);
    expect(marker()?.removedPlanIds).toBeUndefined();
    expect(authStore.profiles["player-one-trial:plan-trial"]).toBeDefined();
  });

  it("clearing a removal that was never made writes nothing", () => {
    rows.set(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID, {
      id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
      type: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
      enabled: true,
      discovery: false,
      position: 0,
      meta: { planCheck: { at: 1, outcome: "ok", trigger: "claim" } },
    } as ProviderRecord);
    clearRemovedPlayerOnePlan("trial", deps);
    expect(deps.upsertProvider).not.toHaveBeenCalled();
  });

  it("Use this plan with no plan source asks nothing and answers no-source", async () => {
    source = undefined;
    expect(await usePlayerOnePlan("trial", deps)).toEqual({ status: "no-source" });
    expect(deps.upsertProvider).not.toHaveBeenCalled();
  });

  it("Use this plan runs ahead of queued nudges on the single lane and keeps removedPlanIds if unreachable", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    delete authStore.profiles["player-one-trial:plan-trial"];
    recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);

    const calls: string[] = [];
    let releaseFirst: () => void = () => {};
    answer = () =>
      new Promise<PlayerOnePlanCheck>((resolve) => {
        calls.push("first");
        releaseFirst = () => resolve({ status: "ok", plans: [trial()] });
      });
    const first = runPlayerOnePlanCheck({ trigger: "nudge", revision: 1, nudgeId: "n1" }, deps);
    await vi.waitFor(() => expect(calls).toEqual(["first"]));

    // Queue a newer nudge AND Use this plan while the first check runs: Use this plan must not starve behind the nudge.
    const nudge2 = runPlayerOnePlanCheck({ trigger: "nudge", revision: 2, nudgeId: "n2" }, deps);
    const used = usePlayerOnePlan("trial", deps);

    let seq = 0;
    answer = async () => {
      seq += 1;
      calls.push(`next-${seq}`);
      if (seq === 1) {
        return { status: "unreachable" };
      }
      return { status: "ok", plans: [trial()] };
    };
    releaseFirst();

    expect(await first).toMatchObject({ status: "ok", plans: [{ id: "trial", account: "removed" }] });
    // First rerun after `first` is `usePlayerOnePlan("trial")`, which sees unreachable -> keeps "trial" removed.
    expect(await used).toMatchObject({ status: "unreachable", plans: [{ id: "trial", account: "removed" }] });
    // Nudge 2 runs after it and still respects that "trial" stayed removed!
    expect(await nudge2).toMatchObject({ status: "ok", plans: [{ id: "trial", account: "removed" }] });
    expect(marker()?.removedPlanIds).toEqual(["trial"]);
    expect(calls).toEqual(["first", "next-1", "next-2"]);
  });

  it("drops plans with an id it cannot use, and plans without a key get no account", async () => {
    answer = async () => ({
      status: "ok",
      plans: [
        { id: "../../etc", name: "Bad", key: PRO_KEY },
        { id: "trial", name: "Free trial" },
        trial({ id: "trial", key: TRIAL_KEY }),
      ],
    });
    const result = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(result).toMatchObject({ status: "ok", plans: [{ id: "trial", account: "no-key" }] });
    expect(authStore.profiles).toEqual({});
    expect(await planItems()).toHaveLength(0);
  });

  it("shares one check between callers that ask at once", async () => {
    let release: () => void = () => {};
    answer = () =>
      new Promise<PlayerOnePlanCheck>((resolve) => {
        release = () => resolve({ status: "ok", plans: [trial()] });
      });
    const first = runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    const second = runPlayerOnePlanCheck({ trigger: "request" }, deps);
    await vi.waitFor(() => expect(source!.check).toHaveBeenCalledTimes(1));
    release();
    expect(await second).toEqual(await first);
    expect(source!.check).toHaveBeenCalledTimes(1);
    expect(await planItems()).toHaveLength(1);
  });

  it("drops an oversized key and cuts a long plan name", async () => {
    answer = async () => ({
      status: "ok",
      plans: [{ id: "big", name: "N".repeat(200), key: "k".repeat(5000) }, trial({ name: "T".repeat(200) })],
    });
    const result = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(result).toMatchObject({
      plans: [
        { id: "big", account: "no-key" },
        { id: "trial", account: "connected" },
      ],
    });
    expect(authStore.profiles["player-one-trial:plan-trial"]?.metadata?.displayName).toBe(
      `Player One · ${"T".repeat(80)}`,
    );
    expect(authStore.profiles["player-one-trial:plan-big"]).toBeUndefined();
  });

  it("answers a platform nudge with one check, and a revision at or below the last ok one as a duplicate", async () => {
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-1", revision: 4 }, deps)).toEqual({
      status: "checked",
      outcome: "ok",
      revision: 4,
    });
    expect(marker()).toMatchObject({ trigger: "nudge", revision: 4, nudgeId: "n-1", okRevision: 4 });
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-2", revision: 4 }, deps)).toEqual({
      status: "duplicate",
      revision: 4,
    });
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-0", revision: 2 }, deps)).toEqual({
      status: "duplicate",
      revision: 4,
    });
    expect(source!.check).toHaveBeenCalledTimes(1);

    // An unreachable check does not count as handled: the same revision asks again.
    answer = async () => ({ status: "unreachable" });
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-5", revision: 5 }, deps)).toMatchObject({
      outcome: "unreachable",
    });
    expect(marker()).toMatchObject({ revision: 5, okRevision: 4 });
    answer = async () => ({ status: "ok", plans: [trial()] });
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-5b", revision: 5 }, deps)).toMatchObject({
      outcome: "ok",
      revision: 5,
    });
    expect(source!.check).toHaveBeenCalledTimes(3);
  });

  it("answers a nudge with no plan source as no-source, asking nothing", async () => {
    source = undefined;
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-1", revision: 1 }, deps)).toEqual({ status: "no-source" });
    expect(rows.size).toBe(0);
  });

  it("folds nudges that arrive while a check runs into one rerun at the highest revision", async () => {
    const releases: Array<() => void> = [];
    answer = () =>
      new Promise<PlayerOnePlanCheck>((resolve) => {
        releases.push(() => resolve({ status: "ok", plans: [trial()] }));
      });
    const first = runNudgedPlayerOnePlanCheck({ id: "n-1", revision: 1 }, deps);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const second = runNudgedPlayerOnePlanCheck({ id: "n-2", revision: 2 }, deps);
    const third = runNudgedPlayerOnePlanCheck({ id: "n-3", revision: 3 }, deps);
    const card = runPlayerOnePlanCheck({ trigger: "request" }, deps);
    releases[0]?.();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]?.();
    expect(await first).toMatchObject({ revision: 1 });
    expect(await card).toMatchObject({ status: "ok" });
    expect(await second).toMatchObject({ outcome: "ok", revision: 3 });
    expect(await third).toMatchObject({ outcome: "ok", revision: 3 });
    expect(source!.check).toHaveBeenCalledTimes(2);
    expect(marker()).toMatchObject({ revision: 3, nudgeId: "n-3", okRevision: 3 });
  });

  it("writes the other plans and the marker when one plan cannot be written", async () => {
    const createItem = service.createItem.bind(service);
    vi.spyOn(service, "createItem").mockImplementation(async (ctx, input) => {
      if (input.metadata.provenance?.sourceId === "player-one-plan:pro") {
        throw new Error("vault refused");
      }
      return await createItem(ctx, input);
    });
    answer = async () => ({ status: "ok", plans: [trial(), { id: "pro", name: "Pro", key: PRO_KEY }] });
    const result = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(result).toMatchObject({
      status: "ok",
      added: ["trial"],
      plans: [
        { id: "trial", account: "connected" },
        { id: "pro", account: "no-key" },
      ],
    });
    expect(Object.keys(authStore.profiles)).toEqual(["player-one-trial:plan-trial"]);
    expect(marker()).toMatchObject({ outcome: "ok" });
  });

  it("keeps the plan's warning share on the marker when it is a whole percent below 100, and drops any other (A3)", async () => {
    answer = async () => ({
      status: "ok",
      plans: [
        trial({ warnAtPercent: 75, buyUrl: "https://1p.dev/buy" }),
        trial({ id: "pro", key: PRO_KEY, warnAtPercent: 100 }),
        trial({ id: "odd", key: ROTATED_KEY, warnAtPercent: 12.5 }),
      ],
    });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    const plans = marker()?.plans ?? [];
    expect(plans.find((plan) => plan.id === "trial")).toMatchObject({
      warnAtPercent: 75,
      buyUrl: "https://1p.dev/buy",
    });
    expect(plans.find((plan) => plan.id === "pro")).not.toHaveProperty("warnAtPercent");
    expect(plans.find((plan) => plan.id === "odd")).not.toHaveProperty("warnAtPercent");
  });

  it("records each told usage cycle once, keeps it across checks while the plan has its account, and drops it after (A3)", async () => {
    expect(recordPlayerOnePlanUsageNotice("trial", "weekly@1", deps)).toBe(false); // no check has run: nothing to keep
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(recordPlayerOnePlanUsageNotice("trial", "weekly@1", deps)).toBe(true);
    expect(recordPlayerOnePlanUsageNotice("trial", "weekly@1", deps)).toBe(false);
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(marker()?.usageNotices).toEqual({ trial: ["weekly@1"] });
    answer = async () => ({ status: "none" });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(marker()).not.toHaveProperty("usageNotices");
  });

  it("keeps the row's other meta when it writes the marker", async () => {
    rows.set(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID, {
      id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
      type: "player-one-provider",
      baseUrl: "https://providers.1p.dev",
      enabled: false,
      discovery: false,
      meta: { label: "kept" },
      position: 3,
    });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID)).toMatchObject({
      enabled: false,
      meta: { label: "kept", planCheck: { outcome: "ok" } },
    });
  });

  describe("the plans' models (A2)", () => {
    const HAIKU = { ref: "anthropic/claude-haiku-5-5", wire: "anthropic-messages" as const, effort: "low" };

    it("keeps each held plan's model and tools on the marker, never in the check's result, and offers the plan's", async () => {
      answer = async () => ({ status: "ok", plans: [trial({ model: HAIKU, tools: ["web_search"] })] });
      const result = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      expect(JSON.stringify(result)).not.toContain("haiku");
      expect(marker()?.models).toEqual({
        trial: { ref: HAIKU.ref, wire: HAIKU.wire, effort: "low", tools: ["web_search"] },
      });
      expect(deps.applyPlanModel).toHaveBeenLastCalledWith({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: HAIKU.ref, wire: HAIKU.wire, effort: "low", tools: ["web_search"] },
      });
    });

    it("refuses a malformed model and keeps the plan's account", async () => {
      answer = async () => ({ status: "ok", plans: [trial({ model: { ref: "not a ref" } })] });
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      expect(Object.keys(authStore.profiles)).toEqual(["player-one-trial:plan-trial"]);
      expect(marker()?.models).toBeUndefined();
      expect(deps.applyPlanModel).toHaveBeenLastCalledWith(undefined);
    });

    it("keeps the model through an unreachable check and drops it with none, or a plan without a key", async () => {
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      answer = async () => ({ status: "unreachable" });
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      expect(Object.keys(marker()?.models ?? {})).toEqual(["trial"]);
      answer = async () => ({ status: "ok", plans: [trial({ key: undefined })] });
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      expect(marker()?.models).toBeUndefined();
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      answer = async () => ({ status: "none" });
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      expect(marker()?.models).toBeUndefined();
      expect(deps.applyPlanModel).toHaveBeenLastCalledWith(undefined);
    });

    it("changes the model with a later check, under the plan's display name", async () => {
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      answer = async () => ({
        status: "ok",
        plans: [
          trial({ displayName: "Player One AI Pro", model: { ref: "google/gemini-4-neon", contextWindow: 200_000 } }),
        ],
      });
      await runPlayerOnePlanCheck({ trigger: "nudge", revision: 2 }, deps);
      expect(deps.applyPlanModel).toHaveBeenLastCalledWith({
        planId: "trial",
        displayName: "Player One AI Pro",
        model: { ref: "google/gemini-4-neon", contextWindow: 200_000, tools: [] },
      });
    });

    it("drops a removed plan's model, so its row goes with its account", async () => {
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
      expect(marker()?.models).toBeUndefined();
      expect(marker()?.removedPlanIds).toEqual(["trial"]);
      expect(deps.applyPlanModel).toHaveBeenLastCalledWith(undefined);
    });

    it("offers the first active plan holding a model, in the platform's order", () => {
      const models = { a: { ref: "x-1", tools: [] }, b: { ref: "x-2", tools: [] } };
      const plans = [
        { id: "a", name: "A", displayName: "Player One AI", status: "exhausted" as const },
        { id: "b", name: "B", displayName: "Player One AI", status: "active" as const },
      ];
      expect(playerOnePlanModelInUseOf({ plans, models })?.planId).toBe("b");
      expect(playerOnePlanModelInUseOf({ plans: [plans[0]], models })?.planId).toBe("a");
      expect(playerOnePlanModelInUseOf({ plans, models, removedPlanIds: ["b"] })?.planId).toBe("a");
      expect(playerOnePlanModelInUseOf({ plans })).toBeUndefined();
    });

    it("re-checks a stored model as it reads the marker", () => {
      const read = readPlayerOnePlanMarker({
        meta: {
          planCheck: {
            at: 1,
            outcome: "ok",
            models: {
              trial: { ref: "ok-1", contextWindow: -5, tools: ["web_search"] },
              bad: { ref: "a b" },
              "../x": { ref: "y" },
            },
          },
        },
      });
      expect(read?.models).toEqual({ trial: { ref: "ok-1", tools: ["web_search"] } });
    });

    // Trust review of #782, P2-3: the stored marker, the held accounts and the offered model drift apart.
    it("at gateway start offers no model when the marker's plan holds no account", async () => {
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      delete authStore.profiles["player-one-trial:plan-trial"];
      const apply = vi.fn(() => true);
      installPlayerOnePlanModels(vi.fn(), { ...deps, applyPlanModel: apply });
      expect(apply).toHaveBeenCalledWith(undefined);
    });

    it("offers no model after a removal that finds no marker and no plan account", () => {
      keepPlayerOnePlanMarker(undefined, ["player-one-provider:default"], deps);
      expect(deps.applyPlanModel).toHaveBeenLastCalledWith(undefined);
    });

    it("drops the model of a plan removed in the check's last steps, so the marker never offers it", async () => {
      answer = async () => ({
        status: "ok",
        plans: [trial(), trial({ id: "pro", name: "Pro", key: PRO_KEY, model: { ref: "anthropic/claude-opus-5-5" } })],
      });
      let blocked = false;
      let proceed: () => void = () => {};
      let entered: () => void = () => {};
      const upsertEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const writeProfile = deps.upsertAuthProfileWithLock!;
      deps.upsertAuthProfileWithLock = vi.fn(async (params) => {
        if (!blocked) {
          blocked = true;
          entered();
          await new Promise<void>((resolve) => {
            proceed = resolve;
          });
        }
        return await writeProfile(params);
      });
      // The check removes the trial account the first removal raced; while it does, the operator removes Pro.
      const removeProfiles = deps.removeAuthProfilesWithLock!;
      let proRemoved = false;
      deps.removeAuthProfilesWithLock = vi.fn(async (profileIds: readonly string[]) => {
        const done = await removeProfiles(profileIds);
        // Each sync also clears the plan's other-tier id (T-1207): only the check's removal of the trial account counts.
        if (!proRemoved && profileIds.includes("player-one-trial:plan-trial")) {
          proRemoved = true;
          recordRemovedPlayerOnePlan("player-one-trial:plan-pro", deps);
        }
        return done;
      });
      const check = runPlayerOnePlanCheck({ trigger: "request" }, deps);
      await upsertEntered;
      delete authStore.profiles["player-one-trial:plan-trial"];
      recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
      proceed();
      await check;
      expect(proRemoved).toBe(true);
      expect(marker()?.removedPlanIds).toEqual(["pro", "trial"]);
      expect(marker()?.models).toBeUndefined();
      expect(deps.applyPlanModel).toHaveBeenLastCalledWith(undefined);
      // The removal's own clean-up runs on the plan lane after the check: let it finish before the Vault closes.
      await vi.waitFor(() => expect(authStore.profiles["player-one-trial:plan-pro"]).toBeUndefined());
      await vi.waitFor(async () => expect(await planItems()).toHaveLength(0));
    });

    it("at gateway start offers the stored model before any listener is set", async () => {
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      const apply = vi.fn(() => true);
      const listener = vi.fn();
      installPlayerOnePlanModels(listener, { ...deps, applyPlanModel: apply });
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({ planId: "trial" }));
      expect(listener).not.toHaveBeenCalled();
    });
  });

  // Trust review of #774, P1-2: the hand-off from a finished check to a waiting nudge left a gap a new caller could
  // start a second check in, and the two then wrote the same accounts at once.
  it("never runs two checks at once, even for a caller that arrives as a waiting nudge takes over", async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    answer = () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<PlayerOnePlanCheck>((resolve) => {
        releases.push(() => resolve({ status: "ok", plans: [trial()] }));
      });
    };
    const writeRow = deps.upsertProvider!;
    deps.upsertProvider = vi.fn((record, updatedBy) => {
      // One marker write ends each check; the first also writes Player One Trial's row (T-1207), not counted.
      if (record.id === PLAYER_ONE_PLAN_MARKER_PROVIDER_ID) {
        active -= 1;
      }
      writeRow(record, updatedBy);
    });
    const first = runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const nudged = runPlayerOnePlanCheck({ trigger: "nudge", revision: 1, nudgeId: "n-1" }, deps);
    let late: Promise<PlayerOnePlanCheckResult> | undefined;
    void first.then(() => {
      late = runPlayerOnePlanCheck({ trigger: "request" }, deps);
    });
    releases[0]?.();
    let done = false;
    const all = (async () => {
      await first;
      await nudged;
      await vi.waitFor(() => expect(late).toBeDefined());
      await late;
    })().finally(() => {
      done = true;
    });
    while (!done) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (const release of releases) {
        release();
      }
    }
    await all;
    expect(maxActive).toBe(1);
    expect(active).toBe(0);
  });

  // Trust review of #774, P1-2: a removal the operator made while a check was writing the plan was lost, and the
  // account came back.
  it("lets a removal recorded while a check writes the plan win: the account and key go and the removal stays", async () => {
    let entered: () => void = () => {};
    const upsertEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let proceed: () => void = () => {};
    const writeProfile = deps.upsertAuthProfileWithLock!;
    deps.upsertAuthProfileWithLock = vi.fn(async (params) => {
      entered();
      await new Promise<void>((resolve) => {
        proceed = resolve;
      });
      return await writeProfile(params);
    });
    const check = runPlayerOnePlanCheck({ trigger: "request" }, deps);
    await upsertEntered;
    // The operator's removal: the account goes (there is none yet), then the removal is recorded.
    delete authStore.profiles["player-one-trial:plan-trial"];
    recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
    proceed();
    const result = await check;
    expect(marker()?.removedPlanIds).toEqual(["trial"]);
    await vi.waitFor(() => expect(authStore.profiles["player-one-trial:plan-trial"]).toBeUndefined());
    await vi.waitFor(async () => expect(await planItems()).toHaveLength(0));
    expect(result).toMatchObject({ added: [], plans: [{ id: "trial", account: "removed" }] });
  });

  it("removes a plan account a check wrote back just before the operator's removal was recorded", async () => {
    // The check wrote the account after the operator's removal took it, and ended before the removal was recorded.
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(authStore.profiles["player-one-trial:plan-trial"]).toBeDefined();
    recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
    await vi.waitFor(() => expect(authStore.profiles["player-one-trial:plan-trial"]).toBeUndefined());
    await vi.waitFor(async () => expect(await planItems()).toHaveLength(0));
    expect(marker()?.removedPlanIds).toEqual(["trial"]);
  });

  // Trust review of #774, P1-3: a plan whose account could not be written lost the account it already had, and the
  // revision was counted as handled, so the platform's retry was a duplicate.
  it("keeps the live account of a plan that cannot be written, and leaves the nudge's revision open", async () => {
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-1", revision: 1 }, deps)).toMatchObject({ outcome: "ok" });
    const before = authStore.profiles["player-one-trial:plan-trial"];
    expect(before).toBeDefined();
    answer = async () => ({ status: "ok", plans: [trial({ key: ROTATED_KEY })] });
    deps.upsertAuthProfileWithLock = vi.fn(async () => null);
    const second = await runNudgedPlayerOnePlanCheck({ id: "n-2", revision: 2 }, deps);
    expect(second).toMatchObject({ status: "checked", outcome: "ok" });
    expect(authStore.profiles["player-one-trial:plan-trial"]).toEqual(before);
    expect(await planItems()).toHaveLength(1);
    expect(marker()?.okRevision).toBe(1);
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-2b", revision: 2 }, deps)).toMatchObject({
      status: "checked",
    });
  });

  // Trust review of #774, P1-1: the key of a plan the operator removed stayed in the Vault after a "none".
  it("on none also deletes the Vault items of plans the operator removed", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    delete authStore.profiles["player-one-trial:plan-trial"];
    recordRemovedPlayerOnePlan("player-one-trial:plan-trial", deps);
    expect(await planItems()).toHaveLength(1);
    answer = async () => ({ status: "none" });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(await planItems()).toHaveLength(0);
    expect(marker()?.removedPlanIds).toBeUndefined();
  });

  // Trust review of #774, P2-1: a "none" answer to a nudge was never counted as handled.
  it("counts a none answer to a nudge as handled, so a replay of its revision asks nothing", async () => {
    answer = async () => ({ status: "none" });
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-5", revision: 5 }, deps)).toMatchObject({ outcome: "none" });
    expect(marker()?.okRevision).toBe(5);
    expect(await runNudgedPlayerOnePlanCheck({ id: "n-5b", revision: 5 }, deps)).toEqual({
      status: "duplicate",
      revision: 5,
    });
    expect(source!.check).toHaveBeenCalledTimes(1);
  });

  // Trust review of #774, P2-2: the marker row was written as an operator connection, which broke the fresh check.
  it("writes the marker row as the plan check's own, and keeps an operator's connection theirs", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID)?.updatedBy).toBe("plan-check");
    for (const [before, after] of [
      ["seed", "plan-check"],
      ["migration", "plan-check"],
      [undefined, "plan-check"],
      ["connect", "connect"],
      ["operator", "operator"],
    ] as const) {
      rows.set(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID, {
        id: PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
        type: "player-one-provider",
        enabled: true,
        discovery: false,
        position: 0,
        ...(before ? { updatedBy: before } : {}),
      });
      await runPlayerOnePlanCheck({ trigger: "request" }, deps);
      expect(rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID)?.updatedBy, String(before)).toBe(after);
    }
  });

  // Trust review of #774, P3-1 and P3-4.
  it("cuts a long plan display name, and takes no revision past its bound", async () => {
    answer = async () => ({ status: "ok", plans: [trial({ displayName: "D".repeat(300) })] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(marker()?.plans?.[0]?.displayName).toBe("D".repeat(80));
    expect(isRevision(2 ** 40)).toBe(true);
    expect(isRevision(2 ** 40 + 1)).toBe(false);
    expect(isRevision(Number.MAX_SAFE_INTEGER)).toBe(false);
    await expect(runNudgedPlayerOnePlanCheck({ id: "n-big", revision: 2 ** 41 }, deps)).rejects.toThrow(/revision/);
    expect(marker()?.okRevision).toBeUndefined();
  });

  // Trust review of #783, P2-1: a usage notice recorded while checkOnce is in flight must not be clobbered.
  it("keeps a usage notice cycle recorded while a plan check is in flight", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    let releaseCheck!: () => void;
    answer = () =>
      new Promise((resolve) => {
        releaseCheck = () => resolve({ status: "ok", plans: [trial()] });
      });

    const inflight = runPlayerOnePlanCheck({ trigger: "request" }, deps);
    await vi.waitFor(() => expect(releaseCheck).toBeTypeOf("function"));

    expect(recordPlayerOnePlanUsageNotice("trial", "weekly@999999999", deps)).toBe(true);
    releaseCheck();
    await inflight;

    expect(marker()?.usageNotices).toEqual({ trial: ["weekly@999999999"] });
  });

  it("preserves a standing operator disable when syncing a plan account credential", async () => {
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(deps.upsertAuthProfileWithLock).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "player-one-trial:plan-trial",
        preserveOperatorDisable: true,
      }),
    );
  });
});
