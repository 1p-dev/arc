/**
 * T-1209: disconnecting a provider's last account (via `onboard.auth.remove` or `providers.delete` /
 * `providers` action=disconnect) removes its `1p.json` `models.providers.<id>` row and every
 * `auth.profiles` / `auth.order` / `derivedProfiles` entry for that provider after confirming the exact
 * `1p.json` entry list, and prunes every agent's `models.json` so nothing comes back on rebuild.
 * Also covers `1p.json`-only orphans absent from `providers.db` (e.g. mai's leftover `1p-provider`) and
 * `not_found` when a provider exists in neither `providers.db`, `auth-profiles.json`, nor `1p.json`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { clearConfirmTokensForTest } from "../../agents/confirm/tokens.js";
import {
  __setModelCatalogAugmentForTest,
  loadModelCatalog,
  resetModelCatalogCache,
} from "../../agents/model-catalog.js";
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
import type { GatewayClient } from "./types.js";

vi.mock("../../agents/providers/retarget/stores.js", () => ({
  liveRetargetStores: () => ({}),
}));
vi.mock("../../agents/providers/retarget/retarget.js", () => ({
  checkDisconnect: vi.fn(async () => ({ from: "", counts: {}, total: 0, references: [], unread: [], fingerprint: "" })),
  disconnectCountsLine: () => "",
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

const { onboardHandlers } = await import("./onboard.js");
const { providersHandlers } = await import("./providers.js");
const { configHandlers } = await import("./config.js");
const { clearModelsListCacheForTests, modelsHandlers } = await import("./models.js");
const { executeDisconnect } = await import("../../agents/tools/providers-disconnect.js");

let stateDir = "";
let mainAgentDir = "";
let secondAgentDir = "";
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

function writeRawConfig(cfg: PlayerOneConfig): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  clearConfigCache();
}

function readRawConfig(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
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

function providerBlock(modelId: string, baseUrl = "https://providers.1p.dev"): Record<string, unknown> {
  return {
    baseUrl,
    api: "anthropic-messages",
    models: [
      {
        id: modelId,
        name: `${modelId} (test)`,
        api: "anthropic-messages",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 16_384, // secret-scan-ok -- output token limit field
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
  return respond.mock.calls[0] as [boolean, unknown?, { code?: string; message?: string; details?: unknown }?];
}

async function callProvidersDelete(params: Record<string, unknown>, client: GatewayClient = makeOperatorClient()) {
  const respond = vi.fn();
  await providersHandlers["providers.delete"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client,
    req: { type: "req", id: "1", method: "providers.delete" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { code?: string; message?: string; details?: unknown }?];
}

async function callModelsList(): Promise<Array<{ provider: string; id: string }>> {
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: { loadGatewayModelCatalog: () => loadModelCatalog() } as never,
    client: makeOperatorClient(),
    req: { type: "req", id: "1", method: "models.list" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [boolean, { models?: Array<{ provider: string; id: string }> }?];
  expect(ok).toBe(true);
  return payload?.models ?? [];
}

/** Real in-process loopback client routing providers.list, config.get, providers.delete, and models.flushCaches. */
function makeInProcessGatewayClient() {
  const client = makeOperatorClient();
  const request = async (method: string, params: Record<string, unknown>) => {
    const respond = vi.fn();
    const ctx = { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never;
    const req = { type: "req" as const, id: "1", method };
    if (method === "providers.list") {
      await providersHandlers["providers.list"]({
        params,
        respond: respond as never,
        context: ctx,
        client,
        req,
        isWebchatConnect: () => false,
      });
    } else if (method === "providers.delete") {
      await providersHandlers["providers.delete"]({
        params,
        respond: respond as never,
        context: ctx,
        client,
        req,
        isWebchatConnect: () => false,
      });
    } else if (method === "config.get") {
      await configHandlers["config.get"]({
        params,
        respond: respond as never,
        context: ctx,
        client,
        req,
        isWebchatConnect: () => false,
      });
    } else if (method === "models.flushCaches") {
      return { ok: true };
    } else {
      throw new Error(`Unexpected method: ${method}`);
    }
    const [ok, payload, error] = respond.mock.calls[0] as [
      boolean,
      Record<string, unknown> | undefined,
      { code?: string; message?: string; details?: unknown } | undefined,
    ];
    if (!ok) {
      if (payload && typeof payload.error === "string") {
        const msg = typeof payload.message === "string" ? payload.message : payload.error;
        throw Object.assign(new Error(msg), {
          gatewayCode: payload.error,
          details: payload,
        });
      }
      throw Object.assign(new Error(error?.message ?? "gateway error"), {
        gatewayCode: error?.code,
        details: error?.details,
      });
    }
    return payload;
  };
  return { request } as never;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1209-disconnect-1p-json-"));
  mainAgentDir = path.join(stateDir, "agents", "main", "agent");
  secondAgentDir = path.join(stateDir, "agents", "helper", "agent");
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
  clearRuntimeAuthProfileStoreSnapshots();
  clearConfirmTokensForTest();
  resetModelsJsonReadyCacheForTest();
  resetModelCatalogCache();
  clearModelsListCacheForTests();
  __setModelCatalogAugmentForTest(async () => []);
});

