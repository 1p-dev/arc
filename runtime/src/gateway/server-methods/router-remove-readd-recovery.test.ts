/**
 * Acme Family remove-and-readd recovery (T-1210):
 * 1. Synced router (`cliproxy`) with `:via:` accounts, stale `migrated_model_refs`,
 *    Default route pointing at upstream `anthropic/*` + `openai-codex/*`, and a stale
 *    credential-less `openai-codex:<oauth>` row in `1p.json` `auth.profiles`.
 * 2. Remove `cliproxy` via `onboard.auth.remove` with exact confirm (`removeDerivedCount`
 *    + `confirmConfigEntries`), keeping #1167's `1p.json` cleanup intact.
 * 3. Re-add `cliproxy` client-key-only (no management key) via `providers.connect` and
 *    press Use automatically (`providers.confirmPlaces`).
 * 4. Verify:
 *    - A chat pinned to `cliproxy/claude-haiku-5-5` or `cliproxy/gpt-6.2-astra` is NOT
 *      redirected onto a dead `@…:via:cliproxy:*` profile and answers via `cliproxy:default`.
 *    - A pre-existing chat already persisted on a dead `@anthropic:via:cliproxy:a1` profile
 *      lazily repins to the active `cliproxy/*` route rather than staying stranded.
 *    - An unpinned chat drops both `anthropic/*` and the ghost `1p.json` `openai-codex/*`
 *      as `provider_not_connected` and falls through cleanly to `cliproxy/*` on `cliproxy:default`.
 * 5. Plain first connect (client-key-only, no prior removal) stays unchanged.
 *
 * Citations: `plans/router-accounts/plan.md` (§1–§2: sessions pin models, never accounts),
 * `decisions/D-1201-a-pin-to-an-account-holds.md` ("a pick or pin is never a dead end").
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { evaluateAvailability } from "../../agents/availability/evaluate.js";
import { clearConfirmTokensForTest } from "../../agents/confirm/tokens.js";
import { resolveApiKeyForProvider } from "../../agents/model-auth.js";
import { resetModelCatalogCache } from "../../agents/model-catalog.js";
import { discoveredModelFromRaw, parseOpenAICompatModelEntry } from "../../agents/models-config.providers.discovery.js";
import { registerDiscoveredProviders } from "../../agents/pi-model-discovery.js";
import { clearDiscoveredModelMetadata } from "../../agents/providers/discovered-model-metadata.js";
import {
  getDiscoveredModels,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
} from "../../agents/providers/discovery-cache.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { writeMigratedModelRefs, writeMigratedProfiles } from "../../agents/routing/migration-redirects.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import {
  flushRouterCaches,
  primeRouterCatalog,
  resolveProviderConnectivity,
  resolveRoute,
} from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { clearConfigCache, loadConfig, type PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import { clearProviderRuntimeHookCache } from "../../plugins/provider-runtime.js";
import { settleOffPathEntryWrites } from "../../sessions/off-path-entry-writes.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({
  vaultService: null as VaultService | null,
}));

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
  // The account check (D-1221): nothing depends on the account in these tests.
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
vi.mock("../../plugins/provider-runtime.runtime.js", () => ({
  resolveProviderDeviceSignInWithPlugin: vi.fn(async () => undefined),
  augmentModelCatalogWithProviderPlugins: vi.fn(async () => []),
}));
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
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      contextWindow: 200_000,
      input: ["text"],
    },
    {
      provider: "openai-codex",
      id: "gpt-6-sol",
      name: "GPT-6 Sol",
      contextWindow: 200_000,
      input: ["text"],
    },
  ],
}));

const { onboardHandlers } = await import("./onboard.js");
const { providerPlacesHandlers } = await import("./providers-places.js");
const { providersHandlers } = await import("./providers.js");

const ENV_KEYS = [
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_AGENT_DIR",
] as const;

const operatorCtx: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "router remove readd recovery test",
};

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

type FakeRouter = {
  baseUrl: string;
  chatCalls: Array<{ path: string; model?: string; auth: string }>;
  close: () => Promise<void>;
};

async function startFakeCliProxyRouter(expectedKey: string): Promise<FakeRouter> {
  const chatCalls: Array<{ path: string; model?: string; auth: string }> = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const apiKeyHeader = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
    const authorized = auth === `Bearer ${expectedKey}` || apiKeyHeader === expectedKey;

    if (req.method === "GET" && url === "/v1/models") {
      if (!authorized) {
        res.writeHead(401, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: { message: "unauthorized" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "claude-sonnet-5-5", owned_by: "anthropic" },
            { id: "claude-haiku-5-5", owned_by: "anthropic" },
            { id: "gpt-6.2-astra", owned_by: "openai" },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/messages")) {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (!authorized) {
          res.writeHead(401, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ error: { message: "unauthorized" } }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string };
        chatCalls.push({ path: url, model: body.model, auth: auth || apiKeyHeader });
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ ok: true, model: body.model, reply: "Ok" }));
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind fake router");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    chatCalls,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("CLIProxyAPI remove and client-key-only re-add recovery (T-1210)", () => {
  let stateDir = "";
  let mainAgentDir = "";
  let configPath = "";
  let vaultStore: VaultStore | null = null;
  let vaultService: VaultService | null = null;
  let fakeRouter: FakeRouter | null = null;
  const savedEnv: Record<string, string | undefined> = {};
  const clientKey = "fixture-cliproxy-client-key"; // secret-scan-ok

  function writeRawConfig(cfg: PlayerOneConfig): void {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    clearConfigCache();
  }

  function writeAuthStore(store: AuthProfileStore): void {
    const authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  async function callOnboard(method: string, params: Record<string, unknown>) {
    const respond = vi.fn();
    await onboardHandlers[method]({
      params,
      respond: respond as never,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "req-onboard", method },
      isWebchatConnect: () => false,
    });
    return respond.mock.calls[0] as [boolean, unknown?, { code?: string; message?: string; details?: unknown }?];
  }

  async function callProviders(method: string, params: Record<string, unknown>) {
    const respond = vi.fn();
    const handler = providersHandlers[method] ?? providerPlacesHandlers[method];
    await handler({
      params,
      respond: respond as never,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "req-providers", method },
      isWebchatConnect: () => false,
    });
    return respond.mock.calls[0] as [boolean, unknown?, { code?: string; message?: string; details?: unknown }?];
  }

  async function discoverFakeRouter(apiKey: string): Promise<void> {
    await refreshProviderDiscovery({
      resolveApiKeys: () => ({ cliproxy: { apiKey, profileId: "cliproxy:default" } }),
      discover: {
        ollama: async () => [],
        openaiCompat: async ({ baseUrl, apiKey: key, onRawModels }) => {
          const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/models`, {
            headers: key ? { Authorization: `Bearer ${key}` } : undefined,
          });
          const payload = (await response.json()) as { data?: unknown[] };
          const raw = (payload.data ?? [])
            .map((entry) => parseOpenAICompatModelEntry(entry))
            .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
          onRawModels?.(raw);
          return raw.map((entry) => discoveredModelFromRaw(entry));
        },
      },
    });
    // Mirror ModelRegistry refresh (`pi-model-discovery.ts`): populates `discovered-model-metadata`
    // (canonicalRef mappings used by `discoveredRowsServingCanonical`).
    registerDiscoveredProviders({ registerProvider: () => {} });
  }

  async function captureVaultKey(title: string, value: string): Promise<{ id: string; ref: VaultRef }> {
    const item = await vaultService!.createItem(operatorCtx, {
      metadata: {
        kind: "api-key",
        title,
        tags: [],
        aliases: [],
        provenance: {
          sourceType: "user-prompt",
          sourceId: `user-prompt:${title}`,
          consumers: ["main"],
        } as never,
      },
      material: Buffer.from(value, "utf8"),
    });
    return {
      id: item.id,
      ref: { source: "vault", provider: "player-one", id: item.id },
    };
  }

  beforeEach(async () => {
    setLoggerOverride({ level: "silent" });
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1210-router-remove-readd-"));
    mainAgentDir = path.join(stateDir, "agents", "main", "agent");
    configPath = path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME);

    process.env.PLAYER_ONE_HOME = stateDir;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    process.env.PLAYER_ONE_AGENT_DIR = mainAgentDir;
    recheckAuthSingleStoreEnabled();

    writeRawConfig({});
    closeProvidersStore();
    closeRoutingStore();
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    resetDiscoveryCacheForTests();
    clearDiscoveredModelMetadata();
    resetModelCatalogCache();
    clearConfirmTokensForTest();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();

    vaultStore = new VaultStore({
      dbPath: path.join(stateDir, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    vaultService = new VaultService({ store: vaultStore });
    await vaultService.initialize();
    mocks.vaultService = vaultService;

    fakeRouter = await startFakeCliProxyRouter(clientKey);
  });

  afterEach(async () => {
    await settleOffPathEntryWrites();
    if (fakeRouter) {
      await fakeRouter.close();
      fakeRouter = null;
    }
    mocks.vaultService = null;
    vaultService = null;
    vaultStore?.close();
    vaultStore = null;
    closeProvidersStore();
    closeRoutingStore();
    setProvidersDbPathForTests(null);
    setRoutingDbPathForTests(null);
    resetDiscoveryCacheForTests();
    clearDiscoveredModelMetadata();
    resetModelCatalogCache();
    clearConfirmTokensForTest();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    clearRuntimeAuthProfileStoreSnapshots();
    clearConfigCache();
    flushRouterCaches();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    recheckAuthSingleStoreEnabled();
    setLoggerOverride(null);
    resetLogger();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("Acme Family sequence: synced via accounts -> remove with confirm -> client-key-only re-add -> pinned and unpinned chats both answer", async () => {
    const router = fakeRouter!;
    const keyRef = { source: "vault" as const, provider: "player-one" as const, id: "item-old-cliproxy" };

    // 1. Seed pre-remove Acme Family state: synced :via: accounts, stale migrated_model_refs,
    //    Default route naming upstream anthropic/openai-codex, and a stale credential-less
    //    openai-codex oauth registration in 1p.json.
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: `${router.baseUrl}/v1`,
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
    writeRawConfig({
      models: {
        providers: {
          cliproxy: { baseUrl: `${router.baseUrl}/v1`, models: [] },
        },
      },
      auth: {
        profiles: {
          "cliproxy:default": { provider: "cliproxy", mode: "api_key" },
          "anthropic:via:cliproxy:a1": { provider: "anthropic", mode: "api_key" },
          "openai-codex:via:cliproxy:a6": { provider: "openai-codex", mode: "api_key" },
          // Credential-less ghost left in 1p.json (no matching entry in auth-profiles.json).
          "openai-codex:oauth-stale": { provider: "openai-codex", mode: "oauth" },
        },
      },
    } as unknown as PlayerOneConfig);
    writeAuthStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef },
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          keyRef,
          accountKind: "subscription",
          servedModels: ["claude-haiku-5-5", "claude-sonnet-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "d1",
            label: "d1 · via CLIProxyAPI",
          },
        },
        "openai-codex:via:cliproxy:a6": {
          type: "api_key",
          provider: "openai-codex",
          keyRef,
          accountKind: "subscription",
          servedModels: ["gpt-6-sol", "gpt-6.2-astra"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "plus",
            label: "plus · via CLIProxyAPI",
          },
        },
      },
      accountPlace: {
        "cliproxy:default": "not_routable",
        "anthropic:via:cliproxy:a1": "routable",
        "openai-codex:via:cliproxy:a6": "routable",
      },
    });
    writeRoutingTable({
      default: { models: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6-sol"] },
    });
    writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "openai-codex:via:cliproxy:a6"],
      strategy: { kind: "auto", models: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6-sol"] },
    });
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "cliproxy:a6": "openai-codex:via:cliproxy:a6",
    });
    writeMigratedModelRefs({
      "cliproxy/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/claude-sonnet-5-5": "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/gpt-6.2-astra": "openai-codex/gpt-6.2-astra@openai-codex:via:cliproxy:a6",
    });

    // 2. Remove CLIProxyAPI with exact confirm (Frank's Accounts -> Remove path).
    const [okProbe, , errProbe] = await callOnboard("onboard.auth.remove", {
      profileId: "cliproxy:default",
      removeDerivedCount: 2,
      confirmPoolIds: ["default"],
    });
    expect(okProbe).toBe(false);
    expect(errProbe?.code).toBe("config_entries_remove_confirm");
    const configEntries = (errProbe?.details as { configEntries?: string[] })?.configEntries ?? [];
    expect(configEntries.length).toBeGreaterThan(0);

    const [okRemove] = await callOnboard("onboard.auth.remove", {
      profileId: "cliproxy:default",
      removeDerivedCount: 2,
      confirmPoolIds: ["default"],
      confirmConfigEntries: configEntries,
    });
    expect(okRemove).toBe(true);
    expect(getProvider("cliproxy")).toBeUndefined();

    // Confirm the stale 1p.json openai-codex:oauth-stale row survived removal (Acme Family shape).
    const cfgAfterRemove = loadConfig();
    expect(cfgAfterRemove.auth?.profiles?.["openai-codex:oauth-stale"]).toBeDefined();
    expect(cfgAfterRemove.auth?.profiles?.["cliproxy:default"]).toBeUndefined();

    // 3. Re-add CLIProxyAPI with client key only (no management key) + Use automatically.
    const captured = await captureVaultKey("cliproxy-readd-key", clientKey);
    const [connectOk, connectPayload] = await callProviders("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: captured.ref,
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
    });
    expect(connectOk).toBe(true);
    expect(connectPayload).toMatchObject({ ok: true, profileId: "cliproxy:default", provider: "cliproxy" });

    const [confirmOk] = await callProviders("providers.confirmPlaces", {
      profileId: "cliproxy:default",
      places: [{ kind: "chat", place: "routable" }],
    });
    expect(confirmOk).toBe(true);

    // Discovery + router catalogue prime (real /v1/models against fake router).
    await discoverFakeRouter(clientKey);
    expect(getDiscoveredModels("cliproxy").map((m) => m.id)).toEqual([
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "gpt-6.2-astra",
    ]);
    flushRouterCaches();
    const cfgAfterReadd = loadConfig();
    await primeRouterCatalog(cfgAfterReadd);

    // 4a. Pinned Claude chat (`cliproxy/claude-haiku-5-5`): must NOT redirect to dead `@a1`.
    const pinnedClaude: SessionEntry = {
      sessionId: "sess-claude-pin",
      updatedAt: Date.now(),
      providerOverride: "cliproxy",
      modelOverride: "claude-haiku-5-5",
    };
    const claudeReconciled = reconcileSessionModelPinDetailed({ entry: pinnedClaude, cfg: cfgAfterReadd });
    expect(claudeReconciled.migrated).toBe(false);
    expect(claudeReconciled.repinned).toBe(false);
    expect(pinnedClaude.providerOverride).toBe("cliproxy");
    expect(pinnedClaude.modelOverride).toBe("claude-haiku-5-5");

    const claudeAvail = evaluateAvailability({
      kind: "chat",
      modelRef: { provider: "cliproxy", model: "claude-haiku-5-5" },
      caller: "operator",
    });
    expect(claudeAvail.enabled).toBe(true);
    expect(claudeAvail.readyProfiles).toEqual(["cliproxy:default"]);

    // 4b. Pinned GPT chat (`cliproxy/gpt-6.2-astra`): must NOT redirect to dead `@a6`.
    const pinnedGpt: SessionEntry = {
      sessionId: "sess-gpt-pin",
      updatedAt: Date.now(),
      providerOverride: "cliproxy",
      modelOverride: "gpt-6.2-astra",
    };
    const gptReconciled = reconcileSessionModelPinDetailed({ entry: pinnedGpt, cfg: cfgAfterReadd });
    expect(gptReconciled.migrated).toBe(false);
    expect(gptReconciled.repinned).toBe(false);
    expect(pinnedGpt.providerOverride).toBe("cliproxy");
    expect(pinnedGpt.modelOverride).toBe("gpt-6.2-astra");

    // 4c. Pre-existing chat already persisted on removed `@anthropic:via:cliproxy:a1` lazily repins
    //     to `cliproxy/claude-haiku-5-5` (keeping the pinned model on the re-added router, D-1201).
    const preExistingDeadVia: SessionEntry = {
      sessionId: "sess-pre-existing-via",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-haiku-5-5@anthropic:via:cliproxy:a1",
    };
    const preExistingReconciled = reconcileSessionModelPinDetailed({ entry: preExistingDeadVia, cfg: cfgAfterReadd });
    expect(preExistingReconciled.repinned).toBe(true);
    expect(preExistingDeadVia.providerOverride).toBe("cliproxy");
    expect(preExistingDeadVia.modelOverride).toBe("claude-haiku-5-5");
    expect(preExistingDeadVia.repinNotice?.oldModel).toBe("anthropic/claude-haiku-5-5");
    expect(preExistingDeadVia.repinNotice?.newModel).toBe("cliproxy/claude-haiku-5-5");

    // 4d. Unpinned chat (Default route): ghost `openai-codex:oauth-stale` in 1p.json is
    //     `provider_not_connected`, so routing falls through cleanly to `cliproxy/*`.
    expect(resolveProviderConnectivity(cfgAfterReadd).ids).toEqual(["cliproxy"]);
    const defaultRoute = resolveRoute({ cfg: cfgAfterReadd, context: {} });
    expect(defaultRoute.source).toBe("platform");
    expect(defaultRoute.primary?.provider).toBe("cliproxy");
    expect(defaultRoute.dropped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: "anthropic/claude-sonnet-5-5", reason: "provider_not_connected" }),
        expect.objectContaining({ ref: "openai-codex/gpt-6-sol", reason: "provider_not_connected" }),
      ]),
    );

    // 4e. Confirm the resolved client key reaches the fake router for both pinned and default models.
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const resolvedAuth = await resolveApiKeyForProvider({
      provider: "cliproxy",
      cfg: cfgAfterReadd,
      store,
      profileId: "cliproxy:default",
    });
    expect(resolvedAuth.apiKey).toBe(clientKey);
    for (const model of [pinnedClaude.modelOverride!, pinnedGpt.modelOverride!, defaultRoute.primary!.model]) {
      const resp = await fetch(`${router.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${resolvedAuth.apiKey}`,
        },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
      });
      expect(resp.status).toBe(200);
    }
    expect(router.chatCalls.map((c) => c.model)).toEqual([
      "claude-haiku-5-5",
      "gpt-6.2-astra",
      defaultRoute.primary!.model,
    ]);
  });

  it("plain first connect (client-key-only, no prior removal) routes and answers unchanged", async () => {
    const router = fakeRouter!;
    const captured = await captureVaultKey("cliproxy-first-connect-key", clientKey);
    const [connectOk] = await callProviders("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: captured.ref,
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
    });
    expect(connectOk).toBe(true);

    const [confirmOk] = await callProviders("providers.confirmPlaces", {
      profileId: "cliproxy:default",
      places: [{ kind: "chat", place: "routable" }],
    });
    expect(confirmOk).toBe(true);

    await discoverFakeRouter(clientKey);
    flushRouterCaches();
    const cfg = loadConfig();
    await primeRouterCatalog(cfg);

    // #1167 intact: providers.connect does not write 1p.json models.providers or auth.profiles on disk.
    const rawConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as PlayerOneConfig;
    expect(rawConfig.models?.providers?.cliproxy).toBeUndefined();
    expect(rawConfig.auth?.profiles?.["cliproxy:default"]).toBeUndefined();

    // Unpinned default chat routes to cliproxy.
    expect(resolveProviderConnectivity(cfg).ids).toEqual(["cliproxy"]);
    const route = resolveRoute({ cfg, context: {} });
    expect(route.primary?.provider).toBe("cliproxy");

    // Pinned chat stays on cliproxy/claude-haiku-5-5 and is ready.
    const pinned: SessionEntry = {
      sessionId: "sess-fresh-pin",
      updatedAt: Date.now(),
      providerOverride: "cliproxy",
      modelOverride: "claude-haiku-5-5",
    };
    const reconciled = reconcileSessionModelPinDetailed({ entry: pinned, cfg });
    expect(reconciled.changed).toBe(false);
    expect(
      evaluateAvailability({
        kind: "chat",
        modelRef: { provider: "cliproxy", model: "claude-haiku-5-5" },
        caller: "operator",
      }).readyProfiles,
    ).toEqual(["cliproxy:default"]);
  });

  it("gate 3s: two Claude sign-ins switched off in Arc -> router removed and re-added -> Use automatically enables Chat and new unpinned chat answers via router (T-1210)", async () => {
    const router = fakeRouter!;
    const keyRef = { source: "vault" as const, provider: "player-one" as const, id: "item-gate3s-old-cliproxy" };
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;

    // 1. Seed the Dev gate install shape: two direct Claude sign-ins (d3, d4) switched off in Arc,
    //    plus an existing client-key-only CLIProxyAPI connection to remove and re-add.
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: `${router.baseUrl}/v1`,
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
    writeAuthStore({
      version: 1,
      profiles: {
        "anthropic:d3": {
          type: "oauth",
          provider: "anthropic",
          access: "access-d3",
          refresh: "refresh-d3",
          expires: now + hourMs,
        },
        "anthropic:d4": {
          type: "oauth",
          provider: "anthropic",
          access: "access-d4",
          refresh: "refresh-d4",
          expires: now + hourMs,
        },
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef },
      },
      arcUse: {
        "anthropic:d3": { allowed: false, by: "operator", at: "2026-12-10T12:00:00.000Z" },
        "anthropic:d4": { allowed: false, by: "operator", at: "2026-12-10T12:00:00.000Z" },
      },
      accountPlace: {
        "cliproxy:default": "routable",
      },
      accountYesSince: now - hourMs,
    });
    writeAccountPool({
      id: "default",
      name: "Default",
      isDefault: true,
      accountOrder: ["anthropic:d3", "anthropic:d4", "cliproxy:default"],
      strategy: { kind: "inherit" },
    });

    // 2. Remove the router through onboard.auth.remove, confirming the pool update.
    const [okRemove] = await callOnboard("onboard.auth.remove", {
      profileId: "cliproxy:default",
      confirmPoolIds: ["default"],
    });
    expect(okRemove).toBe(true);
    expect(getProvider("cliproxy")).toBeUndefined();

    // Verify the two switched-off Claude sign-ins remain in the store and off in Arc.
    const storeAfterRemove = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    expect(Object.keys(storeAfterRemove.profiles).toSorted()).toEqual(["anthropic:d3", "anthropic:d4"]);
    expect(storeAfterRemove.arcUse?.["anthropic:d3"]?.allowed).toBe(false);
    expect(storeAfterRemove.arcUse?.["anthropic:d4"]?.allowed).toBe(false);

    // 3. Re-add CLIProxyAPI client-key-only with holdBillingUses: true (exact UI Add account call).
    const captured = await captureVaultKey("cliproxy-gate3s-readd-key", clientKey);
    const [connectOk, connectPayload] = await callProviders("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: captured.ref,
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
    });
    expect(connectOk).toBe(true);
    expect(connectPayload).toMatchObject({ ok: true, profileId: "cliproxy:default", provider: "cliproxy" });

    // 4. Open the last step (`providers.usedFor`): the dialog must NOT count switched-off d3/d4
    //    as covering Chat, so Chat starts proposed "routable" (held awaiting Use automatically).
    const [usedForOk, usedForPayload] = await callProviders("providers.usedFor", {
      profileId: "cliproxy:default",
    });
    expect(usedForOk).toBe(true);
    const usedFor = usedForPayload as {
      ok: boolean;
      stepOpen: boolean;
      rows: Array<{
        kind: string;
        place: string;
        routable: boolean;
        proposed?: string;
        held?: boolean;
        why?: string;
        coveredBy?: string[];
      }>;
    };
    expect(usedFor.stepOpen).toBe(true);
    const chatBefore = usedFor.rows.find((row) => row.kind === "chat");
    expect(chatBefore).toMatchObject({
      kind: "chat",
      place: "not_routable",
      routable: false,
      proposed: "routable",
      held: true,
      why: "held",
    });
    expect(chatBefore?.coveredBy).toBeUndefined();

    // 5. Press "Use automatically" using the exact AddProviderLastStep switch rule
    //    (`stepSwitchStartsOn` -> `placesFromSwitches`) rather than hardcoding chat: "routable".
    const confirmPlacesPayload = usedFor.rows.map((row) => ({
      kind: row.kind,
      place: (row.proposed ?? row.place) === "routable" ? "routable" : "not_routable",
    }));
    const [confirmOk, confirmPayload] = await callProviders("providers.confirmPlaces", {
      profileId: "cliproxy:default",
      places: confirmPlacesPayload,
    });
    expect(confirmOk).toBe(true);
    const confirmed = confirmPayload as {
      ok: boolean;
      closed: boolean;
      rows: Array<{ kind: string; place: string; routable: boolean }>;
    };
    expect(confirmed.closed).toBe(true);
    expect(confirmed.rows.find((row) => row.kind === "chat")).toMatchObject({
      kind: "chat",
      place: "routable",
      routable: true,
    });

    // 6. Discover real models from the fake router, prime the catalog, and route a new unpinned chat.
    await discoverFakeRouter(clientKey);
    flushRouterCaches();
    const cfg = loadConfig();
    await primeRouterCatalog(cfg);

    const route = resolveRoute({ cfg, context: {} });
    expect(route.primary).toBeDefined();
    expect(route.primary?.provider).toBe("cliproxy");

    // 7. Switched-off direct sign-ins stay out of availability; the router key serves the new chat.
    const directAnthropic = evaluateAvailability({
      kind: "chat",
      modelRef: { provider: "anthropic", model: "claude-sonnet-5-5" },
      caller: "automatic",
    });
    expect(directAnthropic.enabled).toBe(false);

    const storeAfterConfirm = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const resolvedAuth = await resolveApiKeyForProvider({
      provider: "cliproxy",
      cfg,
      store: storeAfterConfirm,
      profileId: "cliproxy:default",
    });
    expect(resolvedAuth.apiKey).toBe(clientKey);
    const resp = await fetch(`${router.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${resolvedAuth.apiKey}`,
      },
      body: JSON.stringify({ model: route.primary!.model, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(resp.status).toBe(200);
    expect(router.chatCalls.map((c) => c.model)).toEqual([route.primary!.model]);
  });
});
