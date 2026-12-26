/**
 * T-1208: disconnecting a custom endpoint (via `onboard.auth.remove` on its last account,
 * `providers.delete`, or `config.patch` removing `models.providers.<id>`) removes its block
 * from agent `models.json` files and clears the model catalogue cache, while keeping guarded
 * providers untouched.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import {
  __setModelCatalogAugmentForTest,
  loadModelCatalog,
  resetModelCatalogCache,
} from "../../agents/model-catalog.js";
import { buildAllowedModelSet, modelKey } from "../../agents/model-selection.js";
import { ensurePlayerOneModelsJson, resetModelsJsonReadyCacheForTest } from "../../agents/models-config.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { clearConfigCache, loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { applySessionsPatchToStore } from "../sessions-patch.js";
import type { GatewayClient } from "./types.js";

// Keep models.json, providers.db, routing.db, auth-profiles.json, 1p.json, model-catalog,
// models.list, onboard.auth.remove, providers.delete, and config.patch real; stub only
// process signals (SIGUSR2), external Vault/restart, plugin loader, and retarget scans.
// Only the 1p.json read is real: the removal's empty-order check reads this test's own 1p.json, as it does live.
vi.mock("../../agents/providers/retarget/stores.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/providers/retarget/stores.js")>();
  return {
    liveRetargetStores: () => ({ readConfig: async () => await actual.liveRetargetStores().readConfig() }),
  };
});
vi.mock("../../agents/providers/retarget/retarget.js", async (importOriginal) => ({
  // The removal's empty-order check runs for real on this test's 1p.json.
  authOrderLeftEmpty: (await importOriginal<typeof import("../../agents/providers/retarget/retarget.js")>())
    .authOrderLeftEmpty,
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
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => []),
}));
vi.mock("../../agents/auth-profiles/auth-config-patch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/auth-config-patch.js")>()),
  // flushAuthCaches sends SIGUSR2 to process.pid, which terminates a Vitest worker without a handler.
  flushAuthCaches: vi.fn(),
}));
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
vi.mock("../../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
  listChannelPlugins: () => [],
}));
vi.mock("../../plugins/loader.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
  return {
    loadPlayerOnePlugins: () => createEmptyPluginRegistry(),
  };
});
vi.mock("../../infra/restart.js", () => ({
  scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false, coalesced: false, delayMs: 0 })),
}));

const { onboardHandlers } = await import("./onboard.js");
const { providersHandlers } = await import("./providers.js");
const { configHandlers } = await import("./config.js");
const { clearModelsListCacheForTests, modelsHandlers } = await import("./models.js");

let stateDir = "";
let mainAgentDir = "";
let configPath = "";
const savedEnv: Record<string, string | undefined> = {};

const ENV_KEYS = [
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_AGENT_DIR",
] as const;

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

function makeNonAuthoritativeClient(): GatewayClient {
  return {
    connect: {
      role: "node",
      scopes: [],
      client: { id: GATEWAY_CLIENT_IDS.CLI, displayName: "Agent" },
    },
  } as unknown as GatewayClient;
}

function writeConfig(cfg: PlayerOneConfig): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  clearConfigCache();
}

function writeAuthProfiles(profiles: Record<string, unknown>, agentDir = mainAgentDir): void {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

function writeModelsJson(providers: Record<string, unknown>, agentDir = mainAgentDir): string {
  fs.mkdirSync(agentDir, { recursive: true });
  const target = path.join(agentDir, "models.json");
  fs.writeFileSync(target, `${JSON.stringify({ providers }, null, 2)}\n`, "utf8");
  resetModelsJsonReadyCacheForTest();
  return target;
}

function readModelsJsonProviders(agentDir = mainAgentDir): Record<string, unknown> {
  const raw = fs.readFileSync(path.join(agentDir, "models.json"), "utf8");
  const parsed = JSON.parse(raw) as { providers?: Record<string, unknown> };
  return parsed.providers ?? {};
}

function customProviderBlock(params: { modelId: string; apiKey?: string; baseUrl?: string }): Record<string, unknown> {
  return {
    baseUrl: params.baseUrl ?? "http://127.0.0.1:9/v1",
    api: "openai-completions",
    ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}), // secret-scan-ok -- inert test fixture
    models: [
      {
        id: params.modelId,
        name: params.modelId,
        api: "openai-completions",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4_096, // secret-scan-ok -- output token limit field
      },
    ],
  };
}

async function callOnboardAuthRemove(params: Record<string, unknown>, client: GatewayClient = makeOperatorClient()) {
  const respond = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client,
    req: { type: "req", id: "1", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, unknown?];
}

async function callProvidersDelete(
  params: Record<string, unknown>,
  client: GatewayClient | null = makeOperatorClient(),
) {
  const respond = vi.fn();
  await providersHandlers["providers.delete"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client,
    req: { type: "req", id: "1", method: "providers.delete" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, unknown?];
}

async function callConfigPatch(raw: Record<string, unknown>, client: GatewayClient = makeOperatorClient()) {
  const getRespond = vi.fn();
  await configHandlers["config.get"]({
    params: {},
    respond: getRespond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client,
    req: { type: "req", id: "1", method: "config.get" },
    isWebchatConnect: () => false,
  });
  const baseHash = (getRespond.mock.calls[0]?.[1] as { hash?: string } | undefined)?.hash;
  const patchRespond = vi.fn();
  await configHandlers["config.patch"]({
    params: {
      raw: JSON.stringify(raw),
      baseHash,
      acknowledged_skills_loaded: true,
    },
    respond: patchRespond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client,
    req: { type: "req", id: "2", method: "config.patch" },
    isWebchatConnect: () => false,
  });
  return patchRespond.mock.calls[0] as [boolean, unknown?, unknown?];
}

async function callModelsList(): Promise<Array<{ provider: string; id: string }>> {
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: {
      loadGatewayModelCatalog: () => loadModelCatalog(),
    } as never,
    client: makeOperatorClient(),
    req: { type: "req", id: "1", method: "models.list" },
    isWebchatConnect: () => false,
  });
  const [ok, payload, error] = respond.mock.calls[0] as [
    boolean,
    { models?: Array<{ provider: string; id: string }> }?,
    unknown?,
  ];
  expect(ok, `models.list failed: ${JSON.stringify(error)}`).toBe(true);
  return payload?.models ?? [];
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1208-models-json-"));
  mainAgentDir = path.join(stateDir, "agents", "main", "agent");
  configPath = path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME);

  process.env.PLAYER_ONE_HOME = stateDir;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = mainAgentDir;
  recheckAuthSingleStoreEnabled();

  writeConfig({});
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  clearRuntimeAuthProfileStoreSnapshots();
  resetModelsJsonReadyCacheForTest();
  resetModelCatalogCache();
  clearModelsListCacheForTests();
  __setModelCatalogAugmentForTest(async () => []);
});

afterEach(() => {
  __setModelCatalogAugmentForTest(undefined);
  clearModelsListCacheForTests();
  resetModelCatalogCache();
  resetModelsJsonReadyCacheForTest();
  clearRuntimeAuthProfileStoreSnapshots();
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  clearConfigCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  recheckAuthSingleStoreEnabled();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("T-1208: disconnected custom endpoints are removed from models.json", () => {
  it("last-account disconnect drops the models.json block, removes its models from the allowlist, and refuses an operator pin", async () => {
    const cfg: PlayerOneConfig = {
      agents: {
        defaults: {
          models: {
            "anthropic/claude-sonnet-5-5": {},
          },
        },
      },
    };
    writeConfig(cfg);
    writeAuthProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "fixture-anth" }, // secret-scan-ok -- inert fixture
      "custom-ep:default": { type: "api_key", provider: "custom-ep", key: "fixture-custom" }, // secret-scan-ok -- inert fixture
    });
    writeModelsJson({
      "custom-ep": customProviderBlock({
        modelId: "custom-fast",
        apiKey: "fixture-custom-key", // secret-scan-ok -- inert fixture
      }),
    });

    // Warm the model catalogue before disconnect so cache invalidation is proven too.
    const beforeCatalog = await loadModelCatalog({ config: cfg });
    expect(beforeCatalog.some((m) => m.provider === "custom-ep" && m.id === "custom-fast")).toBe(true);
    const beforeAllowed = buildAllowedModelSet({ cfg, catalog: beforeCatalog });
    expect(beforeAllowed.allowedKeys.has(modelKey("custom-ep", "custom-fast"))).toBe(true);

    const [ok] = await callOnboardAuthRemove({ profileId: "custom-ep:default" });
    expect(ok).toBe(true);
    expect(getProvider("custom-ep")).toBeUndefined();
    expect(readModelsJsonProviders()["custom-ep"]).toBeUndefined();

    // Catalogue cache must already reflect removal (no manual resetModelCatalogCache call).
    const afterCatalog = await loadModelCatalog({ config: cfg });
    expect(afterCatalog.some((m) => m.provider === "custom-ep")).toBe(false);

    const allowed = buildAllowedModelSet({ cfg, catalog: afterCatalog });
    expect(allowed.allowedKeys.has(modelKey("custom-ep", "custom-fast"))).toBe(false);

    // Operator pin to the disconnected endpoint's model is now refused.
    const patchResult = await applySessionsPatchToStore({
      cfg,
      store: { "agent:main:main": { sessionId: "s-main", updatedAt: 1 } },
      storeKey: "agent:main:main",
      patch: { key: "agent:main:main", model: "custom-ep/custom-fast" },
      loadGatewayModelCatalog: () => loadModelCatalog({ config: cfg }),
    });
    expect(patchResult.ok).toBe(false);
  });

  it("clears a plaintext-key endpoint when it is the only provider in models.json (bypasses plan skip)", async () => {
    const plaintextKey = "fixture-solo-plaintext-key"; // secret-scan-ok -- inert fixture
    writeAuthProfiles({
      "solo-cli:default": { type: "api_key", provider: "solo-cli", key: plaintextKey }, // secret-scan-ok -- inert fixture
    });
    const modelsJsonPath = writeModelsJson({
      "solo-cli": customProviderBlock({ modelId: "solo-model", apiKey: plaintextKey }), // secret-scan-ok -- inert test fixture
    });

    const [ok] = await callOnboardAuthRemove({ profileId: "solo-cli:default" });
    expect(ok).toBe(true);

    const rawAfter = fs.readFileSync(modelsJsonPath, "utf8");
    expect(rawAfter).not.toContain(plaintextKey);
    expect(readModelsJsonProviders()).toEqual({});

    // Regeneration on an empty provider set hits plan action "skip" and keeps it cleared.
    resetModelsJsonReadyCacheForTest();
    await ensurePlayerOneModelsJson(loadConfig(), mainAgentDir);
    expect(readModelsJsonProviders()).toEqual({});
  });

  it("instance.example.com live case: providers.delete t-route confirms and removes 1p.json models.providers.t-route, models.json, and models.list; direct config.patch removal still prunes models.json", async () => {
    const tRouteConfigBlock = customProviderBlock({ modelId: "route-probe" });
    const tRouteModelsJsonBlock = customProviderBlock({
      modelId: "route-probe",
      apiKey: "fixture-t-route-key", // secret-scan-ok -- inert fixture
    });
    writeConfig({
      models: {
        providers: {
          "t-route": tRouteConfigBlock as NonNullable<NonNullable<PlayerOneConfig["models"]>["providers"]>[string],
          "t-patch-only": customProviderBlock({ modelId: "patch-probe" }) as NonNullable<
            NonNullable<PlayerOneConfig["models"]>["providers"]
          >[string],
        },
      },
    });
    writeAuthProfiles({
      "t-route:default": { type: "api_key", provider: "t-route", key: "fixture-t-route-key" }, // secret-scan-ok -- inert fixture
    });
    upsertProvider(
      {
        id: "t-route",
        type: "openai_compat",
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
    writeModelsJson({
      "t-route": tRouteModelsJsonBlock,
      "t-patch-only": customProviderBlock({ modelId: "patch-probe" }),
    });

    // Confirm both are initially listed.
    const initialModels = await callModelsList();
    expect(initialModels.some((m) => m.provider === "t-route" && m.id === "route-probe")).toBe(true);
    expect(initialModels.some((m) => m.provider === "t-patch-only" && m.id === "patch-probe")).toBe(true);

    // Step 1: providers.delete t-route asks to confirm removing models.providers.t-route from 1p.json (T-1209).
    const [askOk, , askErr] = await callProvidersDelete({ id: "t-route" });
    expect(askOk).toBe(false);
    expect((askErr as { code?: string })?.code).toBe("config_entries_remove_confirm");

    // Confirmed providers.delete removes providers.db, 1p.json models.providers.t-route, and models.json in one step.
    const [delOk, , delErr] = await callProvidersDelete({
      id: "t-route",
      confirmConfigEntries: ["models.providers.t-route"],
    });
    expect(delOk, `providers.delete failed: ${JSON.stringify(delErr)}`).toBe(true);
    expect(getProvider("t-route")).toBeUndefined();
    expect(readModelsJsonProviders()["t-route"]).toBeUndefined();
    const afterDeleteModels = await callModelsList();
    expect(afterDeleteModels.some((m) => m.provider === "t-route")).toBe(false);

    // Step 2: direct config.patch setting models.providers.t-patch-only to null still prunes models.json (#1097).
    const [patchOk, , patchErr] = await callConfigPatch({ models: { providers: { "t-patch-only": null } } });
    expect(patchOk, `config.patch failed: ${JSON.stringify(patchErr)}`).toBe(true);
    expect(readModelsJsonProviders()["t-patch-only"]).toBeUndefined();
    const afterModels = await callModelsList();
    expect(afterModels.some((m) => m.provider === "t-patch-only")).toBe(false);
  });

  describe("guards keep models.json blocks intact", () => {
    it("keeps the block when the provider still has another stored account", async () => {
      writeAuthProfiles({
        "multi-ep:a": { type: "api_key", provider: "multi-ep", key: "fixture-a" }, // secret-scan-ok -- inert fixture
        "multi-ep:b": { type: "api_key", provider: "multi-ep", key: "fixture-b" }, // secret-scan-ok -- inert fixture
      });
      upsertProvider(
        {
          id: "multi-ep",
          type: "openai_compat",
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          enabled: true,
          discovery: true,
        },
        "connect",
      );
      writeModelsJson({ "multi-ep": customProviderBlock({ modelId: "m1" }) });

      const [ok] = await callOnboardAuthRemove({ profileId: "multi-ep:a" });
      expect(ok).toBe(true);
      expect(readModelsJsonProviders()["multi-ep"]).toBeDefined();
    });

    it("keeps the block for a linked router when the caller is not an authoritative operator", async () => {
      writeAuthProfiles({
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fixture-router" }, // secret-scan-ok -- inert fixture
      });
      upsertProvider(
        {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: "http://127.0.0.1:8317/v1",
          api: "openai-completions",
          enabled: true,
          discovery: true,
          meta: { routerPanel: { managementKeyVaultItemId: "vault-mgmt-1" } },
        },
        "connect",
      );
      writeModelsJson({ cliproxy: customProviderBlock({ modelId: "router-m1" }) });

      const [delOk] = await callProvidersDelete({ id: "cliproxy" }, makeNonAuthoritativeClient());
      expect(delOk).toBe(false);
      expect(readModelsJsonProviders().cliproxy).toBeDefined();

      const [remOk, , remErr] = await callOnboardAuthRemove(
        { profileId: "cliproxy:default" },
        makeNonAuthoritativeClient(),
      );
      expect(remOk).toBe(false);
      expect(remErr).toMatchObject({ details: { code: "owner_only" } });
      expect(getProvider("cliproxy")).toBeDefined();
      expect(readModelsJsonProviders().cliproxy).toBeDefined();
    });

    it("keeps the block for a curated provider on both onboard.auth.remove and providers.delete", async () => {
      writeAuthProfiles({
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "fixture-anth" }, // secret-scan-ok -- inert fixture
      });
      upsertProvider(
        {
          id: "anthropic",
          type: "anthropic",
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          enabled: true,
          discovery: false,
        },
        "connect",
      );
      writeModelsJson({ anthropic: customProviderBlock({ modelId: "custom-claude-override" }) });

      const [remOk] = await callOnboardAuthRemove({ profileId: "anthropic:default" });
      expect(remOk).toBe(true);
      expect(readModelsJsonProviders().anthropic).toBeDefined();

      // Re-seed providers.db for the separate providers.delete check (onboard.auth.remove already dropped the row).
      upsertProvider(
        {
          id: "anthropic",
          type: "anthropic",
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          enabled: true,
          discovery: false,
        },
        "connect",
      );
      const [delOk] = await callProvidersDelete({ id: "anthropic" });
      expect(delOk).toBe(true);
      expect(readModelsJsonProviders().anthropic).toBeDefined();
    });

    it("keeps a keyless built-in that never had an account untouched", async () => {
      writeAuthProfiles({
        "custom-ep:default": { type: "api_key", provider: "custom-ep", key: "fixture-custom" }, // secret-scan-ok -- inert fixture
      });
      upsertProvider(
        {
          id: "custom-ep",
          type: "openai_compat",
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          enabled: true,
          discovery: true,
        },
        "connect",
      );
      upsertProvider(
        {
          id: "ollama",
          type: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          api: "ollama",
          enabled: true,
          discovery: true,
        },
        "operator",
      );
      writeModelsJson({
        "custom-ep": customProviderBlock({ modelId: "m1" }),
        ollama: customProviderBlock({ modelId: "llama3", baseUrl: "http://127.0.0.1:11434" }),
      });

      const [ok] = await callOnboardAuthRemove({ profileId: "custom-ep:default" });
      expect(ok).toBe(true);
      expect(readModelsJsonProviders()["custom-ep"]).toBeUndefined();
      expect(readModelsJsonProviders().ollama).toBeDefined();

      // Calling onboard.auth.remove on a synthetic :config id for a keyless built-in leaves it alone.
      await callOnboardAuthRemove({ profileId: "ollama:config" });
      expect(getProvider("ollama")).toBeDefined();
      expect(readModelsJsonProviders().ollama).toBeDefined();
    });

    it("keeps the block for a Player One plan marker provider (including non-curated player-one-trial)", async () => {
      writeAuthProfiles({
        "player-one-trial:plan-trial": {
          type: "api_key",
          provider: "player-one-trial",
          key: "fixture-plan", // secret-scan-ok -- inert fixture
        },
      });
      upsertProvider(
        {
          id: "player-one-trial",
          type: "openai_compat",
          baseUrl: "https://provider.1p.dev/v1",
          api: "openai-completions",
          enabled: true,
          discovery: false,
        },
        "connect",
      );
      writeModelsJson({ "player-one-trial": customProviderBlock({ modelId: "trial-m1" }) });

      const [remOk] = await callOnboardAuthRemove({
        profileId: "player-one-trial:plan-trial",
        confirmPlayerOnePlanRemove: true,
      });
      expect(remOk).toBe(true);
      expect(readModelsJsonProviders()["player-one-trial"]).toBeDefined();

      const [delOk] = await callProvidersDelete({
        id: "player-one-trial",
        confirmPlayerOnePlanRemove: true,
      });
      expect(delOk).toBe(true);
      expect(readModelsJsonProviders()["player-one-trial"]).toBeDefined();
    });

    it("in per-agent store mode (PLAYER_ONE_AUTH_SINGLE_STORE=0), limits pruning to the coding agent dir and keeps other agents' blocks", async () => {
      const secondaryAgentDir = path.join(stateDir, "agents", "secondary", "agent");
      // Each agent holds its own auth-profiles.json; secondary still has a live account for custom-ep.
      writeAuthProfiles(
        { "custom-ep:default": { type: "api_key", provider: "custom-ep", key: "fixture-main" } }, // secret-scan-ok -- inert fixture
        mainAgentDir,
      );
      writeAuthProfiles(
        { "custom-ep:secondary": { type: "api_key", provider: "custom-ep", key: "fixture-sec" } }, // secret-scan-ok -- inert fixture
        secondaryAgentDir,
      );
      writeModelsJson({ "custom-ep": customProviderBlock({ modelId: "m1" }) }, mainAgentDir);
      writeModelsJson({ "custom-ep": customProviderBlock({ modelId: "m1" }) }, secondaryAgentDir);

      const [ok] = await callOnboardAuthRemove({ profileId: "custom-ep:default" });
      expect(ok).toBe(true);
      expect(readModelsJsonProviders(mainAgentDir)["custom-ep"]).toBeUndefined();
      expect(readModelsJsonProviders(secondaryAgentDir)["custom-ep"]).toBeDefined();

      // In default single-store mode, all agents share the canonical store so every agent's models.json is pruned.
      fs.rmSync(path.join(mainAgentDir, "auth-profiles.json"), { force: true });
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
      recheckAuthSingleStoreEnabled();
      writeAuthProfiles(
        { "custom-shared:default": { type: "api_key", provider: "custom-shared", key: "fixture-shared" } }, // secret-scan-ok -- inert fixture
        resolvePlayerOneCanonicalAuthDir(),
      );
      writeModelsJson({ "custom-shared": customProviderBlock({ modelId: "m2" }) }, mainAgentDir);
      writeModelsJson({ "custom-shared": customProviderBlock({ modelId: "m2" }) }, secondaryAgentDir);

      const [sharedOk] = await callOnboardAuthRemove({ profileId: "custom-shared:default" });
      expect(sharedOk).toBe(true);
      expect(readModelsJsonProviders(mainAgentDir)["custom-shared"]).toBeUndefined();
      expect(readModelsJsonProviders(secondaryAgentDir)["custom-shared"]).toBeUndefined();
    });

    it("config.patch stays narrow: unrelated edits leave models.json byte-identical, and nulling models.providers.<id> keeps the block while a stored profile or providers.db row remains", async () => {
      const keepStoredBlock = customProviderBlock({ modelId: "m-stored" });
      const keepDbBlock = customProviderBlock({ modelId: "m-db" });
      const otherBlock = customProviderBlock({ modelId: "m-other" });
      writeConfig({
        models: {
          providers: {
            "keep-stored": keepStoredBlock as NonNullable<NonNullable<PlayerOneConfig["models"]>["providers"]>[string],
            "keep-db": keepDbBlock as NonNullable<NonNullable<PlayerOneConfig["models"]>["providers"]>[string],
            "other-ep": otherBlock as NonNullable<NonNullable<PlayerOneConfig["models"]>["providers"]>[string],
          },
        },
      });
      writeAuthProfiles({
        "keep-stored:default": { type: "api_key", provider: "keep-stored", key: "fixture-ks" }, // secret-scan-ok -- inert fixture
      });
      upsertProvider(
        {
          id: "keep-db",
          type: "openai_compat",
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          enabled: true,
          discovery: true,
        },
        "connect",
      );
      const modelsJsonPath = writeModelsJson({
        "keep-stored": keepStoredBlock,
        "keep-db": keepDbBlock,
        "other-ep": otherBlock,
      });
      const rawBefore = fs.readFileSync(modelsJsonPath, "utf8");

      // Unrelated config.patch (agents.defaults + editing another provider's baseUrl) leaves models.json byte-identical.
      const [unrelatedOk, , unrelatedErr] = await callConfigPatch({
        agents: { defaults: { models: { "anthropic/claude-sonnet-5-5": {} } } },
        models: { providers: { "other-ep": { baseUrl: "http://127.0.0.1:10/v1" } } },
      });
      expect(unrelatedOk, `unrelated config.patch failed: ${JSON.stringify(unrelatedErr)}`).toBe(true);
      expect(fs.readFileSync(modelsJsonPath, "utf8")).toBe(rawBefore);

      // Nulling models.providers.<id> keeps the block while a stored profile or providers.db row still exists.
      const [nullOk, , nullErr] = await callConfigPatch({
        models: { providers: { "keep-stored": null, "keep-db": null } },
      });
      expect(nullOk, `guarded null config.patch failed: ${JSON.stringify(nullErr)}`).toBe(true);
      expect(readModelsJsonProviders()["keep-stored"]).toBeDefined();
      expect(readModelsJsonProviders()["keep-db"]).toBeDefined();
      expect(fs.readFileSync(modelsJsonPath, "utf8")).toBe(rawBefore);
    });
  });

  describe("part 3: restart and models.json regeneration proof", () => {
    it("UI/connect endpoint (providers.db only, no 1p.json entry) does not come back after restart or regeneration", async () => {
      writeAuthProfiles({
        "anthropic:a": { type: "api_key", provider: "anthropic", key: "fixture-anth" }, // secret-scan-ok -- inert fixture
        "ui-custom:default": { type: "api_key", provider: "ui-custom", key: "fixture-ui-custom" }, // secret-scan-ok -- inert fixture
      });
      upsertProvider(
        {
          id: "ui-custom",
          type: "openai_compat",
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          enabled: true,
          discovery: true,
        },
        "connect",
      );
      // Seed models.json as it exists after a prior ensurePlayerOneModelsJson run.
      writeModelsJson({
        "ui-custom": customProviderBlock({ modelId: "ui-model" }),
      });

      const [ok] = await callOnboardAuthRemove({ profileId: "ui-custom:default" });
      expect(ok).toBe(true);
      expect(readModelsJsonProviders()["ui-custom"]).toBeUndefined();

      // Simulate restart + models.json regeneration with clean caches.
      clearConfigCache();
      resetModelsJsonReadyCacheForTest();
      resetModelCatalogCache();
      clearModelsListCacheForTests();
      await ensurePlayerOneModelsJson(loadConfig(), mainAgentDir);

      expect(readModelsJsonProviders()["ui-custom"]).toBeUndefined();
      const catalogAfterRestart = await loadModelCatalog({ useCache: false });
      expect(catalogAfterRestart.some((m) => m.provider === "ui-custom")).toBe(false);
    });

    it("confirms and removes a 1p.json models.providers entry on last-account disconnect (T-1209), and direct config.patch still clears models.json", async () => {
      const handWrittenBlock = customProviderBlock({ modelId: "manual-model" });
      writeConfig({
        models: {
          providers: {
            "hand-written": handWrittenBlock as NonNullable<
              NonNullable<PlayerOneConfig["models"]>["providers"]
            >[string],
            "config-only": customProviderBlock({ modelId: "config-model" }) as NonNullable<
              NonNullable<PlayerOneConfig["models"]>["providers"]
            >[string],
          },
        },
      });
      writeAuthProfiles({
        "hand-written:default": { type: "api_key", provider: "hand-written", key: "fixture-hw" }, // secret-scan-ok -- inert fixture
      });
      writeModelsJson({
        "hand-written": handWrittenBlock,
        "config-only": customProviderBlock({ modelId: "config-model" }),
      });

      // Unconfirmed disconnect refuses and leaves 1p.json and models.json untouched.
      const [askOk, , askErr] = await callOnboardAuthRemove({ profileId: "hand-written:default" });
      expect(askOk).toBe(false);
      expect((askErr as { code?: string })?.code).toBe("config_entries_remove_confirm");
      const beforeConfirmConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as PlayerOneConfig;
      expect(beforeConfirmConfig.models?.providers?.["hand-written"]).toBeDefined();

      // Confirmed disconnect removes 1p.json models.providers["hand-written"] and prunes models.json so rebuild never brings it back.
      const [ok] = await callOnboardAuthRemove({
        profileId: "hand-written:default",
        confirmConfigEntries: ["models.providers.hand-written"],
      });
      expect(ok).toBe(true);
      const onDiskConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as PlayerOneConfig;
      expect(onDiskConfig.models?.providers?.["hand-written"]).toBeUndefined();
      resetModelsJsonReadyCacheForTest();
      clearConfigCache();
      await ensurePlayerOneModelsJson(loadConfig(), mainAgentDir);
      expect(readModelsJsonProviders()["hand-written"]).toBeUndefined();

      // Explicit config.patch removing a config-only provider still clears both 1p.json and models.json.
      const [patchOk] = await callConfigPatch({ models: { providers: { "config-only": null } } });
      expect(patchOk).toBe(true);
      expect(readModelsJsonProviders()["config-only"]).toBeUndefined();
      const modelsAfterPatch = await callModelsList();
      expect(modelsAfterPatch.some((m) => m.provider === "config-only")).toBe(false);
    });
  });
});