afterEach(() => {
  __setModelCatalogAugmentForTest(undefined);
  clearConfirmTokensForTest();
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

describe("T-1209: disconnect removes 1p.json models.providers and auth entries", () => {
  it("onboard.auth.remove (last account) confirms and removes 1p.json models.providers, auth.profiles, auth.order, providers.db, and all agents' models.json", async () => {
    const canonicalAuthDir = resolvePlayerOneCanonicalAuthDir();
    writeRawConfig({
      models: {
        providers: {
          "1p-provider": providerBlock("claude-opus-5-5") as never,
          keepme: providerBlock("keep-model", "http://127.0.0.1:9999/v1") as never,
        },
      },
      auth: {
        profiles: {
          "1p-provider:default": { provider: "1p-provider", mode: "api_key" },
          "keepme:default": { provider: "keepme", mode: "api_key" },
        },
        order: {
          "1p-provider": ["1p-provider:default"],
          keepme: ["keepme:default"],
        },
      },
    });
    writeAuthProfiles(
      {
        "1p-provider:default": { type: "api_key", provider: "1p-provider", key: "fixture-1p" }, // secret-scan-ok -- inert fixture
        "keepme:default": { type: "api_key", provider: "keepme", key: "fixture-keep" }, // secret-scan-ok -- inert fixture
      },
      canonicalAuthDir,
    );
    upsertProvider(
      {
        id: "1p-provider",
        type: "openai_compat",
        baseUrl: "https://providers.1p.dev",
        api: "anthropic-messages",
        enabled: true,
        discovery: false,
      },
      "connect",
    );
    writeModelsJson(
      { "1p-provider": providerBlock("claude-opus-5-5"), keepme: providerBlock("keep-model") },
      mainAgentDir,
    );
    writeModelsJson({ "1p-provider": providerBlock("claude-opus-5-5") }, secondAgentDir);

    // Unconfirmed: refuses naming every 1p.json entry and leaves all stores untouched.
    const [ok1, , err1] = await callOnboardAuthRemove({ profileId: "1p-provider:default" });
    expect(ok1).toBe(false);
    expect(err1?.code).toBe("config_entries_remove_confirm");
    expect(err1?.details).toMatchObject({
      provider: "1p-provider",
      configEntries: ["models.providers.1p-provider", "auth.profiles.1p-provider:default", "auth.order.1p-provider"],
    });
    expect(getProvider("1p-provider")).toBeDefined();
    expect(
      (readRawConfig().models as { providers?: Record<string, unknown> })?.providers?.["1p-provider"],
    ).toBeDefined();
    expect(readModelsJsonProviders(mainAgentDir)["1p-provider"]).toBeDefined();

    // Partial confirm fails closed.
    const [okPartial, , errPartial] = await callOnboardAuthRemove({
      profileId: "1p-provider:default",
      confirmConfigEntries: ["models.providers.1p-provider"],
    });
    expect(okPartial).toBe(false);
    expect(errPartial?.code).toBe("config_entries_remove_confirm");

    // Exact confirm removes everything cleanly across 1p.json, providers.db, auth-profiles.json, and all models.json files.
    const [ok2] = await callOnboardAuthRemove({
      profileId: "1p-provider:default",
      confirmConfigEntries: [
        "models.providers.1p-provider",
        "auth.profiles.1p-provider:default",
        "auth.order.1p-provider",
      ],
    });
    expect(ok2).toBe(true);
    expect(getProvider("1p-provider")).toBeUndefined();

    const cfgAfter = readRawConfig() as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown>; order?: Record<string, unknown> };
    };
    expect(cfgAfter.models?.providers?.["1p-provider"]).toBeUndefined();
    expect(cfgAfter.models?.providers?.keepme).toBeDefined();
    expect(cfgAfter.auth?.profiles?.["1p-provider:default"]).toBeUndefined();
    expect(cfgAfter.auth?.profiles?.["keepme:default"]).toBeDefined();
    expect(cfgAfter.auth?.order?.["1p-provider"]).toBeUndefined();
    expect(cfgAfter.auth?.order?.keepme).toEqual(["keepme:default"]);

    expect(readModelsJsonProviders(mainAgentDir)["1p-provider"]).toBeUndefined();
    expect(readModelsJsonProviders(mainAgentDir).keepme).toBeDefined();
    expect(readModelsJsonProviders(secondAgentDir)["1p-provider"]).toBeUndefined();

    // Rebuilding models.json and reading models.list never brings 1p-provider back.
    resetModelsJsonReadyCacheForTest();
    clearConfigCache();
    await ensurePlayerOneModelsJson(loadConfig(), mainAgentDir);
    await ensurePlayerOneModelsJson(loadConfig(), secondAgentDir);
    expect(readModelsJsonProviders(mainAgentDir)["1p-provider"]).toBeUndefined();
    expect(readModelsJsonProviders(secondAgentDir)["1p-provider"]).toBeUndefined();
    const catalog = await callModelsList();
    expect(catalog.some((m) => m.provider === "1p-provider")).toBe(false);
  });

  it("onboard.auth.remove (non-last account) removes only that account's auth.profiles/auth.order and keeps models.providers.<id>", async () => {
    const canonicalAuthDir = resolvePlayerOneCanonicalAuthDir();
    writeRawConfig({
      models: {
        providers: {
          "multi-ep": providerBlock("m1", "http://127.0.0.1:9/v1") as never,
        },
      },
      auth: {
        profiles: {
          "multi-ep:a": { provider: "multi-ep", mode: "api_key" },
          "multi-ep:b": { provider: "multi-ep", mode: "api_key" },
        },
        order: {
          "multi-ep": ["multi-ep:a", "multi-ep:b"],
        },
      },
    });
    writeAuthProfiles(
      {
        "multi-ep:a": { type: "api_key", provider: "multi-ep", key: "fixture-a" }, // secret-scan-ok -- inert fixture
        "multi-ep:b": { type: "api_key", provider: "multi-ep", key: "fixture-b" }, // secret-scan-ok -- inert fixture
      },
      canonicalAuthDir,
    );
    writeModelsJson({ "multi-ep": providerBlock("m1", "http://127.0.0.1:9/v1") }, mainAgentDir);

    const [ok] = await callOnboardAuthRemove({ profileId: "multi-ep:a" });
    expect(ok).toBe(true);

    const cfgAfter = readRawConfig() as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown>; order?: Record<string, unknown> };
    };
    expect(cfgAfter.models?.providers?.["multi-ep"]).toBeDefined();
    expect(cfgAfter.auth?.profiles?.["multi-ep:a"]).toBeUndefined();
    expect(cfgAfter.auth?.profiles?.["multi-ep:b"]).toBeDefined();
    expect(cfgAfter.auth?.order?.["multi-ep"]).toEqual(["multi-ep:b"]);
    expect(readModelsJsonProviders(mainAgentDir)["multi-ep"]).toBeDefined();
  });

  it("providers.delete cleans 1p.json auth.profiles even when no models.providers.<id> exists", async () => {
    const canonicalAuthDir = resolvePlayerOneCanonicalAuthDir();
    writeRawConfig({
      auth: {
        profiles: {
          "fresh-ep:default": { provider: "fresh-ep", mode: "api_key" },
        },
        order: {
          "fresh-ep": ["fresh-ep:default"],
        },
      },
    });
    writeAuthProfiles(
      {
        "fresh-ep:default": { type: "api_key", provider: "fresh-ep", key: "fixture-fresh" }, // secret-scan-ok -- inert fixture
      },
      canonicalAuthDir,
    );
    upsertProvider(
      {
        id: "fresh-ep",
        type: "openai_compat",
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
    writeModelsJson({ "fresh-ep": providerBlock("m-fresh", "http://127.0.0.1:9/v1") }, mainAgentDir);

    const [ok, payload] = await callProvidersDelete({ id: "fresh-ep" });
    expect(ok).toBe(true);
    expect((payload as { removedConfigEntries?: string[] })?.removedConfigEntries).toEqual([
      "auth.profiles.fresh-ep:default",
      "auth.order.fresh-ep",
    ]);
    const cfgAfter = readRawConfig() as {
      auth?: { profiles?: Record<string, unknown>; order?: Record<string, unknown> };
    };
    expect(cfgAfter.auth?.profiles?.["fresh-ep:default"]).toBeUndefined();
    expect(cfgAfter.auth?.order).toBeUndefined();
    expect(getProvider("fresh-ep")).toBeUndefined();
    expect(readModelsJsonProviders(mainAgentDir)["fresh-ep"]).toBeUndefined();
  });

  it("orphan 1p.json-only provider (mai 1p-provider case) is found and cleaned through providers tool confirm, then returns not_found", async () => {
    // Absent from providers.db and auth-profiles.json; exists ONLY in 1p.json and agent models.json files.
    writeRawConfig({
      models: {
        providers: {
          "1p-provider": providerBlock("claude-opus-5-5") as never,
        },
      },
      auth: {
        profiles: {
          "1p-provider:default": { provider: "1p-provider", mode: "api_key" },
        },
      },
    });
    writeModelsJson({ "1p-provider": providerBlock("claude-opus-5-5") }, mainAgentDir);
    writeModelsJson({ "1p-provider": providerBlock("claude-opus-5-5") }, secondAgentDir);

    const gwClient = makeInProcessGatewayClient();
    const ctx = { sessionKey: "agent:main:main", runId: "run-orphan", agentId: "main" };

    // Step 1: providers disconnect finds the 1p.json orphan and asks to confirm naming every 1p.json entry.
    const asked = (await executeDisconnect({ action: "disconnect", provider: "1p-provider" }, ctx, gwClient)) as Record<
      string,
      unknown
    >;
    expect(asked.error).toBe("confirm_required");
    expect(asked.configEntries).toEqual(["models.providers.1p-provider", "auth.profiles.1p-provider:default"]);
    expect(String(asked.message)).toContain("models.providers.1p-provider");
    expect(String(asked.message)).toContain("auth.profiles.1p-provider:default");
    // Nothing removed before confirm.
    expect(
      (readRawConfig().models as { providers?: Record<string, unknown> })?.providers?.["1p-provider"],
    ).toBeDefined();
    expect(readModelsJsonProviders(mainAgentDir)["1p-provider"]).toBeDefined();

    // Step 2: confirmed call removes 1p.json entries and prunes every agent's models.json.
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(asked.message))?.[1];
    expect(token).toBeTruthy();
    const done = (await executeDisconnect(
      { action: "disconnect", provider: "1p-provider", confirm: token, reason: "clear leftover 1p-provider" },
      ctx,
      gwClient,
    )) as Record<string, unknown>;
    expect(done.status).toBe("ok");
    expect(done.removedConfigEntries).toEqual(["models.providers.1p-provider", "auth.profiles.1p-provider:default"]);
    expect(String(done.note)).toContain("models.providers.1p-provider");

    const cfgAfter = readRawConfig() as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown> };
    };
    expect(cfgAfter.models?.providers?.["1p-provider"]).toBeUndefined();
    expect(cfgAfter.auth?.profiles?.["1p-provider:default"]).toBeUndefined();
    expect(readModelsJsonProviders(mainAgentDir)["1p-provider"]).toBeUndefined();
    expect(readModelsJsonProviders(secondAgentDir)["1p-provider"]).toBeUndefined();

    // Step 3: disconnecting again (or an unknown id) now returns not_found.
    const gone = (await executeDisconnect({ action: "disconnect", provider: "1p-provider" }, ctx, gwClient)) as Record<
      string,
      unknown
    >;
    expect(gone.error).toBe("not_found");
    const [rpcOk, , rpcErr] = await callProvidersDelete({ id: "totally-missing" });
    expect(rpcOk).toBe(false);
    expect(rpcErr?.code).toBe("not_found");
  });

  it("removes router derivedProfiles from 1p.json without touching direct upstream accounts, and vice versa", async () => {
    const canonicalAuthDir = resolvePlayerOneCanonicalAuthDir();
    writeRawConfig({
      models: {
        providers: {
          anthropic: providerBlock("claude-sonnet-5-5", "https://api.anthropic.com") as never,
          cliproxy: providerBlock("router-model", "http://127.0.0.1:8317/v1") as never,
        },
      },
      auth: {
        profiles: {
          "anthropic:default": { provider: "anthropic", mode: "api_key" },
          "cliproxy:default": { provider: "cliproxy", mode: "api_key" },
          "anthropic:via:cliproxy:a1": { provider: "anthropic", mode: "api_key" },
        },
        order: {
          anthropic: ["anthropic:default", "anthropic:via:cliproxy:a1"],
        },
      },
    });
    writeAuthProfiles(
      {
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "fixture-anth" }, // secret-scan-ok -- inert fixture
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fixture-router" }, // secret-scan-ok -- inert fixture
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          key: "fixture-router", // secret-scan-ok -- inert fixture
          accountKind: "subscription",
          servedModels: ["claude-sonnet-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "auth-1",
            label: "CLIProxyAPI",
          },
        },
      },
      canonicalAuthDir,
    );
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: true },
      "operator",
    );

    // Removing direct anthropic:default while anthropic:via:cliproxy:a1 still exists is NOT the last anthropic account:
    // keeps models.providers.anthropic and keeps anthropic:via:cliproxy:a1 in auth.profiles & auth.order.
    const [anthOk] = await callOnboardAuthRemove({ profileId: "anthropic:default" });
    expect(anthOk).toBe(true);
    const cfgMid = readRawConfig() as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown>; order?: Record<string, string[]> };
    };
    expect(cfgMid.models?.providers?.anthropic).toBeDefined();
    expect(cfgMid.auth?.profiles?.["anthropic:default"]).toBeUndefined();
    expect(cfgMid.auth?.profiles?.["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(cfgMid.auth?.order?.anthropic).toEqual(["anthropic:via:cliproxy:a1"]);

    // Disconnecting cliproxy removes cliproxy:default, anthropic:via:cliproxy:a1, auth.order.anthropic, and models.providers.cliproxy.
    const [askOk, , askErr] = await callOnboardAuthRemove({
      profileId: "cliproxy:default",
      removeDerivedCount: 1,
    });
    expect(askOk).toBe(false);
    expect(askErr?.code).toBe("config_entries_remove_confirm");
    const expectedEntries = (askErr?.details as { configEntries?: string[] })?.configEntries ?? [];
    expect(expectedEntries).toEqual([
      "models.providers.cliproxy",
      "auth.profiles.anthropic:via:cliproxy:a1",
      "auth.profiles.cliproxy:default",
      "auth.order.anthropic",
    ]);

    const [routerOk] = await callOnboardAuthRemove({
      profileId: "cliproxy:default",
      removeDerivedCount: 1,
      confirmConfigEntries: expectedEntries,
    });
    expect(routerOk).toBe(true);
    const cfgEnd = readRawConfig() as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown>; order?: Record<string, unknown> };
    };
    expect(cfgEnd.models?.providers?.cliproxy).toBeUndefined();
    expect(cfgEnd.models?.providers?.anthropic).toBeDefined();
    expect(cfgEnd.auth?.profiles?.["cliproxy:default"]).toBeUndefined();
    expect(cfgEnd.auth?.profiles?.["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(cfgEnd.auth?.order).toBeUndefined();
  });

  it("curated provider with models.providers.<id> in 1p.json removes its 1p.json entries and models.json block on last-account disconnect", async () => {
    const canonicalAuthDir = resolvePlayerOneCanonicalAuthDir();
    writeRawConfig({
      models: {
        providers: {
          anthropic: providerBlock("claude-sonnet-5-5", "https://api.anthropic.com") as never,
        },
      },
      auth: {
        profiles: {
          "anthropic:default": { provider: "anthropic", mode: "oauth" },
        },
      },
    });
    writeAuthProfiles(
      {
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "fixture-anth" }, // secret-scan-ok -- inert fixture
      },
      canonicalAuthDir,
    );
    upsertProvider(
      { id: "anthropic", type: "anthropic", baseUrl: "https://api.anthropic.com", enabled: true, discovery: false },
      "connect",
    );
    writeModelsJson({ anthropic: providerBlock("claude-sonnet-5-5", "https://api.anthropic.com") }, mainAgentDir);

    const [askOk, , askErr] = await callOnboardAuthRemove({ profileId: "anthropic:default" });
    expect(askOk).toBe(false);
    expect(askErr?.code).toBe("config_entries_remove_confirm");

    const [ok] = await callOnboardAuthRemove({
      profileId: "anthropic:default",
      confirmConfigEntries: ["models.providers.anthropic", "auth.profiles.anthropic:default"],
    });
    expect(ok).toBe(true);
    const cfgAfter = readRawConfig() as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown> };
    };
    expect(cfgAfter.models?.providers?.anthropic).toBeUndefined();
    expect(cfgAfter.auth?.profiles?.["anthropic:default"]).toBeUndefined();
    expect(getProvider("anthropic")).toBeUndefined();
    expect(readModelsJsonProviders(mainAgentDir).anthropic).toBeUndefined();
  });
});
