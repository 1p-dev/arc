// Player One AI (A-1201-11) on a running gateway: the plan account the platform's nudge writes is seen at once, and a
// removed one is gone at once, with no restart. Live check pass 1 on trial.example.com (2 Dec 2026): the install booted
// with no accounts, so the secrets runtime froze an empty accounts snapshot; the nudge then wrote the plan account
// to disk, and providers.usedFor ("unknown provider account"), models.list (no Player One AI) and every run kept
// reading the empty snapshot until a restart. This drives that sequence with the real plan check, the real locked
// accounts writer, a real Vault and the real handlers, against a temp home; only the plan source is a fake.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import playerOneProviderPlugin from "../../../extensions/player-one-provider/index.js";
import playerOneTrialPlugin from "../../../extensions/player-one-trial/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  replaceRuntimeAuthProfileStoreSnapshots,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { upsertAuthProfileWithLock as upsertStandalone } from "../../agents/auth-profiles/upsert-with-lock.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { applyPlayerOnePlanModel } from "../../agents/providers/player-one-plan-models.js";
import { runNudgedPlayerOnePlanCheck } from "../../agents/providers/player-one-plans.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { PLAYER_ONE_TRIAL_PROVIDER_ID, playerOnePlanProfileId } from "../../canon/player-one-plans.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { clearConfigCache } from "../../config/config.js";
import type { PlayerOnePlanCheck, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import { accountTestHandlers } from "./account-test.js";
import { modelsHandlers } from "./models.js";
import { providerPlacesHandlers } from "./providers-places.js";

// The provider plugins come through vitest, not the loader (which would transpile every bundled plugin from source).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
// T-1207 two extensions: the trial plan account and its "Player One AI" row are Player One Trial's.
useBundledProviderPlugins([playerOneProviderPlugin, playerOneTrialPlugin]);
// The Accounts page's positions read the search providers, which the loader would also find from source: none here.
vi.mock("../../web-search/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../web-search/runtime.js")>()),
  listWebSearchProviders: () => [],
}));

// The account Test's chat and address checks: no network here. The chat test answers as a working plan would.
const accountTest = vi.hoisted(() => ({
  chat: vi.fn(async (params: { modelProvider: string; model: string; profileId?: string }) => ({
    provider: params.modelProvider,
    model: `${params.modelProvider}/${params.model}`,
    profileId: params.profileId ?? "",
    status: "ok" as const,
    latencyMs: 5,
  })),
  address: vi.fn(async () => ({ ok: false as const, reason: "http_error", message: "It answered with HTTP 404" })),
}));
vi.mock("../../agents/providers/account-test/chat.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/account-test/chat.js")>()),
  testChatAccount: accountTest.chat,
}));
vi.mock("../../agents/providers/account-test/address.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/account-test/address.js")>()),
  checkProviderAddress: accountTest.address,
}));

// secret-scan-ok: a fake plan key the fake source hands out
const TRIAL_KEY = "p1-trial-key-running-0001";
// secret-scan-ok: the plan's key after the platform rotates it under the same Vault item
const ROTATED_KEY = "p1-trial-key-running-0002";
// secret-scan-ok: a fake key only the frozen snapshot holds
const SNAPSHOT_KEY = "sk-snapshot-only-0001";
// secret-scan-ok: the marker a local model's account carries instead of a key
const OLLAMA_MARKER = "ollama-local";
// secret-scan-ok: a fake legacy OAuth sign-in
const LEGACY_OAUTH = {
  access: "access-token",
  refresh: "refresh-token",
  expires: Date.now() + 60_000,
  accountId: "acct_1",
};
const PROFILE_ID = playerOnePlanProfileId("free-trial");

const CATALOG: ModelCatalogEntry[] = [
  { id: "player-one-ai", name: "Player One AI", provider: PLAYER_ONE_TRIAL_PROVIDER_ID },
];

type Respond = [boolean, unknown?, { code: string | number; message: string }?];

