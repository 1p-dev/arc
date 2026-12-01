// Player One AI plans (A-1201-11, plan section 6): connecting an own AI removes the plan accounts and tells the
// platform, against a real Vault in a temp folder and a fake plan source. Nothing here reaches the platform.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_PLAN_PROVIDER_ID, PLAYER_ONE_PLAN_SOURCE_TYPE } from "../../canon/player-one-plans.js";
import type {
  PlayerOnePlanCheck,
  PlayerOnePlanEvent,
  PlayerOnePlanSource,
} from "../../plugin-sdk/player-one-plans.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles.js";
import { isOwnChatAccount, removePlayerOnePlansForOwnAccount } from "./player-one-plans-own-account.js";
import { readPlayerOnePlanMarker, runPlayerOnePlanCheck, type PlayerOnePlanDeps } from "./player-one-plans.js";
import type { ProviderRecord } from "./store.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "test player one plans own account",
};

// secret-scan-ok: fake plan keys the fake source hands out
const TRIAL_KEY = "p1-trial-key-0001";
const PRO_KEY = "p1-pro-key-0001";

const NOW = 1_765_000_000_000;

function keyAccount(provider: string, metadata?: Record<string, string>): AuthProfileCredential {
  return {
    type: "api_key",
    provider,
    keyRef: { source: "vault", provider: "player-one", id: `item-${provider}` },
    ...(metadata ? { metadata } : {}),
  } as AuthProfileCredential;
}

