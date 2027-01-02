import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import type { SecretRef } from "../../config/types.secrets.js";
import { resetBoundCredentialsForTests } from "../../infra/net/bound-credential-guard.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import { providerUsageOrchestrator } from "../../infra/provider-usage.orchestrator.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import {
  activateSecretsRuntimeSnapshot,
  clearSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../../secrets/runtime.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { rotateOAuthCredential, serializeOAuthCredentialBundle } from "../../vault/oauth-credentials.js";
import { registerVaultRequestLifecycleHandler } from "../../vault/request-lifecycle.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { syncAdapterAccounts } from "../auth-profiles/adapter-sync.js";
import { resolveApiKeyForProfile } from "../auth-profiles/oauth.js";
import { checkOnboardStatus } from "../auth-profiles/onboard-status.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  getAuthProfileStoreGeneration,
  loadAuthProfileStore,
  saveAuthProfileStore,
} from "../auth-profiles/store.js";
import { FailoverError } from "../failover-error.js";
import { resolveApiKeyForProvider } from "../model-auth.js";
import type { ProviderDiscoveryFailure } from "../models-config.providers.discovery.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";

type DiscoveryCall = { label: string; apiKey?: string };
type DiscoveryResponder = (params: {
  label: string;
  apiKey?: string;
  onFailure?: (failure: ProviderDiscoveryFailure) => void;
}) => Promise<ModelDefinitionConfig[]>;

const mocks = vi.hoisted(() => ({
  records: [] as ProviderRecord[],
  calls: [] as DiscoveryCall[],
  responders: new Map<string, DiscoveryResponder>(),
}));

vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readProviders: () => mocks.records,
  getProvider: (id: string) => mocks.records.find((r) => r.id === id),
}));

vi.mock("../models-config.providers.discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../models-config.providers.discovery.js")>()),
  discoverOpenAICompatibleLocalModels: async (params: {
    label: string;
    apiKey?: string;
    onFailure?: (failure: ProviderDiscoveryFailure) => void;
  }) => {
    mocks.calls.push({ label: params.label, apiKey: params.apiKey }); // secret-scan-ok: captures mock call parameter
    return (await mocks.responders.get(params.label)?.(params)) ?? [];
  },
}));

vi.mock("../model-catalog.runtime.js", () => ({
  resetModelCatalogCache: vi.fn(),
}));

import {
  getDiscoveredModels,
  isRereadingRouter,
  providerDiscoveryAuthFailure,
  refreshDiscoveryForVaultItem,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
  waitForProviderDiscoveryInFlight,
  waitForProviderList,
} from "./discovery-cache.js";
import { setCatalogChangedSink } from "./events.js";
import { closeProvidersStore, type ProviderRecord } from "./store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "./virtual-account-adapter.js";

const OPERATOR_CTX: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-capture",
  purpose: "test",
  operator: true,
};

const OLD_KEY = "fixture-router-key-old"; // secret-scan-ok: synthetic test fixture
const NEW_KEY = "fixture-router-key-new"; // secret-scan-ok: synthetic test fixture
const STILL_WRONG_KEY = "fixture-router-key-wrong"; // secret-scan-ok: synthetic test fixture

const modelRow = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384,
});

const routerRec = (id: string): ProviderRecord => ({
  id,
  type: "openai_compat",
  baseUrl: "http://127.0.0.1:9999/v1",
  api: "openai-completions",
  enabled: true,
  discovery: true,
  position: 0,
});

const stubAdapter = (id: string): VirtualAccountAdapter => ({
  id,
  listAccounts: async () => [],
  nameAccounts: async () => ({ ok: true, results: [] }),
  prepareRequest: () => null,
  fetchAccountUsage: async () => ({ provider: id, displayName: id, windows: [] }),
  classifyError: () => ({
    kind: "upstream_error",
    retryable: false,
    reason: "test",
    trace: { connectionProfileId: `${id}:default`, status: 500 },
  }),
  connectionHealth: () => ({ healthy: true }),
});

