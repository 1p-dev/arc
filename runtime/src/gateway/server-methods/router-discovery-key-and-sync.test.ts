/**
 * Real-data router discovery, pool-independent client-key resolution, and Sync recovery (T-1210):
 * 1. Synced router (`cliproxy`) with `:via:` accounts and a management key — both with `cliproxy:default` excluded
 *    from Default Pool (a synced install) and with `cliproxy:default` sitting in Default Pool (stopgap):
 *    discovery resolves the Vault client key, `/v1/models` receives it, Sync reads `/v0/management/auth-files`, and
 *    a newly added account (`d2@example.com`) appears.
 * 2. Router connected under a named pool (`g1`, T-1209-key-added-in-named-pool-discovery-keyless): `cliproxy:default`
 *    sits only in `g1` (never Default Pool), yet discovery resolves its Vault key and lists models with zero 401s.
 * 3. Client-key 401 followed by `routers.panel.sync`: client-key discovery stays in `authRefused` backoff (no spam),
 *    Sync still reads through the separate management key, syncs `d2@example.com`, clears any prior management
 *    hold on success, and `routers.panel.status` exposes `syncFailure: "client_key_refused"` (plain reason). When
 *    management sync itself fails, `routers.panel.sync` returns `read: "failed"` and `status.syncFailure` names why.
 * 4. Remove -> re-add -> Sync -> new account appears + pinned chat resolves and answers against the fake router.
 *
 * Citations: D-1207, `plans/account-pools-membership/plan.md` step 3, `T-1209-key-added-in-named-pool-discovery-keyless`.
 * Real Vault, real `providers.db`, real `routing.db`, real `auth-profiles.json`, real `cliproxy` adapter, and real
 * gateway RPC handlers; only the router HTTP side on 127.0.0.1 is fake.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cliproxyPlugin, { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { syncAdapterAccounts } from "../../agents/auth-profiles/adapter-sync.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { reconcileAccountPoolMembership } from "../../agents/auth-profiles/pool-members.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { evaluateAvailability } from "../../agents/availability/evaluate.js";
import { clearConfirmTokensForTest } from "../../agents/confirm/tokens.js";
import { resolveApiKeyForProvider } from "../../agents/model-auth.js";
import { resetModelCatalogCache } from "../../agents/model-catalog.js";
import { discoveredModelFromRaw, parseOpenAICompatModelEntry } from "../../agents/models-config.providers.discovery.js";
import { registerDiscoveredProviders } from "../../agents/pi-model-discovery.js";
import { clearDiscoveredModelMetadata } from "../../agents/providers/discovered-model-metadata.js";
import {
  getDiscoveredModels,
  providerDiscoveryAuthFailure,
  providerDiscoveryNeedsKey,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
  resolveStoredProviderApiKey,
  syncRouterProviderDiscoveryNow,
} from "../../agents/providers/discovery-cache.js";
import { resetRouterSyncFailuresForTests } from "../../agents/providers/router-sync-failure.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import {
  clearAdapterSnapshotsForTests,
  clearVirtualAccountAdaptersForTests,
  getVirtualAccountAdapter,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { writeAccountAddTarget } from "../../agents/routing/pool-membership.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches, primeRouterCatalog, resolveRoute } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { clearConfigCache, loadConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import { clearProviderRuntimeHookCache } from "../../plugins/provider-runtime.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { resetRouterManagementHoldsForTests, routerManagementHeldUntil } from "../router-panel/management-hold.js";
import { createRouterPanelRpcHandlers, type RouterPanelStatusResponse } from "../router-panel/rpc.js";
import { onboardHandlers } from "./onboard.js";
import { providerPlacesHandlers } from "./providers-places.js";
import { providersHandlers } from "./providers.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({ vaultService: null as VaultService | null }));

vi.mock("../../vault/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/runtime.js")>()),
  getVaultService: async () => {
    if (!mocks.vaultService) {
      throw new Error("vault service not initialized");
    }
    return mocks.vaultService;
  },
  createVaultSecretRefResolver:
    (context: VaultAuthorizationContext) => async (ref: { source: string; provider: string; id: string }) => {
      if (!mocks.vaultService) {
        throw new Error("vault service not initialized");
      }
      return (await mocks.vaultService.resolveForIntegration(context, ref.id)).toString("utf8");
    },
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => []),
}));
vi.mock("../../agents/providers/retarget/stores.js", () => ({
  liveRetargetStores: () => ({}),
}));
vi.mock("../../agents/providers/retarget/retarget.js", () => ({
  checkDisconnect: vi.fn(async () => ({ from: "", counts: {}, total: 0, references: [], unread: [], fingerprint: "" })),
  disconnectCountsLine: () => "",
  // The account check: nothing depends on the account in these tests.
  checkAccountDependents: vi.fn(async (_stores: unknown, ids: readonly string[]) => ({
    accounts: [...ids],
    counts: {},
    total: 0,
    references: [],
    unread: [],
    fingerprint: "",
  })),
  accountDependentsCountsLine: () => "",
  ACCOUNT_DEPENDENT_GROUPS: [],
}));
vi.mock("../../agents/auth-profiles/auth-config-patch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/auth-config-patch.js")>()),
  flushAuthCaches: vi.fn(),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
vi.mock("../../plugins/provider-runtime.runtime.js", () => ({
  resolveProviderDeviceSignInWithPlugin: vi.fn(async () => undefined),
  prepareProviderRuntimeAuth: vi.fn(async () => undefined),
  augmentModelCatalogWithProviderPlugins: vi.fn(async () => []),
}));
// The switched-off provider turn-on card reaches the plugin runtime for its notes; nothing here raises one.
vi.mock("../../plugins/runtime/index.js", () => ({ createPluginRuntime: vi.fn() }));
vi.mock("../../infra/provider-usage.load.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.load.js")>()),
  peekProviderUsageSnapshots: () => [],
}));
vi.mock("../../channels/plugins/index.js", () => ({
  listChannelPlugins: () => [],
}));
vi.mock("../../plugins/loader.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
  return {
    loadPlayerOnePlugins: () => createEmptyPluginRegistry(),
  };
});
vi.mock("../../agents/confirm/record.js", () => ({
  recordConfirmedCall: vi.fn(async () => {}),
}));
vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: async () => [
    ...getDiscoveredModels("cliproxy").map((model) => ({
      provider: "cliproxy",
      id: model.id,
      name: model.name ?? model.id,
      contextWindow: model.contextWindow ?? 200_000,
      input: model.input ?? ["text"],
    })),
    {
      provider: "anthropic",
      id: "claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      contextWindow: 200_000,
      input: ["text"],
    },
    {
      provider: "anthropic",
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      contextWindow: 200_000,
      input: ["text"],
    },
  ],
  resetModelCatalogCache: () => {},
}));

useBundledProviderPlugins([cliproxyPlugin]);

const CLIENT_KEY = "fixture-cliproxy-client-key"; // secret-scan-ok: inert fixture
const GOOD_MGMT_KEY = "fixture-cliproxy-mgmt-key"; // secret-scan-ok: inert fixture
const BAD_MGMT_KEY = "fixture-cliproxy-bad-mgmt-key"; // secret-scan-ok: inert fixture

const operatorCtx: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "operator",
  purpose: "router discovery key and sync test",
};

const operatorClient = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

type AuthFileFixture = {
  name: string;
  id: string;
  provider: string;
  email: string;
  prefix: string;
  models: Array<{ id: string; owned_by: string }>;
};

const ACCOUNT_A1: AuthFileFixture = {
  name: "claude-a1.json",
  id: "ref-a1",
  provider: "claude",
  email: "d1@example.com",
  prefix: "a1",
  models: [
    { id: "claude-haiku-5-5", owned_by: "anthropic" },
    { id: "claude-sonnet-5-5", owned_by: "anthropic" },
  ],
};

const ACCOUNT_D2: AuthFileFixture = {
  name: "claude-d2.json",
  id: "ref-d2",
  provider: "claude",
  email: "d2@example.com",
  prefix: "a2",
  models: [
    { id: "claude-haiku-5-5", owned_by: "anthropic" },
    { id: "claude-sonnet-5-5", owned_by: "anthropic" },
  ],
};

async function startFakeRouter() {
  const state = {
    expectedClientKey: CLIENT_KEY,
    expectedMgmtKey: GOOD_MGMT_KEY,
    mgmtMode: "ok" as "ok" | "refused" | "down",
    accounts: [ACCOUNT_A1] as AuthFileFixture[],
  };
  const hits: Array<{ path: string; auth: string; status: number }> = [];

  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const json = (status: number, body: unknown) => {
      hits.push({ path: url, auth: auth ? "bearer" : "none", status });
      res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(body));
    };

    if (url === "/v1/models") {
      if (auth !== `Bearer ${state.expectedClientKey}`) {
        json(401, { error: "unauthorized" });
        return;
      }
      json(200, {
        object: "list",
        data: [
          { id: "claude-haiku-5-5", owned_by: "anthropic" },
          { id: "claude-sonnet-5-5", owned_by: "anthropic" },
        ],
      });
      return;
    }

    if (url === "/v8/management/credentials" || url === "/v0/management/auth-files") {
      if (state.mgmtMode === "down") {
        json(503, { error: "service unavailable" });
        return;
      }
      if (state.mgmtMode === "refused" || auth !== `Bearer ${state.expectedMgmtKey}`) {
        json(401, { error: "invalid management key" });
        return;
      }
      json(200, {
        files: state.accounts.map((acct) => ({
          id: acct.id,
          auth_index: acct.id,
          name: acct.name,
          provider: acct.provider,
          type: acct.provider,
          email: acct.email,
          account: acct.email,
          label: acct.email,
          prefix: acct.prefix,
          status: "active",
          disabled: false,
          unavailable: false,
        })),
      });
      return;
    }

    if (url.startsWith("/v8/management/credentials/models") || url.startsWith("/v0/management/auth-files/models")) {
      if (state.mgmtMode === "refused" || auth !== `Bearer ${state.expectedMgmtKey}`) {
        json(401, { error: "invalid management key" });
        return;
      }
      const parsed = new URL(url, "http://127.0.0.1");
      const name = parsed.searchParams.get("name");
      const acct = state.accounts.find((entry) => entry.name === name);
      json(200, { models: acct?.models ?? [] });
      return;
    }

    if (url === "/v1/chat/completions") {
      if (auth !== `Bearer ${state.expectedClientKey}`) {
        json(401, { error: "unauthorized" });
        return;
      }
      json(200, {
        id: "chatcmpl-test",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "router-ok" }, finish_reason: "stop" }],
      });
      return;
    }

    json(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("expected TCP address");
  }
  return {
    root: `http://127.0.0.1:${addr.port}`,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    state,
    hits,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let root = "";
let agentDir = "";
let canonicalAuthDir = "";
let router: Awaited<ReturnType<typeof startFakeRouter>>;
let vaultStore: VaultStore;
let keyErrors: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_TEST_ROUTING_DB",
] as const;

async function captureVaultKey(title: string, secret: string): Promise<VaultRef> {
  const item = await mocks.vaultService!.createItem(operatorCtx, {
    metadata: {
      kind: "api-key",
      title,
      tags: [],
      aliases: [],
      provenance: { sourceType: "user-prompt", sourceId: `user-prompt:${title}`, consumers: ["main"] } as never,
    },
    material: Buffer.from(secret, "utf8"),
  });
  return { source: "vault", provider: "player-one", id: item.id };
}

function writeAuthStore(payload: Record<string, unknown>): void {
  const json = JSON.stringify({ version: 1, ...payload }, null, 2);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(canonicalAuthDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), json, "utf8");
  fs.writeFileSync(path.join(canonicalAuthDir, "auth-profiles.json"), json, "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

async function callProviders(method: "providers.connect" | "providers.confirmPlaces", params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = providersHandlers[method] ?? providerPlacesHandlers[method];
  await handler({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client: operatorClient,
    req: { type: "req", id: `req-${method}`, method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [
    boolean,
    Record<string, unknown> | undefined,
    { code?: string; message?: string } | undefined,
  ];
}

async function callOnboardRemove(params: Record<string, unknown>) {
  const respond = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client: operatorClient,
    req: { type: "req", id: "req-remove", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [
    boolean,
    Record<string, unknown> | undefined,
    { code?: string; message?: string; details?: Record<string, unknown> } | undefined,
  ];
}

function realDiscoverFns() {
  return {
    ollama: async () => [],
    openaiCompat: async ({
      baseUrl,
      apiKey,
      onFailure,
      onRawModels,
    }: {
      baseUrl: string;
      apiKey?: string;
      onFailure?: (failure: { kind: "auth" | "error"; status?: number; detail: string }) => void;
      onRawModels?: (raw: ReturnType<typeof parseOpenAICompatModelEntry>[]) => void;
    }) => {
      const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/models`, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      });
      if (!response.ok) {
        onFailure?.({ kind: "auth", status: response.status, detail: `HTTP ${response.status}` });
        return [];
      }
      const payload = (await response.json()) as { data?: unknown[] };
      const raw = (payload.data ?? [])
        .map((entry) => parseOpenAICompatModelEntry(entry))
        .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
      onRawModels?.(raw);
      return raw.map((entry) => discoveredModelFromRaw(entry));
    },
  };
}

function realResolveKeys(providerId: string) {
  return async () => {
    try {
      const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const apiKey = await resolveStoredProviderApiKey({
        provider: providerId,
        cfg: loadConfig(),
        store,
        agentDir,
      });
      return apiKey ? { [providerId]: { apiKey, profileId: `${providerId}:default` } } : {};
    } catch (error) {
      keyErrors.push(String(error));
      return {};
    }
  };
}

function createPanelHarness(getMgmtSecret: () => string) {
  const syncThroughRealAdapter = async (providerId: string) =>
    await syncRouterProviderDiscoveryNow(providerId, {
      discover: realDiscoverFns() as never,
      resolveApiKeys: realResolveKeys(providerId),
      syncAdapter: async (id) =>
        await syncAdapterAccounts({
          provider: id,
          agentDir,
          adapter: getVirtualAccountAdapter("cliproxy")!,
          getProvider: () => getProvider(id),
          resolveManagementKey: async () => ({
            ok: true,
            secret: getMgmtSecret(),
            routerRoot: router.root,
          }),
        }),
    });

  const handlers = createRouterPanelRpcHandlers({
    resolveRouterOrigin: () => undefined,
    getProvider: (id) => getProvider(id),
    validateVaultItem: async (id) => ({ ok: true, item: { id, name: "management key" } }),
    readAccounts: () => undefined,
    syncRouter: syncThroughRealAdapter,
  });

  return {
    async sync(instanceId = "cliproxy") {
      let payload: { ok: boolean; read: "ok" | "failed"; status: RouterPanelStatusResponse } | undefined;
      await handlers["routers.panel.sync"]({
        params: { instanceId },
        respond: (_ok: boolean, out?: typeof payload) => {
          payload = out;
        },
        client: operatorClient,
        context: {} as never,
        req: { type: "req", id: "req-sync", method: "routers.panel.sync" },
        isWebchatConnect: () => false,
      } as never);
      return payload!;
    },
    async status(instanceId = "cliproxy") {
      let payload: RouterPanelStatusResponse | undefined;
      await handlers["routers.panel.status"]({
        params: { instanceId },
        respond: (_ok: boolean, out?: RouterPanelStatusResponse) => {
          payload = out;
        },
        client: operatorClient,
        context: {} as never,
        req: { type: "req", id: "req-status", method: "routers.panel.status" },
        isWebchatConnect: () => false,
      } as never);
      return payload!;
    },
  };
}

beforeEach(async () => {
  setLoggerOverride({ level: "silent" });
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "router-discovery-key-sync-"));
  process.env.PLAYER_ONE_HOME = root;
  process.env.PLAYER_ONE_STATE_DIR = root;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, PLAYER_ONE_CONFIG_FILENAME);
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
  process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(root, "routing.db");
  recheckAuthSingleStoreEnabled();
  canonicalAuthDir = resolvePlayerOneCanonicalAuthDir();
  agentDir = canonicalAuthDir;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(root, PLAYER_ONE_CONFIG_FILENAME), JSON.stringify({}), "utf8");
  clearConfigCache();
  clearConfirmTokensForTest();
  clearPluginManifestRegistryCache();
  clearProviderRuntimeHookCache();
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(root, "providers.db"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));

  vaultStore = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 7) },
      protection: "memory",
    }),
  });
  mocks.vaultService = new VaultService({ store: vaultStore });
  await mocks.vaultService.initialize();
  router = await startFakeRouter();
  keyErrors = [];
  registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());

  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: [],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  });
  reconcileAccountPoolMembership({ stateDir: root });
});

afterEach(async () => {
  await refreshProviderDiscovery().catch(() => {});
  resetDiscoveryCacheForTests();
  resetRouterManagementHoldsForTests();
  resetRouterSyncFailuresForTests();
  await getVirtualAccountAdapter("cliproxy")?.onDisconnect?.({
    connectionProfileId: "cliproxy:default",
    providerId: "cliproxy",
    baseUrl: router.baseUrl,
  });
  clearVirtualAccountAdaptersForTests();
  clearAdapterSnapshotsForTests();
  clearDiscoveredModelMetadata("cliproxy");
  resetModelCatalogCache();
  flushRouterCaches();
  await router.close();
  mocks.vaultService = null;
  vaultStore.close();
  clearRuntimeAuthProfileStoreSnapshots();
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  recheckAuthSingleStoreEnabled();
  clearConfigCache();
  resetLogger();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("router discovery client-key resolution and Sync recovery (T-1210)", () => {
  it.each([
    { label: "cliproxy:default excluded from Default Pool", defaultOrder: ["anthropic:via:cliproxy:a1"] },
    {
      label: "cliproxy:default present in Default Pool (stopgap state)",
      defaultOrder: ["anthropic:via:cliproxy:a1", "cliproxy:default"],
    },
  ])(
    "synced router with management key: discovery sends client key and Sync adds d2@example.com ($label)",
    async ({ defaultOrder }) => {
      const clientRef = await captureVaultKey("cliproxy client key", CLIENT_KEY);
      const mgmtRef = await captureVaultKey("cliproxy management key", GOOD_MGMT_KEY);

      // Connect through the real handler so Vault grants provider:cliproxy access to the client key.
      const [connectOk] = await callProviders("providers.connect", {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
        credentialRef: clientRef,
        projectId: "project-a",
        requestedBy: "main",
        holdBillingUses: true,
      });
      expect(connectOk).toBe(true);
      await refreshProviderDiscovery().catch(() => {});
      const connectedRecord = getProvider("cliproxy")!;
      upsertProvider(
        {
          id: connectedRecord.id,
          type: connectedRecord.type,
          baseUrl: connectedRecord.baseUrl,
          api: connectedRecord.api,
          enabled: connectedRecord.enabled,
          discovery: connectedRecord.discovery,
          meta: { ...connectedRecord.meta, routerPanel: { managementKeyVaultItemId: mgmtRef.id } },
        },
        "operator",
      );
      const connectedStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const linkedClientProfile = connectedStore.profiles["cliproxy:default"];
      expect(linkedClientProfile).toBeDefined();
      writeAuthStore({
        profiles: {
          "cliproxy:default": linkedClientProfile,
          "anthropic:via:cliproxy:a1": {
            type: "api_key",
            provider: "anthropic",
            keyRef: linkedClientProfile && "keyRef" in linkedClientProfile ? linkedClientProfile.keyRef : clientRef,
            accountKind: "subscription",
            servedModels: ["claude-haiku-5-5", "claude-sonnet-5-5"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "ref-a1",
              label: "d1 · via CLIProxyAPI",
            },
          },
        },
        accountPlace: {
          "cliproxy:default": "not_routable",
          "anthropic:via:cliproxy:a1": "routable",
        },
      });
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Default Pool",
        isDefault: true,
        accountOrder: defaultOrder,
        strategy: { kind: "inherit" },
      });

      // Add d2@example.com on the fake router, then trigger discovery + Sync.
      router.state.accounts = [ACCOUNT_A1, ACCOUNT_D2];
      const panel = createPanelHarness(() => GOOD_MGMT_KEY);
      const synced = await panel.sync("cliproxy");

      expect(keyErrors).toEqual([]);
      expect(synced.read).toBe("ok");
      expect(synced.status.syncFailure).toBeUndefined();
      expect(providerDiscoveryNeedsKey("cliproxy")).toBe(false);
      expect(providerDiscoveryAuthFailure("cliproxy")).toBeUndefined();
      expect(router.hits.filter((hit) => hit.path === "/v1/models")).toEqual([
        { path: "/v1/models", auth: "bearer", status: 200 },
      ]);
      expect(router.hits.some((hit) => hit.path === "/v8/management/credentials" && hit.status === 200)).toBe(true);
      expect(getDiscoveredModels("cliproxy").map((m) => m.id)).toContain("claude-haiku-5-5");

      const updatedStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const addedProfile = updatedStore.profiles["anthropic:via:cliproxy:a2"];
      expect(addedProfile).toBeDefined();
      expect(addedProfile && isVirtualAccountCredential(addedProfile) ? addedProfile.via.ref : undefined).toBe(
        "ref-d2",
      );
      expect(addedProfile && isVirtualAccountCredential(addedProfile) ? addedProfile.via.prefix : undefined).toBe("a2");
      expect(
        addedProfile && isVirtualAccountCredential(addedProfile) ? addedProfile.servedModels : undefined,
      ).toContain("claude-haiku-5-5");
    },
  );

  it("router connected under a named pool (g1) resolves its Vault key for discovery with zero 401s (T-1209)", async () => {
    writeAccountAddTarget("g1", Date.now(), "cliproxy");
    const clientRef = await captureVaultKey("cliproxy g1 client key", CLIENT_KEY);
    const [ok] = await callProviders("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: clientRef,
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
    });
    expect(ok).toBe(true);

    // Confirm cliproxy:default joined g1 and is NOT in Default Pool.
    expect(readAccountPool("g1")?.accountOrder).toContain("cliproxy:default");
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).not.toContain("cliproxy:default");

    // Let vitest-inert connect refresh settle, then run real discovery.
    await refreshProviderDiscovery().catch(() => {});
    await refreshProviderDiscovery({
      discover: realDiscoverFns() as never,
      resolveApiKeys: realResolveKeys("cliproxy"), // secret-scan-ok: callback returning test vault fixture key
    });

    expect(keyErrors).toEqual([]);
    expect(router.hits.filter((hit) => hit.path === "/v1/models")).toEqual([
      { path: "/v1/models", auth: "bearer", status: 200 },
    ]);
    expect(providerDiscoveryNeedsKey("cliproxy")).toBe(false);
    expect(getDiscoveredModels("cliproxy").map((m) => m.id)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
  });

  it("client-key 401 followed by Sync still reads through management key, clears stale hold, and shows plain reason", async () => {
    const clientRef = await captureVaultKey("cliproxy wrong client key", "wrong-client-key");
    const mgmtRef = await captureVaultKey("cliproxy management key", GOOD_MGMT_KEY);

    const [connectOk] = await callProviders("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: clientRef,
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
    });
    expect(connectOk).toBe(true);
    await refreshProviderDiscovery().catch(() => {});
    const connectedRecord = getProvider("cliproxy")!;
    upsertProvider(
      {
        id: connectedRecord.id,
        type: connectedRecord.type,
        baseUrl: connectedRecord.baseUrl,
        api: connectedRecord.api,
        enabled: connectedRecord.enabled,
        discovery: connectedRecord.discovery,
        meta: { ...connectedRecord.meta, routerPanel: { managementKeyVaultItemId: mgmtRef.id } },
      },
      "operator",
    );
    const connectedStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const linkedClientProfile = connectedStore.profiles["cliproxy:default"];
    expect(linkedClientProfile).toBeDefined();
    writeAuthStore({
      profiles: {
        "cliproxy:default": linkedClientProfile,
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: linkedClientProfile && "keyRef" in linkedClientProfile ? linkedClientProfile.keyRef : clientRef,
          accountKind: "subscription",
          servedModels: ["claude-haiku-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "ref-a1",
            label: "d1 · via CLIProxyAPI",
          },
        },
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });

    // 1. Seed a client-key 401 into discovery backoff (using current wall clock so Sync runs inside the backoff window).
    await refreshProviderDiscovery({
      discover: realDiscoverFns() as never,
      resolveApiKeys: realResolveKeys("cliproxy"), // secret-scan-ok: callback returning test vault fixture key
      now: Date.now(),
    });
    expect(providerDiscoveryAuthFailure("cliproxy")).toBe("refused");
    const modelHitsBeforeSync = router.hits.filter((h) => h.path === "/v1/models").length;
    expect(modelHitsBeforeSync).toBe(1);

    // 2. Seed a prior 24 h hold on an old refused management key through the real sync path so the connection copy
    //    `adapter.managementHold("cliproxy:default")` is also set.
    const badPanel = createPanelHarness(() => BAD_MGMT_KEY);
    const badSync = await badPanel.sync("cliproxy");
    expect(badSync.read).toBe("failed");
    expect(badSync.status.syncFailure).toBe("key_refused");
    expect(routerManagementHeldUntil("cliproxy", BAD_MGMT_KEY)).toBeDefined();
    expect(getVirtualAccountAdapter("cliproxy")?.managementHold?.("cliproxy:default")).toBeDefined();

    // 2b. A second Sync with the same refused management key sends zero new /v8/management/* hits (24 h hold holds
    //     on the new forced path too, P2-2).
    const mgmtHitsAfterFirstRefusal = router.hits.filter((h) => h.path.startsWith("/v8/management/")).length;
    const heldAgain = await badPanel.sync("cliproxy");
    expect(heldAgain.read).toBe("failed");
    expect(heldAgain.status.syncFailure).toBe("key_refused");
    expect(router.hits.filter((h) => h.path.startsWith("/v8/management/"))).toHaveLength(mgmtHitsAfterFirstRefusal);

    // 3. Add d2@example.com on the router and run Sync with the working management key.
    router.state.accounts = [ACCOUNT_A1, ACCOUNT_D2];
    const panel = createPanelHarness(() => GOOD_MGMT_KEY);
    const synced = await panel.sync("cliproxy");

    // Management read ran and synced d2, /v1/models was NOT spammed while backed off, the connection hold copy
    // cleared on success while BAD_MGMT_KEY's own 24 h hold stayed intact (P2-1), and status explains the client-key 401.
    expect(synced.read).toBe("ok");
    expect(router.hits.filter((h) => h.path === "/v1/models")).toHaveLength(modelHitsBeforeSync);
    expect(router.hits.some((h) => h.path === "/v8/management/credentials" && h.status === 200)).toBe(true);
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles["anthropic:via:cliproxy:a2"],
    ).toBeDefined();
    expect(routerManagementHeldUntil("cliproxy", BAD_MGMT_KEY)).toBeDefined();
    expect(getVirtualAccountAdapter("cliproxy")?.managementHold?.("cliproxy:default")).toBeUndefined();
    expect(synced.status.syncFailure).toBe("client_key_refused");
    expect((await panel.status("cliproxy")).syncFailure).toBe("client_key_refused");

    // 4. When management itself fails (e.g. management key refused), Sync returns read: "failed" with a plain reason.
    router.state.mgmtMode = "refused";
    const failedPanel = createPanelHarness(() => GOOD_MGMT_KEY);
    const failedSync = await failedPanel.sync("cliproxy");
    expect(failedSync.read).toBe("failed");
    expect(failedSync.status.syncFailure).toBe("key_refused");
  });

  it("remove -> re-add -> Sync -> new account appears and pinned chat answers through the fake router", async () => {
    const oldClientRef = await captureVaultKey("cliproxy old key", CLIENT_KEY);
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: router.baseUrl,
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAuthStore({
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: oldClientRef },
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: oldClientRef,
          accountKind: "subscription",
          servedModels: ["claude-haiku-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "ref-a1",
            label: "d1 · via CLIProxyAPI",
          },
        },
      },
      accountPlace: {
        "cliproxy:default": "not_routable",
        "anthropic:via:cliproxy:a1": "routable",
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });

    // 1. Remove router with exact confirm.
    const [removedOk] = await callOnboardRemove({
      profileId: "cliproxy:default",
      removeDerivedCount: 1,
      confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID],
    });
    expect(removedOk).toBe(true);
    expect(getProvider("cliproxy")).toBeUndefined();

    // 2. Re-add router via providers.connect + link management key + Allow.
    const newClientRef = await captureVaultKey("cliproxy readded key", CLIENT_KEY);
    const newMgmtRef = await captureVaultKey("cliproxy readded mgmt key", GOOD_MGMT_KEY);
    const [connectOk] = await callProviders("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: newClientRef,
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
    });
    expect(connectOk).toBe(true);
    const currentRecord = getProvider("cliproxy")!;
    upsertProvider(
      {
        id: currentRecord.id,
        type: currentRecord.type,
        baseUrl: currentRecord.baseUrl,
        api: currentRecord.api,
        enabled: currentRecord.enabled,
        discovery: currentRecord.discovery,
        meta: { ...currentRecord.meta, routerPanel: { managementKeyVaultItemId: newMgmtRef.id } },
      },
      "operator",
    );
    const [confirmOk] = await callProviders("providers.confirmPlaces", {
      profileId: "cliproxy:default",
      places: [{ kind: "chat", place: "routable" }],
    });
    expect(confirmOk).toBe(true);

    // 3. Sync discovers models + syncs both a1 and newly added d2@example.com.
    router.state.accounts = [ACCOUNT_A1, ACCOUNT_D2];
    await refreshProviderDiscovery().catch(() => {});
    const panel = createPanelHarness(() => GOOD_MGMT_KEY);
    const synced = await panel.sync("cliproxy");
    expect(synced.read).toBe("ok");
    expect(synced.status.syncFailure).toBeUndefined();

    const storeAfterSync = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(storeAfterSync.profiles["anthropic:via:cliproxy:a2"]).toBeDefined();

    // Multi-pool install (Default + G1, T-1215): unclaimed newly synced router accounts stay unrouted until placed.
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).not.toContain("anthropic:via:cliproxy:a1");
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).not.toContain("anthropic:via:cliproxy:a2");

    // Place the newly synced accounts into Default Pool (as the operator choosing their pool) and allow them for chat.
    const defaultPool = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: defaultPool?.name ?? "Default Pool",
      isDefault: true,
      accountOrder: [...(defaultPool?.accountOrder ?? []), "anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: defaultPool?.strategy ?? { kind: "inherit" },
    });

    // Allow the newly synced router accounts for automatic chat (matching pressing Allow on the card).
    for (const id of ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"]) {
      const [allowViaOk] = await callProviders("providers.confirmPlaces", {
        profileId: id,
        places: [{ kind: "chat", place: "routable" }],
      });
      expect(allowViaOk).toBe(true);
    }

    // 4. Pinned chat on anthropic/claude-haiku-5-5 resolves onto a synced via account and answers via fake router.
    const storeAllowed = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    writeRoutingTable({ default: { models: ["anthropic/claude-haiku-5-5"] } });
    registerDiscoveredProviders({ registerProvider: () => {} });
    flushRouterCaches();
    const cfg = loadConfig();
    await primeRouterCatalog(cfg);
    const route = resolveRoute({ cfg, context: {} });
    expect(route.primary).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });

    const avail = evaluateAvailability({
      kind: "chat",
      modelRef: { provider: "anthropic", model: "claude-haiku-5-5" },
      caller: "operator",
    });
    expect(avail.enabled).toBe(true);
    const servingProfile = avail.readyProfiles.find((id) => /^anthropic:via:cliproxy:a[12]$/.test(id));
    expect(servingProfile).toBeDefined();

    const apiKey = await resolveApiKeyForProvider({
      provider: "anthropic",
      cfg,
      store: storeAllowed,
      agentDir,
      profileId: servingProfile,
    });
    expect(apiKey.apiKey).toBe(CLIENT_KEY);

    const chatRes = await fetch(`${router.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${apiKey.apiKey}`,
      },
      body: JSON.stringify({ model: "a2/claude-haiku-5-5", messages: [{ role: "user", content: "ping" }] }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }> };
    expect(chatJson.choices[0]?.message?.content).toBe("router-ok");
  });
});