describe("own account connected: Player One AI removed", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let authStore: AuthProfileStore;
  let rows: Map<string, ProviderRecord>;
  let answer: () => Promise<PlayerOnePlanCheck>;
  let notify: ReturnType<typeof vi.fn<(event: PlayerOnePlanEvent) => Promise<void>>>;
  let source: PlayerOnePlanSource | undefined;
  let deps: Partial<PlayerOnePlanDeps>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-plans-own-"));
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
    answer = async () => ({
      status: "ok",
      plans: [
        { id: "trial", name: "Free trial", key: TRIAL_KEY },
        { id: "pro", name: "Pro", key: PRO_KEY },
      ],
    });
    notify = vi.fn(async (_event: PlayerOnePlanEvent) => {});
    source = { id: "fake-cloud", check: vi.fn(async () => await answer()), notify };
    deps = {
      getSource: () => source,
      getVaultService: vi.fn(async () => service),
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
      upsertProvider: vi.fn((record) => {
        rows.set(record.id, { ...record, position: rows.get(record.id)?.position ?? rows.size });
      }),
      emitCatalogChanged: vi.fn(),
      now: () => NOW,
      timeoutMs: 200,
      notifyTimeoutMs: 200,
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
  const marker = () => readPlayerOnePlanMarker(rows.get(PLAYER_ONE_PLAN_PROVIDER_ID));
  const planProfiles = () => Object.keys(authStore.profiles).filter((id) => id.startsWith("player-one-provider:plan-"));
  const withPlans = async () => {
    await runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    expect(planProfiles()).toHaveLength(2);
    expect(await planItems()).toHaveLength(2);
  };
  const connect = (profileId: string, account: AuthProfileCredential) => {
    authStore.profiles[profileId] = account;
    return removePlayerOnePlansForOwnAccount(profileId, deps);
  };

  it("removes every plan account and its key, records the removal and tells the platform the plan ids", async () => {
    await withPlans();
    const result = await connect("openai:default", keyAccount("openai"));

    expect(result).toEqual({ status: "removed", planIds: ["pro", "trial"], notified: true });
    expect(Object.keys(authStore.profiles)).toEqual(["openai:default"]);
    expect(await planItems()).toHaveLength(0);
    expect(marker()).toMatchObject({ removedPlanIds: ["pro", "trial"] });
    expect(marker()?.pendingEvents).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ type: "own-account-connected", planIds: ["pro", "trial"], at: NOW });
    expect(deps.emitCatalogChanged).toHaveBeenCalledWith("player-one-plans.own-account");

    // No later check adds them back while the platform still lists them.
    const again = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(again).toMatchObject({ status: "ok", added: [] });
    expect(planProfiles()).toEqual([]);
    expect(await planItems()).toHaveLength(0);
  });

  it("counts a Player One Provider key the operator pasted by hand, a sign-in and a router's own account", async () => {
    for (const [profileId, credential] of [
      ["player-one-provider:default", keyAccount(PLAYER_ONE_PLAN_PROVIDER_ID)],
      ["anthropic:me", { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: NOW } as never],
      ["cliproxy:default", keyAccount("cliproxy")],
    ] as const) {
      authStore = { version: 1, profiles: {} } as AuthProfileStore;
      rows = new Map();
      await withPlans();
      expect(await connect(profileId, credential)).toMatchObject({ status: "removed" });
      expect(planProfiles()).toEqual([]);
    }
  });

  it("keeps the event when notify throws, and the next check the platform answers sends it", async () => {
    await withPlans();
    notify.mockRejectedValueOnce(new Error("platform down"));
    const result = await connect("openai:default", keyAccount("openai"));

    expect(result).toEqual({ status: "removed", planIds: ["pro", "trial"], notified: false });
    expect(planProfiles()).toEqual([]);
    const event = { type: "own-account-connected", planIds: ["pro", "trial"], at: NOW };
    expect(marker()?.pendingEvents).toEqual([event]);

    // An unreachable check keeps it and asks nothing of notify.
    answer = async () => {
      throw new Error("ECONNREFUSED");
    };
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(marker()?.pendingEvents).toEqual([event]);

    answer = async () => ({ status: "ok", plans: [{ id: "trial", name: "Free trial", key: TRIAL_KEY }] });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(event);
    expect(marker()?.pendingEvents).toBeUndefined();
    expect(planProfiles()).toEqual([]);
  });

  it("keeps the event when the source has no notify or does not answer in time", async () => {
    await withPlans();
    source = { id: "fake-cloud", check: vi.fn(async () => await answer()) };
    await connect("openai:default", keyAccount("openai"));
    expect(marker()?.pendingEvents).toHaveLength(1);

    source = { id: "fake-cloud", check: vi.fn(async () => await answer()), notify: () => new Promise(() => {}) };
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(marker()?.pendingEvents).toHaveLength(1);
  });

  it("does nothing, cheaply, with no plan account (a self-hosted install)", async () => {
    source = undefined;
    const result = await connect("openai:default", keyAccount("openai"));
    expect(result).toEqual({ status: "no-plans" });
    expect(deps.getVaultService).not.toHaveBeenCalled();
    expect(deps.getProvider).not.toHaveBeenCalled();
    expect(deps.upsertProvider).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it("does nothing for a plan account, Player One Voice, a router's derived account or a machine sign-in", async () => {
    await withPlans();
    authStore.profiles["cliproxy:default"] = keyAccount("cliproxy");
    const cases: Array<[string, AuthProfileCredential]> = [
      ["player-one-provider:plan-trial", authStore.profiles["player-one-provider:plan-trial"]],
      ["player-one-voice:default", keyAccount("player-one-voice")],
      ["cliproxy:codex-1", keyAccount("cliproxy", { routerDerivedFrom: "cliproxy:default" })],
      ["google-antigravity:node-1", { type: "oauth", provider: "google-antigravity" } as never],
    ];
    for (const [profileId, credential] of cases) {
      expect(await connect(profileId, credential)).toEqual({ status: "not-own-chat-account" });
    }
    expect(planProfiles()).toHaveLength(2);
    expect(await planItems()).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
    expect(marker()?.removedPlanIds).toBeUndefined();
  });

  it("names what counts as an own chat account from the store's own reader", () => {
    const profiles: AuthProfileStore["profiles"] = {
      "openai:default": keyAccount("openai"),
      "player-one-provider:default": keyAccount(PLAYER_ONE_PLAN_PROVIDER_ID),
      "player-one-provider:plan-trial": keyAccount(PLAYER_ONE_PLAN_PROVIDER_ID),
      "player-one-voice:default": keyAccount("player-one-voice"),
    };
    const s = { version: 1, profiles } as AuthProfileStore;
    expect(isOwnChatAccount(s, "openai:default")).toBe(true);
    expect(isOwnChatAccount(s, "player-one-provider:default")).toBe(true);
    expect(isOwnChatAccount(s, "player-one-provider:plan-trial")).toBe(false);
    expect(isOwnChatAccount(s, "player-one-voice:default")).toBe(false);
    expect(isOwnChatAccount(s, "missing:default")).toBe(false);
  });

  it("waits for a running check, so the check cannot add back what the removal took", async () => {
    await withPlans();
    let release: () => void = () => {};
    answer = () =>
      new Promise<PlayerOnePlanCheck>((resolve) => {
        release = () =>
          resolve({
            status: "ok",
            plans: [
              { id: "trial", name: "Free trial", key: TRIAL_KEY },
              { id: "pro", name: "Pro", key: PRO_KEY },
            ],
          });
      });
    deps.timeoutMs = 5_000;
    const check = runPlayerOnePlanCheck({ trigger: "request" }, deps);
    const removal = connect("openai:default", keyAccount("openai"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await check;
    expect(await removal).toMatchObject({ status: "removed", planIds: ["pro", "trial"] });
    expect(planProfiles()).toEqual([]);
    expect(await planItems()).toHaveLength(0);
    expect(marker()?.removedPlanIds).toEqual(["pro", "trial"]);
  });
});