async function usedFor(profileId: string): Promise<Respond> {
  const respond = vi.fn();
  await providerPlacesHandlers["providers.usedFor"]({
    params: { profileId },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-used-for", method: "providers.usedFor" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as Respond;
}

async function testAccount(account: string): Promise<Respond> {
  const respond = vi.fn();
  await accountTestHandlers["providers.testAccount"]({
    params: { provider: PLAYER_ONE_TRIAL_PROVIDER_ID, account },
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => CATALOG } as never,
    client: null,
    req: { type: "req", id: "req-test", method: "providers.testAccount" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as Respond;
}

/** Player One Trial's rows models.list gives, with whether it says the provider is connected (an account it can run on). */
async function listedPlanModels(): Promise<Array<ModelCatalogEntry & { connected?: boolean }>> {
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => CATALOG } as never,
    client: null,
    req: { type: "req", id: "req-models", method: "models.list" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [
    boolean,
    { models: Array<ModelCatalogEntry & { connected?: boolean }> }?,
  ];
  expect(ok).toBe(true);
  return (payload?.models ?? []).filter((model) => model.provider === PLAYER_ONE_TRIAL_PROVIDER_ID);
}

describe("Player One AI plan accounts on a running gateway (live check pass 1)", () => {
  let root: string;
  let tempHome: Awaited<ReturnType<typeof createTempHomeEnv>>;
  let vaultStore: VaultStore;
  let service: VaultService;
  let answer: PlayerOnePlanCheck;
  let source: PlayerOnePlanSource;

  beforeEach(async () => {
    tempHome = await createTempHomeEnv("p1ai-running-gateway-");
    clearConfigCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "p1ai-running-gateway-db-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    vaultStore = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store: vaultStore });
    await service.initialize();
    answer = {
      status: "ok",
      plans: [
        {
          id: "free-trial",
          name: "Free trial",
          status: "active",
          key: TRIAL_KEY,
          model: { ref: "anthropic/claude-haiku-5-5" },
        },
      ],
    };
    source = { id: "fake-cloud", check: vi.fn(async () => answer) };
    // Boot of an install with no AI: the secrets runtime takes its snapshot of every agent's (empty) accounts.
    const empty: AuthProfileStore = { version: 1, profiles: {} };
    replaceRuntimeAuthProfileStoreSnapshots([
      { store: empty },
      { agentDir: resolvePlayerOneCodingAgentDir(), store: empty },
    ]);
  });

  afterEach(async () => {
    applyPlayerOnePlanModel(undefined);
    clearRuntimeAuthProfileStoreSnapshots();
    vaultStore.close();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    clearConfigCache();
    await tempHome.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const nudge = async (revision: number) =>
    await runNudgedPlayerOnePlanCheck(
      { id: `nudge-${revision}`, revision },
      {
        getSource: () => source,
        getVaultService: async () => service,
        emitCatalogChanged: () => {},
        timeoutMs: 2_000,
        moveLegacyTrialAccounts: async () => undefined,
      },
    );

  it("sees the plan account the nudge writes, and drops it when the platform takes the plan away, with no restart", async () => {
    // Before the nudge: no AI anywhere, as on the fresh install.
    expect(ensureAuthProfileStore().profiles[PROFILE_ID]).toBeUndefined();
    expect((await usedFor(PROFILE_ID))[2]?.message).toBe(`unknown provider account: ${PROFILE_ID}`);
    expect((await listedPlanModels()).map((model) => [model.id, model.connected])).toEqual([["player-one-ai", false]]);

    // The platform's nudge at claim (POST /platform/ai-plans/check): one plan with its key.
    expect(await nudge(1)).toMatchObject({ status: "checked", outcome: "ok" });

    // The running gateway sees it at once: the store every reader takes, the Accounts page's uses, the model list.
    expect(ensureAuthProfileStore().profiles[PROFILE_ID]).toMatchObject({ provider: PLAYER_ONE_TRIAL_PROVIDER_ID });
    expect(ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()).profiles[PROFILE_ID]).toBeDefined();
    const [ok, payload] = await usedFor(PROFILE_ID);
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ ok: true, profileId: PROFILE_ID });
    expect((await listedPlanModels()).map((model) => [model.id, model.connected])).toEqual([["player-one-ai", true]]);
    // The key reaches no reader's answer: the account holds only its Vault reference.
    expect(JSON.stringify(ensureAuthProfileStore().profiles[PROFILE_ID])).not.toContain(TRIAL_KEY);

    // The platform takes the plan away: the next nudge removes the account, and the running gateway stops serving it.
    answer = { status: "ok", plans: [] };
    expect(await nudge(2)).toMatchObject({ status: "checked", outcome: "none" });
    expect(ensureAuthProfileStore().profiles[PROFILE_ID]).toBeUndefined();
    expect((await usedFor(PROFILE_ID))[2]?.message).toBe(`unknown provider account: ${PROFILE_ID}`);
    expect((await listedPlanModels()).map((model) => [model.id, model.connected])).toEqual([["player-one-ai", false]]);
  });

  it("tests the plan account with a chat on Player One AI, pinned to it, and never only its address (pass 1's HTTP 404)", async () => {
    expect(await nudge(1)).toMatchObject({ status: "checked", outcome: "ok" });
    // The plan's model is Player One Trial's one row (#782), so the Test has a chat model to talk to.
    expect(curatedRowsForProvider(PLAYER_ONE_TRIAL_PROVIDER_ID).map((row) => row.id)).toEqual(["player-one-ai"]);
    // T-1207 two extensions: Player One Provider's own rows stay offered beside it, and none of them is the plan row.
    const providerRows = curatedRowsForProvider("player-one-provider").map((row) => row.id);
    expect(providerRows.length).toBeGreaterThan(0);
    expect(providerRows).not.toContain("player-one-ai");

    const [ok, payload] = await testAccount(PROFILE_ID);
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ result: { ok: true, via: "chat", account: PROFILE_ID } });
    expect(accountTest.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        modelProvider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: "player-one-ai",
        profileId: PROFILE_ID,
      }),
    );
    expect(accountTest.address).not.toHaveBeenCalled();
  });

  it("drops the old key when the platform rotates the plan's key in place (same account, same Vault item)", async () => {
    expect(await nudge(1)).toMatchObject({ status: "checked", outcome: "ok" });
    // A restart after the claim: the secrets runtime resolves the plan's key into the snapshot it freezes.
    const booted = structuredClone(ensureAuthProfileStore());
    const stored = booted.profiles[PROFILE_ID];
    expect(stored).toMatchObject({ type: "api_key", keyRef: expect.anything() });
    booted.profiles[PROFILE_ID] = { ...stored, key: TRIAL_KEY } as AuthProfileStore["profiles"][string];
    replaceRuntimeAuthProfileStoreSnapshots([
      { store: booted },
      { agentDir: resolvePlayerOneCodingAgentDir(), store: booted },
    ]);
    expect(JSON.stringify(ensureAuthProfileStore().profiles[PROFILE_ID])).toContain(TRIAL_KEY);

    // The platform rotates the key: the account and its Vault reference read the same, only the key behind it moved.
    if (answer.status !== "ok") {
      throw new Error("the claim's answer holds the plan");
    }
    answer = { status: "ok", plans: answer.plans.map((plan) => ({ ...plan, key: ROTATED_KEY })) };
    expect(await nudge(2)).toMatchObject({ status: "checked", outcome: "ok" });
    // The running gateway no longer hands out the old key: readers take the account from disk and its key from the Vault.
    expect(JSON.stringify(ensureAuthProfileStore().profiles[PROFILE_ID])).not.toContain(TRIAL_KEY);
    expect(ensureAuthProfileStore().profiles[PROFILE_ID]).toMatchObject({
      keyRef: (stored as { keyRef?: unknown }).keyRef,
    });
  });

  it("sees an account the standalone upsert writes (plugin sign-ins, local model setup)", async () => {
    expect(ensureAuthProfileStore().profiles["ollama:default"]).toBeUndefined();
    const written = await upsertStandalone({
      profileId: "ollama:default",
      credential: { type: "api_key", provider: "ollama", key: OLLAMA_MARKER },
    });
    expect(written).not.toBeNull();
    expect(ensureAuthProfileStore().profiles["ollama:default"]).toMatchObject({ provider: "ollama" });
  });

  it("sees accounts a locked write's load brings in, even when the write itself changes only usage", async () => {
    // A legacy OAuth file the store has not taken in yet: the next locked write's load merges it and saves it.
    const oauthDir = path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "credentials");
    fs.mkdirSync(oauthDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(oauthDir, "oauth.json"),
      `${JSON.stringify({ "openai-codex": LEGACY_OAUTH }, null, 2)}\n`,
      "utf8",
    );
    expect(ensureAuthProfileStore().profiles["openai-codex:default"]).toBeUndefined();

    await updateAuthProfileStoreWithLock({ updater: () => false });
    expect(ensureAuthProfileStore().profiles["openai-codex:default"]).toMatchObject({ provider: "openai-codex" });
  });

  it("keeps the frozen snapshot through a write that changes no account (usage, order)", async () => {
    // A frozen snapshot holding an account the disk does not: only the snapshot can answer for it.
    const frozen: AuthProfileStore = {
      version: 1,
      profiles: { "anthropic:snap": { type: "api_key", provider: "anthropic", key: SNAPSHOT_KEY } },
    };
    replaceRuntimeAuthProfileStoreSnapshots([{ store: frozen }]);
    expect(ensureAuthProfileStore().profiles["anthropic:snap"]).toBeDefined();

    const written = await updateAuthProfileStoreWithLock({
      updater: (store) => {
        store.usageStats = { ...store.usageStats, "anthropic:snap": { lastUsed: 1 } };
        return true;
      },
    });
    expect(written).not.toBeNull();
    // Still the snapshot answering: a usage write is per turn and must not drop the runtime's resolved accounts.
    expect(ensureAuthProfileStore().profiles["anthropic:snap"]).toBeDefined();
  });
});
