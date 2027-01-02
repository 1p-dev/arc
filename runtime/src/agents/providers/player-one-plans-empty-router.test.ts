import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isPlayerOnePlanAccount,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  PLAYER_ONE_PLANS_REMOVED_TEXT,
} from "../../canon/player-one-plans.js";
import { afterChatUseMayHaveStarted, removePlansAfterChatUse } from "../../gateway/player-one-plans-own-account.js";
import type { PlayerOnePlanCheck, PlayerOnePlanEvent, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { AuthProfileCredential, AuthProfileStore, VirtualAccountCredential } from "../auth-profiles.js";
import { placeConnectionUnpinnedOffByDefault } from "../auth-profiles/migrate-virtual-accounts.js";
import { writeNewAccountPlacements } from "../auth-profiles/routability.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { hasDiscoveredModelList, refreshProviderDiscovery, resetDiscoveryCacheForTests } from "./discovery-cache.js";
import { expectOwnAccount, noteTrialGoesOn, tellOwnAccountNews } from "./player-one-plan-news.js";
import {
  removePlayerOnePlansForOwnAccount,
  removePlayerOnePlansForWaitingRouter,
} from "./player-one-plans-own-account.js";
import {
  readPlayerOnePlanMarker,
  runPlayerOnePlanCheck,
  usePlayerOnePlan,
  withPlayerOnePlanLock,
  type PlayerOnePlanDeps,
} from "./player-one-plans.js";
import {
  closeProvidersStore,
  deleteProvider,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

// secret-scan-ok: synthetic test plan key handed out by fake source
const TRIAL_KEY = "p1-trial-key-empty-router-0001";
const NOW = 1_765_000_000_000;

function keyAccount(provider: string): AuthProfileCredential {
  return {
    type: "api_key",
    provider,
    keyRef: { source: "vault", provider: "player-one", id: `item-${provider}` },
  };
}

function syncedRouterAccount(accountKind: "subscription" | "api"): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    keyRef: { source: "vault", provider: "player-one", id: "item-cliproxy" },
    accountKind,
    servedModels: ["claude-sonnet-4-5"],
    servedKinds: ["chat"],
    display: { status: "active" },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "auth-1",
      label: "CLIProxyAPI",
    },
  };
}

