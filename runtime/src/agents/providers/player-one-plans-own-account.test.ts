// Player One AI plans (A-1201-11, plan section 6): connecting an own AI removes the plan accounts and tells the
// platform, against a real Vault in a temp folder and a fake plan source. Nothing here reaches the platform.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isPlayerOnePlanAccount,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  PLAYER_ONE_PLAN_SOURCE_TYPE,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import { afterChatUseMayHaveStarted } from "../../gateway/player-one-plans-own-account.js";
import type { PlayerOnePlanCheck, PlayerOnePlanEvent, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles.js";
import {
  closeRoutingStore,
  readModelSwitches,
  readRoutingTable,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../routing/store.js";
import { expectOwnAccount, isOnFreeTrialOnly, noteTrialGoesOn, tellOwnAccountNews } from "./player-one-plan-news.js";
import { removePlayerOnePlansForOwnAccount } from "./player-one-plans-own-account.js";
import { hasRoutableOwnChatAccount, isOwnChatAccount, isRoutableOwnChatAccount } from "./player-one-plans-own-chat.js";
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
  let switchedOff: Set<string>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-plans-own-"));
    closeRoutingStore();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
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
    switchedOff = new Set();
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
      switchedOffProviders: () => switchedOff,
      moveLegacyTrialAccounts: async () => undefined,
    };
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const planItems = async () =>
    (await service.listItems(operator)).filter(
      (item) => item.metadata.provenance?.sourceType === PLAYER_ONE_PLAN_SOURCE_TYPE,
    );
  const marker = () => readPlayerOnePlanMarker(rows.get(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
  // T-1207 two extensions: these plans have no tier, so their accounts are Player One Trial's (player-one-trial:plan-*).
  const planProfiles = () => Object.keys(authStore.profiles).filter((id) => isPlayerOnePlanAccount(id));
  const withPlans = async () => {
    await runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    expect(planProfiles()).toHaveLength(2);
    expect(await planItems()).toHaveLength(2);
  };
  const connect = (profileId: string, account: AuthProfileCredential) => {
    authStore.profiles[profileId] = account;
    return removePlayerOnePlansForOwnAccount(profileId, deps);
  };

  describe("the chat the account was connected from", () => {
    const CHAT = "agent:main:aa:onboarding";
    const told = async (chat = CHAT) => {
      const tell = vi.fn(async (_outcome: string) => true);
      await tellOwnAccountNews(chat, tell, deps);
      return tell.mock.calls.map(([outcome]) => outcome);
    };

    it("hears once that the trial ended, also when it asks only after a reload, and never of a second account", async () => {
      await withPlans();
      expect(isOnFreeTrialOnly(deps)).toBe(true);
      await expectOwnAccount(CHAT, deps);
      await connect("anthropic:default", keyAccount("anthropic"));
      expect(isOnFreeTrialOnly(deps)).toBe(false);
      // The next plan check writes the marker anew and keeps the note.
      await runPlayerOnePlanCheck({ trigger: "claim" }, deps);
      expect(await told("agent:main:aa:another")).toEqual([]);
      expect(await told()).toEqual(["trial-ended"]);
      expect(await told()).toEqual([]);
      await expectOwnAccount(CHAT, deps);
      await connect("openai:default", keyAccount("openai"));
      expect(await told()).toEqual([]);
    });

    it("hears nothing when the window was closed without an account, or an account was added elsewhere", async () => {
      await withPlans();
      await expectOwnAccount(CHAT, deps);
      expect(await told()).toEqual([]);
      rows.clear();
      await withPlans();
      await connect("anthropic:default", keyAccount("anthropic"));
      expect(await told()).toEqual([]);
    });

    it("hears that the trial goes on beside an account Arc doesn't use for chat by itself", async () => {
      await withPlans();
      await expectOwnAccount(CHAT, deps);
      await noteTrialGoesOn("fal:default", deps);
      expect(await told()).toEqual(["trial-goes-on"]);
    });

    it("doesn't say that the trial goes on once it has ended", async () => {
      await withPlans();
      await expectOwnAccount(CHAT, deps);
      await connect("anthropic:default", keyAccount("anthropic"));
      await noteTrialGoesOn("anthropic:default", deps);
      expect(await told()).toEqual(["trial-ended"]);
    });

    it("hears it also when the page asks the moment the connect is answered", async () => {
      await withPlans();
      await expectOwnAccount(CHAT, deps);
      const hook = {
        remove: async () => await removePlayerOnePlansForOwnAccount("openai:default", deps),
        append: async () => ({ ok: true }),
        resolveSessionKey: () => "agent:main:main",
        noteTrialGoesOn: (profileId: string) => noteTrialGoesOn(profileId, deps),
      };
      // Connected, but not routable for chat by itself: nothing is stored that serves chat.
      afterChatUseMayHaveStarted({ profileId: "openai:default", wasRoutableForChat: false }, hook);
      expect(await told()).toEqual(["trial-goes-on"]);
    });

    it("keeps the note when the message could not be sent", async () => {
      await withPlans();
      await expectOwnAccount(CHAT, deps);
      await connect("anthropic:default", keyAccount("anthropic"));
      const fails = async () => {
        throw new Error("queue closed");
      };
      await expect(tellOwnAccountNews(CHAT, fails, deps)).rejects.toThrow("queue closed");
      await tellOwnAccountNews(CHAT, async () => false, deps);
      expect(await told()).toEqual(["trial-ended"]);
    });

    it("writes nothing on an Arc without a trial", async () => {
      await expectOwnAccount(CHAT, deps);
      await connect("anthropic:default", keyAccount("anthropic"));
      expect(rows.size).toBe(0);
      expect(isOnFreeTrialOnly(deps)).toBe(false);
      expect(
        isOnFreeTrialOnly({
          loadAuthProfileStore: () => {
            throw new Error("unreadable");
          },
        }),
      ).toBe(false);
    });
  });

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

  // T-1207 two extensions: only the trial gives way to the operator's own AI; a paid plan's account is theirs to keep.
  it("removes the trial plan's account and keeps a paid plan's when the operator's own AI connects", async () => {
    answer = async () => ({
      status: "ok",
      plans: [
        { id: "trial", name: "Free trial", key: TRIAL_KEY },
        { id: "pro", name: "Pro", key: PRO_KEY, tier: "paid" },
      ],
    });
    await runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    expect(planProfiles().toSorted()).toEqual(["player-one-provider:plan-pro", "player-one-trial:plan-trial"]);
    const result = await connect("openai:default", keyAccount("openai"));
    expect(result).toMatchObject({ status: "removed", planIds: ["trial"] });
    expect(Object.keys(authStore.profiles).toSorted()).toEqual(["openai:default", "player-one-provider:plan-pro"]);
    expect(marker()?.removedPlanIds).toEqual(["trial"]);
  });

  it("counts a Player One Provider key the operator pasted by hand, a sign-in and a router's own account", async () => {
    for (const [profileId, credential] of [
      ["player-one-provider:default", keyAccount(PLAYER_ONE_PROVIDER_ID)],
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
      ["player-one-trial:plan-trial", authStore.profiles["player-one-trial:plan-trial"]],
      ["player-one-voice:default", keyAccount("player-one-voice")],
      ["cliproxy:codex-1", keyAccount("cliproxy", { routerDerivedFrom: "cliproxy:default" })],
      ["google-antigravity:node-1", { type: "oauth", provider: "google-antigravity" } as never],
    ];
    for (const [profileId, credential] of cases) {
      expect(await connect(profileId, credential)).toEqual({ status: "not-routable-own-chat-account" });
    }
    expect(planProfiles()).toHaveLength(2);
    expect(await planItems()).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
    expect(marker()?.removedPlanIds).toBeUndefined();
  });

  it("names what counts as an own chat account from the store's own reader", () => {
    const profiles: AuthProfileStore["profiles"] = {
      "openai:default": keyAccount("openai"),
      "player-one-provider:default": keyAccount(PLAYER_ONE_PROVIDER_ID),
      "player-one-trial:plan-trial": keyAccount(PLAYER_ONE_TRIAL_PROVIDER_ID),
      "player-one-voice:default": keyAccount("player-one-voice"),
    };
    const s = { version: 1, profiles } as AuthProfileStore;
    const on = { switchedOffProviders: new Set<string>(), now: NOW };
    expect(isOwnChatAccount(s, "openai:default")).toBe(true);
    expect(isOwnChatAccount(s, "player-one-provider:default")).toBe(true);
    expect(isOwnChatAccount(s, "player-one-trial:plan-trial")).toBe(false);
    expect(isOwnChatAccount(s, "player-one-voice:default")).toBe(false);
    expect(isOwnChatAccount(s, "missing:default")).toBe(false);
    expect(isRoutableOwnChatAccount(s, "openai:default", on)).toBe(true);
    expect(hasRoutableOwnChatAccount(s, on)).toBe(true);
    s.accountPlace = { "openai:default": "not_routable", "player-one-provider:default": "not_routable" };
    expect(isOwnChatAccount(s, "openai:default")).toBe(true);
    expect(isRoutableOwnChatAccount(s, "openai:default", on)).toBe(false);
    expect(hasRoutableOwnChatAccount(s, on)).toBe(false);
  });

  it("an own account the operator switched off, or whose provider they switched off, neither removes nor keeps out plans", async () => {
    // Switched off by the operator: removes nothing, and a check still adds the plans.
    authStore.profiles["openai:default"] = keyAccount("openai");
    authStore.operatorDisabled = { "openai:default": { setAt: NOW - 1 } };
    await withPlans();
    expect(await removePlayerOnePlansForOwnAccount("openai:default", deps)).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toHaveLength(2);

    // A timed switch-off that has run out is spent: the account is the operator's AI again.
    authStore.operatorDisabled = { "openai:default": { setAt: NOW - 10, until: NOW - 1 } };
    expect(await removePlayerOnePlansForOwnAccount("openai:default", deps)).toMatchObject({ status: "removed" });

    // Its provider switched off: the same as the account.
    authStore = { version: 1, profiles: { "openai:default": keyAccount("openai") } } as AuthProfileStore;
    rows = new Map();
    switchedOff = new Set(["openai"]);
    await withPlans();
    expect(await removePlayerOnePlansForOwnAccount("openai:default", deps)).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toHaveLength(2);
  });

  it("removes nothing for a pay-per-use key whose chat use is held, and removes the plans once it is switched on", async () => {
    await withPlans();
    // As the last step of adding holds it: chat off until the operator confirms.
    authStore.accountPlace = { "openai:default": "not_routable" };
    expect(await connect("openai:default", keyAccount("openai"))).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();

    // The last step (or use_for, or the Used for switch) puts it in place for chat.
    authStore.accountPlace = { "openai:default": "routable" };
    expect(await removePlayerOnePlansForOwnAccount("openai:default", deps)).toMatchObject({
      status: "removed",
      planIds: ["pro", "trial"],
    });
    expect(planProfiles()).toEqual([]);
    expect(await planItems()).toHaveLength(0);
  });

  it("while an own chat account is routable, a check lists new plans but adds none, except the one usePlanId names", async () => {
    authStore.profiles["openai:default"] = keyAccount("openai");
    const first = await runPlayerOnePlanCheck({ trigger: "nudge", revision: 1, nudgeId: "n1" }, deps);
    expect(first).toMatchObject({
      status: "ok",
      added: [],
      plans: [
        { id: "trial", account: "available" },
        { id: "pro", account: "available" },
      ],
    });
    expect(planProfiles()).toEqual([]);
    expect(await planItems()).toHaveLength(0);

    // "Use this plan": only the plan named comes in.
    const used = await runPlayerOnePlanCheck({ trigger: "request", usePlanId: "pro" }, deps);
    expect(used).toMatchObject({
      added: ["pro"],
      plans: [
        { id: "trial", account: "available" },
        { id: "pro", account: "connected" },
      ],
    });
    expect(planProfiles()).toEqual(["player-one-trial:plan-pro"]);

    // A plan already held is kept in step by a later check, and still nothing new is added.
    const again = await runPlayerOnePlanCheck({ trigger: "nudge", revision: 2, nudgeId: "n2" }, deps);
    expect(again).toMatchObject({ added: [], removed: [] });
    expect(planProfiles()).toEqual(["player-one-trial:plan-pro"]);

    // With no own chat account routable, a nudge adds the rest.
    authStore.accountPlace = { "openai:default": "not_routable" };
    const after = await runPlayerOnePlanCheck({ trigger: "nudge", revision: 3, nudgeId: "n3" }, deps);
    expect(after).toMatchObject({ added: ["trial"] });
    expect(planProfiles().toSorted()).toEqual(["player-one-trial:plan-pro", "player-one-trial:plan-trial"]);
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

  it("excludes custom decisions-only endpoints and expired or malformed credentials from routable own chat accounts", async () => {
    await withPlans();
    rows.set("acme-decide", {
      id: "acme-decide",
      type: "openai_decisions",
      baseUrl: "https://decide.acme.example/v1",
      enabled: true,
      discovery: false,
      position: 1,
      meta: { decisionModels: ["decider-1"], judgementApi: "openai-decisions" },
    } as ProviderRecord);
    rows.set("custom-dec", {
      id: "custom-dec",
      type: "decisions",
      baseUrl: "https://decide2.acme.example/v1",
      enabled: true,
      discovery: false,
      position: 2,
    } as ProviderRecord);
    const nonChatCases: Array<[string, AuthProfileCredential]> = [
      ["acme-decide:default", keyAccount("acme-decide")],
      ["custom-dec:default", keyAccount("custom-dec")],
      ["openai:expired-token", { type: "token", provider: "openai", token: "tok", expires: NOW - 1 } as never],
      ["anthropic:expired-oauth", { type: "oauth", provider: "anthropic", access: "a", expires: NOW - 1 } as never],
      ["anthropic:malformed-oauth", { type: "oauth", provider: "anthropic" } as never],
    ];
    for (const [profileId, credential] of nonChatCases) {
      expect(await connect(profileId, credential)).toEqual({ status: "not-routable-own-chat-account" });
    }
    expect(planProfiles()).toHaveLength(2);
    expect(await planItems()).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();

    // And a fresh plan check with only those non-chat/ineligible accounts still adds plans.
    authStore.profiles = Object.fromEntries(nonChatCases);
    const checked = await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(checked).toMatchObject({
      status: "ok",
      added: ["trial", "pro"],
      plans: [
        { id: "trial", account: "connected" },
        { id: "pro", account: "connected" },
      ],
    });
  });

  it("preserves concurrent marker updates during notify, does not block checks on slow notify, and lets usePlanId bring back a removed plan while ownChat is routable", async () => {
    await withPlans();
    let releaseNotify: () => void = () => {};
    notify.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseNotify = resolve;
        }),
    );
    deps.notifyTimeoutMs = 5_000;
    const removal = connect("openai:default", keyAccount("openai"));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));

    // While notify is in flight, the lane is NOT held: Use this plan runs immediately, overrides BOTH removedPlanIds
    // AND ownChat, and MUST NOT deliver the already in-flight event a second time.
    const used = await runPlayerOnePlanCheck({ trigger: "request", usePlanId: "trial" }, deps);
    expect(used).toMatchObject({
      status: "ok",
      added: ["trial"],
      plans: [
        { id: "trial", account: "connected" },
        { id: "pro", account: "removed" },
      ],
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(marker()?.removedPlanIds).toEqual(["pro"]);

    // Now notify resolves: trimming pendingEvents MUST NOT clobber removedPlanIds back to ["pro", "trial"]!
    releaseNotify();
    expect(await removal).toEqual({ status: "removed", planIds: ["pro", "trial"], notified: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(marker()?.removedPlanIds).toEqual(["pro"]);
    expect(marker()?.pendingEvents).toBeUndefined();
  });

  it("does not put back a pending event trimmed by an overlapping removal while a check was running", async () => {
    await withPlans();
    let releaseNotify: () => void = () => {};
    notify.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseNotify = resolve;
        }),
    );
    deps.notifyTimeoutMs = 5_000;
    const removal = connect("openai:default", keyAccount("openai"));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));

    // Start a check whose source answer waits until AFTER the overlapping removal delivers and trims the event.
    let releaseCheck: () => void = () => {};
    answer = () =>
      new Promise<PlayerOnePlanCheck>((resolve) => {
        releaseCheck = () =>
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
    await vi.waitFor(() => expect(source!.check).toHaveBeenCalledTimes(2));

    // Removal finishes and trims pendingEvents before the check writes its marker.
    releaseNotify();
    expect(await removal).toEqual({ status: "removed", planIds: ["pro", "trial"], notified: true });
    expect(marker()?.pendingEvents).toBeUndefined();

    // Check now finishes: must NOT send the event again and must NOT resurrect pendingEvents on the marker.
    releaseCheck();
    await check;
    expect(notify).toHaveBeenCalledTimes(1);
    expect(marker()?.pendingEvents).toBeUndefined();
  });

  it("queues usePlanId ahead of nudges on the single lane so it never starves", async () => {
    authStore.profiles["openai:default"] = keyAccount("openai");
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    answer = () =>
      new Promise<PlayerOnePlanCheck>((resolve) => {
        order.push("first");
        releaseFirst = () =>
          resolve({
            status: "ok",
            plans: [
              { id: "trial", name: "Free trial", key: TRIAL_KEY },
              { id: "pro", name: "Pro", key: PRO_KEY },
            ],
          });
      });
    deps.timeoutMs = 5_000;
    const first = runPlayerOnePlanCheck({ trigger: "nudge", revision: 1, nudgeId: "n1" }, deps);
    await vi.waitFor(() => expect(order).toEqual(["first"]));

    const nudge2 = runPlayerOnePlanCheck({ trigger: "nudge", revision: 2, nudgeId: "n2" }, deps);
    const used = runPlayerOnePlanCheck({ trigger: "request", usePlanId: "pro" }, deps);

    let step = 0;
    answer = async () => {
      step += 1;
      order.push(`step-${step}`);
      return {
        status: "ok",
        plans: [
          { id: "trial", name: "Free trial", key: TRIAL_KEY },
          { id: "pro", name: "Pro", key: PRO_KEY },
        ],
      };
    };
    releaseFirst();

    await first;
    // usePlanId runs as step-1 (ahead of nudge2) and adds "pro"; nudge2 runs as step-2 and keeps "pro".
    expect(await used).toMatchObject({ status: "ok", added: ["pro"] });
    expect(await nudge2).toMatchObject({ status: "ok", added: [] });
    expect(order).toEqual(["first", "step-1", "step-2"]);
    expect(planProfiles()).toEqual(["player-one-trial:plan-pro"]);
  });

  it("removes stale player-one-trial rows from Default order after Allow removes trial plans while keeping trial switches (T-1209)", async () => {
    await withPlans();
    writeRoutingTable({
      default: { models: ["player-one-trial/player-one-ai", "cliproxy/claude-sonnet-5-5"] },
    });
    setModelSwitch("chat", "player-one-trial/player-one-ai", "never");

    const result = await connect("cliproxy:default", keyAccount("cliproxy"));
    expect(result).toMatchObject({ status: "removed", planIds: ["pro", "trial"] });
    expect(readRoutingTable().default).toEqual({ models: ["cliproxy/claude-sonnet-5-5"] });
    // Per two-player-one-extensions 04-hosted-router.md, trial switches stay so "Use this plan" restores them.
    expect(readModelSwitches("chat").blocked).toEqual(["player-one-trial/player-one-ai"]);
  });

  it("leaves an Auto default limited to the trial's model with no models, not with every model", async () => {
    await withPlans();
    writeRoutingTable({ default: { auto: true, models: ["player-one-trial/player-one-ai"] } });

    const result = await connect("openai:default", keyAccount("openai"));
    expect(result).toMatchObject({ status: "removed" });
    expect(readRoutingTable().default).toEqual({ models: [] });
  });
});