describe("Vault item changes invalidate auth snapshots and discovery backoff", () => {
  let root: string;
  let stateDir: string;
  let agentDir: string;
  let unregisterLifecycle: (() => void) | undefined;
  let observedChanges: string[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "discovery-vault-change-"));
    stateDir = path.join(root, "state");
    agentDir = path.join(root, "agent");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });

    // Exercise the real key-resolution path (discovery fetches are intercepted by vi.mock above).
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "");
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    recheckAuthSingleStoreEnabled();

    mocks.records = [];
    mocks.calls.length = 0;
    mocks.responders.clear();
    observedChanges = [];

    setVaultRuntimeOptionsForTests({
      dbPath: path.join(stateDir, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-vault-key",
        keys: { "test-vault-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });

    unregisterLifecycle = registerVaultRequestLifecycleHandler({
      onRequestEnded: () => {},
      onItemChanged: (itemId) => {
        observedChanges.push(itemId);
        refreshDiscoveryForVaultItem(itemId);
      },
    });
  });

  afterEach(() => {
    unregisterLifecycle?.();
    unregisterLifecycle = undefined;
    clearVirtualAccountAdaptersForTests();
    resetDiscoveryCacheForTests();
    clearSecretsRuntimeSnapshot();
    clearRuntimeAuthProfileStoreSnapshots();
    closeVaultRuntimeForTests();
    closeRoutingStore();
    closeProvidersStore();
    resetBoundCredentialsForTests();
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function createProviderItem(provider: string, value: string): Promise<{ id: string; ref: SecretRef }> {
    const service = await getVaultService();
    const created = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: `${provider} key`, tags: [], aliases: [] },
      material: Buffer.from(value, "utf8"),
    });
    await service.grantItem(OPERATOR_CTX, {
      itemId: created.id,
      principalType: "integration",
      principalId: `provider:${provider}`,
      actions: ["use"],
    });
    return {
      id: created.id,
      ref: { source: "vault", provider: "player-one", id: created.id },
    };
  }

  async function activateSnapshot(): Promise<PlayerOneConfig> {
    const cfg: PlayerOneConfig = {};
    const snapshot = await prepareSecretsRuntimeSnapshot({ config: cfg, agentDirs: [agentDir] });
    activateSecretsRuntimeSnapshot(snapshot);
    return cfg;
  }

  it("sends the new key on the next list read, clears the list wait, and updates a virtual router account", async () => {
    const router = await createProviderItem("demorouter", OLD_KEY);
    registerVirtualAccountAdapter(stubAdapter("demorouter"));
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "demorouter:default": {
            type: "api_key",
            provider: "demorouter",
            keyRef: router.ref,
          },
          "test-upstream:via:demorouter:a1": {
            type: "api_key",
            provider: "test-upstream",
            keyRef: router.ref,
            accountKind: "subscription",
            servedModels: ["live-model-1"],
            servedKinds: ["chat"],
            via: {
              adapter: "demorouter",
              connectionProfileId: "demorouter:default",
              prefix: "a1",
              ref: "a1.json",
              label: "DemoRouter",
            },
          },
        },
      },
      agentDir,
    );
    const cfg = await activateSnapshot();

    mocks.records = [routerRec("demorouter")];
    mocks.responders.set("demorouter", async ({ apiKey, onFailure }) => {
      if (apiKey !== NEW_KEY) {
        onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
        return [];
      }
      return [modelRow("live-model-1")];
    });

    // Initial read fails with the frozen old key and records both authRefused backoff and a list wait.
    await waitForProviderList("demorouter");
    expect(providerDiscoveryAuthFailure("demorouter")).toBe("refused");
    expect(mocks.calls).toEqual([{ label: "demorouter", apiKey: OLD_KEY }]);
    expect(getDiscoveredModels("demorouter")).toEqual([]);

    // Virtual account also saw the old frozen key before replacement.
    const virtualBefore = await resolveApiKeyForProfile({
      cfg,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      profileId: "test-upstream:via:demorouter:a1",
      agentDir,
    });
    expect(virtualBefore?.apiKey).toBe(OLD_KEY);

    // Replace the Vault item in place: snapshot drops, backoff & listWaits clear, discovery re-reads with NEW_KEY.
    const service = await getVaultService();
    await service.replaceItem(OPERATOR_CTX, router.id, {
      metadata: { kind: "api-key", title: "demorouter key", tags: [], aliases: [] },
      material: Buffer.from(NEW_KEY, "utf8"),
    });
    await waitForProviderDiscoveryInFlight(5_000);

    expect(mocks.calls).toEqual([
      { label: "demorouter", apiKey: OLD_KEY },
      { label: "demorouter", apiKey: NEW_KEY },
    ]);
    expect(providerDiscoveryAuthFailure("demorouter")).toBeUndefined();
    expect(getDiscoveredModels("demorouter").map((m) => m.id)).toEqual(["live-model-1"]);

    // Virtual router account now resolves the new key from Vault too.
    const virtualAfter = await resolveApiKeyForProfile({
      cfg,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      profileId: "test-upstream:via:demorouter:a1",
      agentDir,
    });
    expect(virtualAfter?.apiKey).toBe(NEW_KEY);
  });

  it("clears the list-wait cooldown so an immediate run wait can read again after a key replacement", async () => {
    const router = await createProviderItem("demorouter", OLD_KEY);
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "demorouter:default": { type: "api_key", provider: "demorouter", keyRef: router.ref },
        },
      },
      agentDir,
    );
    await activateSnapshot();

    let transientBlocker = true;
    mocks.records = [routerRec("demorouter")];
    mocks.responders.set("demorouter", async ({ apiKey, onFailure }) => {
      if (apiKey !== NEW_KEY) {
        onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
        return [];
      }
      if (transientBlocker) {
        transientBlocker = false;
        onFailure?.({ kind: "error", detail: "temporarily unreachable" });
        return [];
      }
      return [modelRow("live-model-2")];
    });

    // First wait fails 401 and arms the 30s list-wait cooldown: a second wait right away does nothing.
    await waitForProviderList("demorouter");
    await waitForProviderList("demorouter");
    expect(mocks.calls).toEqual([{ label: "demorouter", apiKey: OLD_KEY }]);

    // Key replacement clears both auth backoff and listWaits; even if the background refresh hits a
    // transient error, an immediate waitForProviderList is not suppressed by the old 30s cooldown.
    const service = await getVaultService();
    await service.replaceItem(OPERATOR_CTX, router.id, {
      metadata: { kind: "api-key", title: "demorouter key", tags: [], aliases: [] },
      material: Buffer.from(NEW_KEY, "utf8"),
    });
    await waitForProviderDiscoveryInFlight(5_000);
    expect(getDiscoveredModels("demorouter")).toEqual([]);

    await waitForProviderList("demorouter");
    expect(mocks.calls).toEqual([
      { label: "demorouter", apiKey: OLD_KEY },
      { label: "demorouter", apiKey: NEW_KEY },
      { label: "demorouter", apiKey: NEW_KEY },
    ]);
    expect(getDiscoveredModels("demorouter").map((m) => m.id)).toEqual(["live-model-2"]);
  });

  it("keeps the growing backoff wait for an untouched provider whose key is still wrong", async () => {
    const broken = await createProviderItem("brokenrouter", STILL_WRONG_KEY);
    const other = await createProviderItem("demorouter", OLD_KEY);
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "brokenrouter:default": { type: "api_key", provider: "brokenrouter", keyRef: broken.ref },
          "demorouter:default": { type: "api_key", provider: "demorouter", keyRef: other.ref },
        },
      },
      agentDir,
    );
    await activateSnapshot();

    mocks.records = [routerRec("brokenrouter"), routerRec("demorouter")];
    mocks.responders.set("brokenrouter", async ({ onFailure }) => {
      onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
      return [];
    });
    mocks.responders.set("demorouter", async ({ apiKey, onFailure }) => {
      if (apiKey !== NEW_KEY) {
        onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
        return [];
      }
      return [modelRow("demo-1")];
    });

    // Two refusals on brokenrouter push its backoff ladder to 60s (nextAttemptAt = 90_000).
    await refreshProviderDiscovery({ now: 0 });
    await refreshProviderDiscovery({ now: 30_000 });
    const brokenCallsBefore = mocks.calls.filter((c) => c.label === "brokenrouter").length;
    expect(brokenCallsBefore).toBe(2);

    // Replacing demorouter's key refreshes demorouter only and leaves brokenrouter's 60s wait untouched.
    const service = await getVaultService();
    await service.replaceItem(OPERATOR_CTX, other.id, {
      metadata: { kind: "api-key", title: "demorouter key", tags: [], aliases: [] },
      material: Buffer.from(NEW_KEY, "utf8"),
    });
    await waitForProviderDiscoveryInFlight(5_000);

    expect(getDiscoveredModels("demorouter").map((m) => m.id)).toEqual(["demo-1"]);
    expect(mocks.calls.filter((c) => c.label === "brokenrouter").length).toBe(brokenCallsBefore);
    expect(providerDiscoveryAuthFailure("brokenrouter")).toBe("refused");

    // Still backed off until 90_000, then retries once and doubles to a 120s wait.
    await refreshProviderDiscovery({ now: 89_999 });
    expect(mocks.calls.filter((c) => c.label === "brokenrouter").length).toBe(brokenCallsBefore);
    await refreshProviderDiscovery({ now: 90_000 });
    expect(mocks.calls.filter((c) => c.label === "brokenrouter").length).toBe(brokenCallsBefore + 1);
    await refreshProviderDiscovery({ now: 209_999 });
    expect(mocks.calls.filter((c) => c.label === "brokenrouter").length).toBe(brokenCallsBefore + 1);
  });

  it("changes nothing for a provider when an unrelated Vault item is replaced", async () => {
    const router = await createProviderItem("demorouter", OLD_KEY);
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "demorouter:default": { type: "api_key", provider: "demorouter", keyRef: router.ref },
        },
      },
      agentDir,
    );
    await activateSnapshot();

    mocks.records = [routerRec("demorouter")];
    mocks.responders.set("demorouter", async ({ onFailure }) => {
      onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
      return [];
    });
    await refreshProviderDiscovery({ now: 0 });
    expect(providerDiscoveryAuthFailure("demorouter")).toBe("refused");

    const generationBefore = getAuthProfileStoreGeneration();
    const callsBefore = mocks.calls.length;

    const service = await getVaultService();
    const unrelated = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "api-key", title: "Unrelated tool key", tags: [], aliases: [] },
      material: Buffer.from("unrelated-v1", "utf8"),
    });
    await service.replaceItem(OPERATOR_CTX, unrelated.id, {
      metadata: unrelated.metadata,
      material: Buffer.from("unrelated-v2", "utf8"),
    });
    await waitForProviderDiscoveryInFlight(5_000);

    expect(observedChanges).toEqual([unrelated.id]);
    expect(getAuthProfileStoreGeneration()).toBe(generationBefore);
    expect(providerDiscoveryAuthFailure("demorouter")).toBe("refused");
    expect(mocks.calls.length).toBe(callsBefore);
  });

  it("stops serving a disabled or deleted Vault item's key from memory", async () => {
    const router = await createProviderItem("demorouter", NEW_KEY);
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "demorouter:default": { type: "api_key", provider: "demorouter", keyRef: router.ref },
        },
      },
      agentDir,
    );
    const cfg = await activateSnapshot();

    const beforeDisable = await resolveApiKeyForProfile({
      cfg,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      profileId: "demorouter:default",
      agentDir,
    });
    expect(beforeDisable?.apiKey).toBe(NEW_KEY);

    // Disabling drops the frozen snapshot so memory no longer serves the key.
    const service = await getVaultService();
    await service.setItemEnabled(OPERATOR_CTX, router.id, false);

    const whileDisabled = await resolveApiKeyForProfile({
      cfg,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      profileId: "demorouter:default",
      agentDir,
    });
    expect(whileDisabled).toBeNull();

    // Re-enabling makes the key resolvable again, and deleting drops any re-activated snapshot.
    await service.setItemEnabled(OPERATOR_CTX, router.id, true);
    const afterReenable = await resolveApiKeyForProfile({
      cfg,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      profileId: "demorouter:default",
      agentDir,
    });
    expect(afterReenable?.apiKey).toBe(NEW_KEY);

    await activateSnapshot();
    await service.deleteItem(OPERATOR_CTX, router.id, { force: true });
    const afterDelete = await resolveApiKeyForProfile({
      cfg,
      store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      profileId: "demorouter:default",
      agentDir,
    });
    expect(afterDelete).toBeNull();
  });

  it("keeps the same account serving and billing after key replacement, and honours its switch", async () => {
    const router = await createProviderItem("demorouter", OLD_KEY);
    const nowIso = new Date().toISOString();
    const buildStore = (arcAllowed: boolean) => ({
      version: 1,
      profiles: {
        "demorouter:default": { type: "api_key" as const, provider: "demorouter", keyRef: router.ref },
      },
      accountPlace: { "demorouter:default": "routable" as const },
      ownerBilling: {
        "demorouter:default": {
          default: { mode: "flat_rate" as const, by: "operator" as const, at: nowIso },
        },
      },
      arcUse: {
        "demorouter:default": { allowed: arcAllowed, by: "operator", at: nowIso },
      },
    });

    // Twin 1 (switch on): serves the same account with the same billing kind and the new key.
    saveAuthProfileStore(buildStore(true), agentDir);
    const cfg = await activateSnapshot();

    const service = await getVaultService();
    await service.replaceItem(OPERATOR_CTX, router.id, {
      metadata: { kind: "api-key", title: "demorouter key", tags: [], aliases: [] },
      material: Buffer.from(NEW_KEY, "utf8"),
    });

    const answered = await resolveApiKeyForProvider({
      provider: "demorouter",
      cfg,
      agentDir,
      routableFor: "chat",
      turnContext: { unattended: false, outside: false },
    });
    expect(answered.profileId).toBe("demorouter:default");
    expect(answered.accountKind).toBe("subscription");
    expect(answered.apiKey).toBe(NEW_KEY);
    const storedAfter = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(storedAfter.ownerBilling?.["demorouter:default"]?.default?.mode).toBe("flat_rate");
    expect(storedAfter.accountPlace?.["demorouter:default"]).toBe("routable");

    // Twin 2 (same setup, only the arcUse switch differs): dropped from provider selection and refused when named.
    saveAuthProfileStore(buildStore(false), agentDir);
    await activateSnapshot();
    await service.replaceItem(OPERATOR_CTX, router.id, {
      metadata: { kind: "api-key", title: "demorouter key", tags: [], aliases: [] },
      material: Buffer.from(NEW_KEY, "utf8"),
    });
    await expect(
      resolveApiKeyForProvider({
        provider: "demorouter",
        cfg,
        agentDir,
        routableFor: "chat",
        turnContext: { unattended: false, outside: false },
      }),
    ).rejects.toThrow(/No API key found for provider "demorouter"/);
    await expect(
      resolveApiKeyForProvider({
        provider: "demorouter",
        profileId: "demorouter:default",
        cfg,
        agentDir,
        routableFor: "chat",
        turnContext: { unattended: false, outside: false },
      }),
    ).rejects.toMatchObject({
      name: FailoverError.name,
      reason: "no_usable_account",
      code: "not_used_in_arc",
    });
  });

  it("does not start discovery list reads when a curated OAuth sign-in is renewed via replaceForIntegration", async () => {
    const router = await createProviderItem("demorouter", STILL_WRONG_KEY);
    const service = await getVaultService();
    const oauthItem = await service.createItem(OPERATOR_CTX, {
      metadata: { kind: "oauth-bundle", title: "Anthropic sign-in", tags: [], aliases: [] },
      material: serializeOAuthCredentialBundle({
        profileId: "anthropic:oauth-1",
        credential: {
          type: "oauth",
          provider: "anthropic",
          access: "fixture-access-1",
          refresh: "fixture-refresh-1",
          expires: Date.now() + 60 * 60_000,
        },
      }),
    });
    await service.grantItem(OPERATOR_CTX, {
      itemId: oauthItem.id,
      principalType: "integration",
      principalId: "provider:anthropic",
      actions: ["use"],
    });
    const oauthRef = { source: "vault" as const, provider: "player-one" as const, id: oauthItem.id };
    const expires = Date.now() + 2 * 60 * 60_000;

    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "demorouter:default": { type: "api_key", provider: "demorouter", keyRef: router.ref },
          "anthropic:oauth-1": { type: "oauth", provider: "anthropic", expires, oauthRef },
        },
      },
      agentDir,
    );
    await activateSnapshot();

    mocks.records = [routerRec("demorouter")];
    mocks.responders.set("demorouter", async ({ onFailure }) => {
      onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
      return [];
    });
    await refreshProviderDiscovery({ now: 0 });
    const callsBefore = mocks.calls.length;

    await rotateOAuthCredential({
      profileId: "anthropic:oauth-1",
      stored: { type: "oauth", provider: "anthropic", expires, oauthRef },
      credential: {
        type: "oauth",
        provider: "anthropic",
        access: "fixture-access-2",
        refresh: "fixture-refresh-2",
        expires: Date.now() + 4 * 60 * 60_000,
      },
      service,
    });
    await waitForProviderDiscoveryInFlight(5_000);

    expect(observedChanges).toContain(oauthItem.id);
    expect(mocks.calls.length).toBe(callsBefore);
    expect(providerDiscoveryAuthFailure("demorouter")).toBe("refused");
  });

  it("refreshes a router's model list after a Vault key fix while an account is signed out, then clears the signed-out label once the router signs it in", async () => {
    const defaultAgentDir = path.join(stateDir, "agents", "default", "agent");
    fs.mkdirSync(defaultAgentDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "1p.json"), "{}\n", "utf8");
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", defaultAgentDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", defaultAgentDir);
    recheckAuthSingleStoreEnabled();
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));

    const router = await createProviderItem("demorouter", OLD_KEY);
    const adapter = stubAdapter("demorouter");
    registerVirtualAccountAdapter(adapter);

    const profileId = "anthropic:via:demorouter:a1";
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "demorouter:default": {
            type: "api_key",
            provider: "demorouter",
            keyRef: router.ref,
          },
          [profileId]: {
            type: "api_key",
            provider: "anthropic",
            keyRef: router.ref,
            accountKind: "subscription",
            servedModels: ["live-model-1"],
            servedKinds: ["chat"],
            display: { email: "a1@example.test", plan: "max", status: "sign_in_failed" }, // pii-ok: fake
            via: {
              adapter: "demorouter",
              connectionProfileId: "demorouter:default",
              prefix: "a1",
              ref: "a1.json",
              label: "DemoRouter",
            },
          },
        },
        accountPlace: {
          "demorouter:default": "routable",
          [profileId]: "routable",
        },
      },
      defaultAgentDir,
    );
    const snapshot = await prepareSecretsRuntimeSnapshot({ config: {}, agentDirs: [defaultAgentDir] });
    activateSecretsRuntimeSnapshot(snapshot);

    mocks.records = [routerRec("demorouter")];
    mocks.responders.set("demorouter", async ({ apiKey, onFailure }) => {
      if (apiKey !== NEW_KEY) {
        onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
        return [];
      }
      return [modelRow("live-model-1")];
    });

    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    try {
      const minute = 60_000;
      const baseNow = Date.now();
      expect(checkOnboardStatus(stateDir).providers.find((row) => row.id === profileId)?.routerSignInFailed).toBe(true);
      expect(isRereadingRouter("demorouter", baseNow)).toBe(true);

      // Initial list read fails with OLD_KEY while the account is marked signed out.
      await waitForProviderList("demorouter");
      expect(providerDiscoveryAuthFailure("demorouter")).toBe("refused");
      expect(getDiscoveredModels("demorouter")).toEqual([]);

      // Correcting the key in Vault fires refreshDiscoveryForVaultItem and refreshes the model list.
      const service = await getVaultService();
      await service.replaceItem(OPERATOR_CTX, router.id, {
        metadata: { kind: "api-key", title: "demorouter key", tags: [], aliases: [] },
        material: Buffer.from(NEW_KEY, "utf8"),
      });
      await waitForProviderDiscoveryInFlight(5_000);

      expect(providerDiscoveryAuthFailure("demorouter")).toBeUndefined();
      expect(getDiscoveredModels("demorouter").map((m) => m.id)).toEqual(["live-model-1"]);
      expect(checkOnboardStatus(stateDir).providers.find((row) => row.id === profileId)?.routerSignInFailed).toBe(true);
      expect(isRereadingRouter("demorouter", Date.now() + 11 * minute)).toBe(true);

      // Seed held usage windows and a 10m 401 hold while signed out, awaiting the scheduled refresh.
      const authA1: ProviderAuth = {
        provider: "anthropic",
        profileId,
        token: NEW_KEY,
        viaLabel: "DemoRouter",
        virtualAccount: {
          via: {
            adapter: "demorouter",
            connectionProfileId: "demorouter:default",
            prefix: "a1",
            ref: "a1.json",
            label: "DemoRouter",
          },
          connectionProviderId: "demorouter",
          baseUrl: "http://127.0.0.1:9999/v1",
          routerRoot: "http://127.0.0.1:9999",
          upstreamProvider: "anthropic",
          accountKind: "subscription",
        },
      };
      const okSnap = (usedPercent: number): ProviderUsageSnapshot => ({
        provider: "anthropic",
        displayName: "Claude",
        profileId,
        viaLabel: "DemoRouter",
        status: "active",
        windows: [{ label: "5h", usedPercent }],
      });
      await providerUsageOrchestrator.load({ auths: [authA1], now: baseNow, read: async () => okSnap(25) });
      const tFail = baseNow + 10 * minute;
      await providerUsageOrchestrator.load({
        auths: [authA1],
        now: tFail,
        awaitRefresh: true,
        read: async () => ({
          provider: "anthropic",
          displayName: "Claude",
          profileId,
          viaLabel: "DemoRouter",
          status: "needs-sign-in",
          windows: [],
          error: "Signed out",
          issue: {
            reason: "auth",
            severity: "error",
            title: "Signed out",
            message: "Sign in again.",
            action: "reconnect",
            actionLabel: "Sign in again",
            attention: true,
          },
          refreshIssue: {
            message: "Signed out",
            observedAt: tFail,
            retryAt: tFail + 10 * minute,
            issue: {
              reason: "auth",
              severity: "error",
              title: "Signed out",
              message: "Sign in again.",
              action: "reconnect",
              actionLabel: "Sign in again",
              attention: true,
            },
          },
        }),
      });
      expect(
        providerUsageOrchestrator.peekSnapshots(tFail + minute).find((s) => s.profileId === profileId)?.status,
      ).toBe("needs-sign-in");

      // Router sign-in clears the flag, drops the signed-out label & 401 hold, and stops the signed-out reread.
      events.length = 0;
      await syncAdapterAccounts({
        provider: "demorouter",
        agentDir: defaultAgentDir,
        adapter,
        snapshots: [
          {
            provider: "anthropic",
            accountKind: "subscription",
            ref: "a1.json",
            prefix: "a1",
            servedModels: ["live-model-1"],
            servedKinds: ["chat"],
            display: { email: "a1@example.test", plan: "max", status: "active" }, // pii-ok: fake
            label: "DemoRouter",
            observedAt: tFail + minute,
          },
        ],
        now: () => tFail + minute,
      });

      await vi.waitFor(() => expect(events).toContain("router.signInCleared"), { timeout: 5_000 });
      expect(
        checkOnboardStatus(stateDir).providers.find((row) => row.id === profileId)?.routerSignInFailed,
      ).toBeUndefined();
      expect(isRereadingRouter("demorouter", Date.now() + 11 * minute)).toBe(false);
      expect(
        providerUsageOrchestrator.peekSnapshots(tFail + minute).find((s) => s.profileId === profileId),
      ).toMatchObject({
        status: "active",
        refreshIssue: undefined,
        windows: [{ label: "5h", usedPercent: 25 }],
      });

      const reread = vi.fn(async () => okSnap(12));
      await providerUsageOrchestrator.load({ auths: [authA1], now: tFail + minute, awaitRefresh: true, read: reread });
      expect(reread).toHaveBeenCalledTimes(1);
    } finally {
      setCatalogChangedSink(null);
      providerUsageOrchestrator.reset();
      setRoutingDbPathForTests(null);
    }
  });
});