describe("empty CLIProxyAPI router keeps free trial until first model list", () => {
  let root: string;
  let providersDbPath: string;
  let store: VaultStore;
  let service: VaultService;
  let authStore: AuthProfileStore;
  let answer: () => Promise<PlayerOnePlanCheck>;
  let notify: ReturnType<typeof vi.fn<(event: PlayerOnePlanEvent) => Promise<void>>>;
  let source: PlayerOnePlanSource;
  let switchedOff: Set<string>;
  let discoveredRouters: Set<string>;
  let deps: Partial<PlayerOnePlanDeps>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "p1-empty-router-trial-"));
    providersDbPath = path.join(root, "providers.db");
    closeRoutingStore();
    closeProvidersStore();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(providersDbPath);
    resetDiscoveryCacheForTests();
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    switchedOff = new Set();
    discoveredRouters = new Set();
    answer = async () => ({
      status: "ok",
      plans: [{ id: "trial", name: "Free trial", key: TRIAL_KEY }],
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
      getProvider,
      upsertProvider,
      deleteProvider,
      emitCatalogChanged: vi.fn(),
      now: () => NOW,
      timeoutMs: 200,
      notifyTimeoutMs: 200,
      switchedOffProviders: () => switchedOff,
      moveLegacyTrialAccounts: async () => undefined,
      hasDiscoveredModelList: (providerId: string) => discoveredRouters.has(providerId.trim().toLowerCase()),
    };
  });

  afterEach(() => {
    closeRoutingStore();
    closeProvidersStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    resetDiscoveryCacheForTests();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const marker = () => readPlayerOnePlanMarker(getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
  const planProfiles = () => Object.keys(authStore.profiles).filter((id) => isPlayerOnePlanAccount(id));

  const setupTrialAndRouter = async (opts?: { discovery?: boolean }) => {
    await runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: opts?.discovery ?? true,
      },
      "operator",
    );
    authStore.profiles["cliproxy:default"] = keyAccount("cliproxy");
  };

  const syncAccountAfterModels = (accountKind: "subscription" | "api") => {
    discoveredRouters.add("cliproxy");
    const virtualId = "anthropic:via:cliproxy:a1";
    authStore.profiles[virtualId] = syncedRouterAccount(accountKind);
    writeNewAccountPlacements({ store: authStore, profileId: virtualId, holdBillingUses: true, now: NOW });
    placeConnectionUnpinnedOffByDefault(authStore, "cliproxy:default");
  };

  it("keeps the trial when Use is pressed before the first model, then ends it once models and a subscription arrive (twin: models already present ends at once)", async () => {
    await setupTrialAndRouter();
    const append = vi.fn(async () => ({ ok: true }));
    const press = await removePlansAfterChatUse("cliproxy:default", {
      remove: (id) => removePlayerOnePlansForOwnAccount(id, deps),
      append,
      resolveSessionKey: () => "agent:main:main",
    });
    expect(press).toEqual({ status: "waiting-for-router-models", providerId: "cliproxy" });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
    expect(marker()?.waitingRouters).toEqual(["cliproxy"]);
    expect(append).not.toHaveBeenCalled();

    syncAccountAfterModels("subscription");
    expect(authStore.accountPlace?.["cliproxy:default"]).toBe("not_routable");
    const afterModels = await removePlansAfterChatUse("cliproxy", {
      remove: (id) => removePlayerOnePlansForWaitingRouter(id, deps),
      append,
      resolveSessionKey: () => "agent:main:main",
    });
    expect(afterModels).toEqual({ status: "removed", planIds: ["trial"], notified: true });
    expect(planProfiles()).toEqual([]);
    expect(marker()?.waitingRouters).toBeUndefined();
    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ text: PLAYER_ONE_PLANS_REMOVED_TEXT }));

    // Twin differing only in having a model list already: press ends the trial immediately.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    discoveredRouters = new Set(["cliproxy"]);
    await setupTrialAndRouter();
    const twinPress = await removePlayerOnePlansForOwnAccount("cliproxy:default", deps);
    expect(twinPress).toEqual({ status: "removed", planIds: ["trial"], notified: true });
    expect(planProfiles()).toEqual([]);
  });

  it("the chat it was connected from hears nothing of an empty router, and once that the trial ended with its first model", async () => {
    const chat = "agent:main:aa:onboarding";
    const told = async () => {
      const tell = vi.fn(async (_outcome: string) => true);
      await tellOwnAccountNews(chat, tell, deps);
      return tell.mock.calls.map(([outcome]) => outcome);
    };
    await runPlayerOnePlanCheck({ trigger: "claim" }, deps);
    await expectOwnAccount(chat, deps);
    await setupTrialAndRouter();
    // Its key waits for the window's last step first, which is noted as an account beside the trial.
    await noteTrialGoesOn("fal:default", deps);
    afterChatUseMayHaveStarted(
      { profileId: "cliproxy:default", wasRoutableForChat: false },
      {
        remove: (id) => removePlayerOnePlansForOwnAccount(id, deps),
        append: async () => ({ ok: true }),
        resolveSessionKey: () => "agent:main:main",
        noteTrialGoesOn: (id) => noteTrialGoesOn(id, deps),
      },
    );
    expect(await told()).toEqual([]);
    expect(marker()?.waitingRouters).toEqual(["cliproxy"]);

    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toMatchObject({ status: "removed" });
    expect(await told()).toEqual(["trial-ended"]);
    expect(await told()).toEqual([]);
  });

  it("switched off again then a subscription signed in ends the trial; twin with nothing on for chat keeps the trial", async () => {
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    // Operator switches the router connection off for chat, then signs a subscription in on the router.
    authStore.accountPlace = { ...authStore.accountPlace, "cliproxy:default": "not_routable" };
    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);

    // Twin differing only in nothing of his being on for chat when models arrive: trial stays.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    discoveredRouters = new Set();
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    authStore.accountPlace = { ...authStore.accountPlace, "cliproxy:default": "not_routable" };
    discoveredRouters.add("cliproxy");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
  });

  it("removed and connected again ends the trial if a routable account comes; twin connected off keeps the trial", async () => {
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    deleteProvider("cliproxy");
    delete authStore.profiles["cliproxy:default"];
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    authStore.profiles["cliproxy:default"] = keyAccount("cliproxy");
    authStore.accountPlace = { "cliproxy:default": "not_routable" };
    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);

    // Twin: connected again with chat off and no routable account behind it when models arrive -> trial stays.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    discoveredRouters = new Set();
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    deleteProvider("cliproxy");
    delete authStore.profiles["cliproxy:default"];
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    authStore.profiles["cliproxy:default"] = keyAccount("cliproxy");
    authStore.accountPlace = { "cliproxy:default": "not_routable" };
    discoveredRouters.add("cliproxy");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
  });

  it("keeps the trial when only a pay-per-use account comes; twin with a subscription ends the trial", async () => {
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    syncAccountAfterModels("api");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);

    // Twin differing only in synced account kind being a subscription: start from a fresh store so the pay-per-use place is not carried over.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    discoveredRouters = new Set();
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);
  });

  it("survives a restart between press and first model; twin without a prior press keeps the trial after restart", async () => {
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });

    // Simulate gateway restart: close sqlite + clear in-memory caches, then reopen the same providers.db.
    closeProvidersStore();
    resetDiscoveryCacheForTests();
    setProvidersDbPathForTests(providersDbPath);
    expect(marker()?.waitingRouters).toEqual(["cliproxy"]);

    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);

    // Twin differing only in never having pressed Use before restart: trial stays.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    discoveredRouters = new Set();
    await setupTrialAndRouter();
    closeProvidersStore();
    resetDiscoveryCacheForTests();
    setProvidersDbPathForTests(providersDbPath);
    expect(marker()?.waitingRouters).toBeUndefined();
    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
  });

  it("survives a plan check in between; twin with Use this plan clears the memory and keeps the trial", async () => {
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    await runPlayerOnePlanCheck({ trigger: "request" }, deps);
    expect(marker()?.waitingRouters).toEqual(["cliproxy"]);
    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);

    // Twin differing only in running Use this plan in between: waitingRouters is cleared and trial stays.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    discoveredRouters = new Set();
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    await usePlayerOnePlan("trial", deps);
    expect(marker()?.waitingRouters).toBeUndefined();
    syncAccountAfterModels("subscription");
    expect(await removePlayerOnePlansForWaitingRouter("cliproxy", deps)).toEqual({
      status: "not-routable-own-chat-account",
    });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
  });

  it("ends the trial at once for an ordinary account or discovery-off router; twin empty discovery router keeps the trial", async () => {
    await setupTrialAndRouter();
    // Pre-seed waitingRouters to also confirm an ordinary removal clears waitingRouters.
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    authStore.profiles["openai:default"] = keyAccount("openai");
    expect(await removePlayerOnePlansForOwnAccount("openai:default", deps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);
    expect(marker()?.waitingRouters).toBeUndefined();

    // Twin: CLIProxyAPI router with discovery off ends the trial at once; discovery on keeps it.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    discoveredRouters = new Set();
    await setupTrialAndRouter({ discovery: false });
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);
  });

  it("re-reads waitingRouters inside the plan lock so an in-flight Use this plan wins", async () => {
    await setupTrialAndRouter();
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", deps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    syncAccountAfterModels("subscription");

    let notifyAcquired: () => void = () => {};
    const lockAcquired = new Promise<void>((resolve) => {
      notifyAcquired = resolve;
    });
    let releaseLock: () => void = () => {};
    const hold = withPlayerOnePlanLock(
      () =>
        new Promise<void>((resolve) => {
          releaseLock = resolve;
          notifyAcquired();
        }),
    );
    await lockAcquired;
    // Start waiting-router removal while lock is held (passes pre-lock read).
    const pendingRemoval = removePlayerOnePlansForWaitingRouter("cliproxy", deps);
    // Clear waitingRouters before releasing the lock (simulating concurrent Use this plan).
    const current = getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    expect(current).toBeDefined();
    if (current) {
      const { waitingRouters: _old, ...restCheck } = (current.meta?.planCheck ?? {}) as Record<string, unknown>;
      const { position: _p, updatedAt: _u, updatedBy: _b, ...restRow } = current;
      upsertProvider({ ...restRow, meta: { ...current.meta, planCheck: restCheck } }, "plan-check");
    }
    releaseLock();
    await hold;

    expect(await pendingRemoval).toEqual({ status: "not-routable-own-chat-account" });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
  });

  it("ends the trial at once for a router that had models even if it now answers empty; twin after restart keeps the trial", async () => {
    await setupTrialAndRouter();
    const routerRec = getProvider("cliproxy");
    expect(routerRec).toBeDefined();
    const model = {
      id: "claude-sonnet-4-5",
      name: "claude-sonnet-4-5",
      reasoning: false,
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 4096,
    };
    // First refresh caches a model list; second refresh answers empty but cache keeps the prior list.
    await refreshProviderDiscovery({
      discover: { ollama: async () => [], openaiCompat: async () => [model] },
      providers: routerRec ? [routerRec] : [],
      readManagement: async () => undefined,
      now: NOW,
    });
    await refreshProviderDiscovery({
      discover: { ollama: async () => [], openaiCompat: async () => [] },
      providers: routerRec ? [routerRec] : [],
      readManagement: async () => undefined,
      now: NOW + 1_000,
    });
    expect(hasDiscoveredModelList("cliproxy")).toBe(true);
    const liveDeps = { ...deps, hasDiscoveredModelList };
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", liveDeps)).toEqual({
      status: "removed",
      planIds: ["trial"],
      notified: true,
    });
    expect(planProfiles()).toEqual([]);

    // Twin differing only in a restart clearing the in-memory discovery cache: press keeps the trial.
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    deleteProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID);
    resetDiscoveryCacheForTests();
    await setupTrialAndRouter();
    expect(hasDiscoveredModelList("cliproxy")).toBe(false);
    expect(await removePlayerOnePlansForOwnAccount("cliproxy:default", liveDeps)).toEqual({
      status: "waiting-for-router-models",
      providerId: "cliproxy",
    });
    expect(planProfiles()).toEqual(["player-one-trial:plan-trial"]);
  });
});
