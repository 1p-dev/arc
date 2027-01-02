/**
 * An empty linked router does not skip first-run provider setup only once its live model
 * list has been read without failure and came back empty (`hasEmptyDiscoveredModelList`
 * for that router and its address). Unread (e.g. cold restart), failed reads, a non-empty
 * model list, a changed address, a synced account behind it, an unlinked router, a free
 * trial, or an ordinary account all keep counting. Every row in `providers` and
 * `accountOrder` stays as it is.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { PLAYER_ONE_TRIAL_PROVIDER_ID } from "../../canon/player-one-plans.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import {
  forgetProviderDiscovery,
  hasDiscoveredModelList,
  hasEmptyDiscoveredModelList,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
} from "../providers/discovery-cache.js";
import { getCatalogChangeGeneration } from "../providers/events.js";
import { closeProvidersStore, getProvider, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { checkOnboardStatus } from "./onboard-status.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";

const ROUTER_PROFILE = "cliproxy:default";
const VIRTUAL_ACCOUNT_PROFILE = "anthropic:via:cliproxy:a1";
const ORDINARY_PROFILE = "anthropic:default";
const FREE_TRIAL_PROFILE = `${PLAYER_ONE_TRIAL_PROVIDER_ID}:plan-free-trial`;
const ROUTER_URL = "http://127.0.0.1:8317/v1";
const ROUTER_URL_MOVED = "http://127.0.0.1:9317/v1";
const ROUTER_KEY = "inert-router-client-key"; // secret-scan-ok: inert fixture
const ORDINARY_KEY = "inert-ordinary-account-key"; // secret-scan-ok: inert fixture
const TRIAL_KEY = "inert-free-trial-key"; // secret-scan-ok: inert fixture

const ROUTER_MODEL: ModelDefinitionConfig = {
  id: "claude-sonnet-4-5",
  name: "Claude Sonnet 4.5",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 64_000,
};

function makeVirtualAccount(connectionProfileId = ROUTER_PROFILE, extraDisplay?: Record<string, unknown>) {
  return {
    type: "api_key",
    provider: "anthropic",
    key: ROUTER_KEY,
    accountKind: "subscription",
    servedModels: ["claude-sonnet-4-5"],
    servedKinds: ["chat"],
    display: {
      email: "router-account@example.test", // pii-ok: fake
      plan: "pro",
      ...extraDisplay,
    },
    via: {
      adapter: "cliproxy",
      connectionProfileId,
      prefix: "a1",
      ref: "8640a1b2c3d4e5f6",
      label: "CLIProxyAPI",
    },
  };
}

describe("onboard.status: read-empty linked router does not skip first-run setup", () => {
  let tmpDir: string;
  let stateDir: string;
  let authDir: string;

  function writeStore(profiles: Record<string, unknown>, order?: Record<string, string[]>): void {
    clearRuntimeAuthProfileStoreSnapshots();
    fs.writeFileSync(
      path.join(authDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, profiles, ...(order ? { order } : {}) }),
      "utf-8",
    );
  }

  function seedRouter(opts: { linked: boolean; baseUrl?: string }): void {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: opts.baseUrl ?? ROUTER_URL,
        enabled: true,
        discovery: true,
        ...(opts.linked ? { meta: { routerPanel: { managementKeyVaultItemId: "linked-item-42" } } } : {}),
      },
      "seed",
    );
  }

  async function readRouter(
    opts: {
      models?: ModelDefinitionConfig[];
      fail?: "refused" | "error" | "throw";
      preserveManagementView?: boolean;
    } = {},
  ): Promise<void> {
    const record = getProvider("cliproxy");
    expect(record).toBeDefined();
    await refreshProviderDiscovery({
      providers: [record!],
      discover: {
        ollama: async () => [],
        openaiCompat: async (params) => {
          if (opts.fail === "throw") {
            throw new Error("timeout");
          }
          if (opts.fail === "refused") {
            params.onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
            return [];
          }
          if (opts.fail === "error") {
            params.onFailure?.({ kind: "error", detail: "HTTP 502" });
            return [];
          }
          return opts.models ?? [];
        },
      },
      resolveApiKeys: async () => ({ cliproxy: { apiKey: ROUTER_KEY, profileId: ROUTER_PROFILE } }),
      preserveManagementViewOnFailure: opts.preserveManagementView,
      ...(opts.preserveManagementView
        ? {
            readManagement: async () => ({ observedAt: Date.now(), accounts: [] }),
            syncDerived: async () => {},
          }
        : {}),
      now: Date.now(),
    });
  }

  beforeEach(() => {
    resetDiscoveryCacheForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-empty-linked-router-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf-8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  });

  afterEach(() => {
    resetDiscoveryCacheForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("router only, nothing stored: unread (restart) counts; twin read and empty shows setup and emits catalog change; synced account still counts", async () => {
    seedRouter({ linked: true });
    writeStore(
      { [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY } },
      { cliproxy: [ROUTER_PROFILE] },
    );

    // Cold / restart before any discovery read -> counts (no setup screen).
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL)).toBe(false);
    const unread = checkOnboardStatus(stateDir);
    expect(unread.hasCredentials).toBe(true);
    expect(unread.sources).toEqual([`profile:${ROUTER_PROFILE}`]);

    // Twin: live read succeeds with zero models -> leaves router key out, keeps providers/accountOrder, emits catalog change.
    const genBefore = getCatalogChangeGeneration();
    await readRouter({ models: [] });
    expect(getCatalogChangeGeneration()).toBe(genBefore + 1);
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL)).toBe(true);
    expect(hasDiscoveredModelList("cliproxy")).toBe(false);

    const empty = checkOnboardStatus(stateDir);
    expect(empty.hasCredentials).toBe(false);
    expect(empty.sources).toEqual([]);
    expect(empty.providers.map((row) => row.id)).toEqual([ROUTER_PROFILE]);
    expect(empty.providers[0]?.routerKeyLinked).toBe(true);
    expect(empty.accountOrder).toEqual({ cliproxy: [ROUTER_PROFILE] });

    // Repeat empty read at the same address does not emit a redundant catalog change.
    await readRouter({ models: [] });
    expect(getCatalogChangeGeneration()).toBe(genBefore + 1);

    // Twin: same read-empty linked router, differing only by one stored synced virtual account -> counts.
    writeStore(
      {
        [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
        [VIRTUAL_ACCOUNT_PROFILE]: makeVirtualAccount(),
      },
      { cliproxy: [ROUTER_PROFILE] },
    );

    const withSynced = checkOnboardStatus(stateDir);
    expect(withSynced.hasCredentials).toBe(true);
    expect(withSynced.sources).toEqual([`profile:${VIRTUAL_ACCOUNT_PROFILE}`]);
    expect(withSynced.providers.map((row) => row.id).toSorted()).toEqual(
      [ROUTER_PROFILE, VIRTUAL_ACCOUNT_PROFILE].toSorted(),
    );
    expect(withSynced.accountOrder).toEqual({ cliproxy: [ROUTER_PROFILE] });
  });

  it("failed read (error, refused, timeout) keeps counting; twin that reads empty shows setup, and a later failed read keeps the empty note", async () => {
    seedRouter({ linked: true });
    writeStore({ [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY } });

    for (const fail of ["error", "refused", "throw"] as const) {
      resetDiscoveryCacheForTests();
      await readRouter({ fail });
      expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL), fail).toBe(false);
      expect(checkOnboardStatus(stateDir).hasCredentials, fail).toBe(true);
    }

    // Twin: clean zero-model read marks it empty (including under preserveManagementViewOnFailure).
    resetDiscoveryCacheForTests();
    await readRouter({ models: [], preserveManagementView: true });
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL)).toBe(true);
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);

    // A failed read that follows neither sets nor clears the empty note.
    await readRouter({ fail: "error" });
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL)).toBe(true);
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);
  });

  it("clears the empty note when models arrive, when the router address changes, or on forgetProviderDiscovery", async () => {
    seedRouter({ linked: true });
    writeStore({ [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY } });

    await readRouter({ models: [] });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);

    // Address changes -> old empty note no longer matches, counts again until new address is read.
    seedRouter({ linked: true, baseUrl: ROUTER_URL_MOVED });
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL_MOVED)).toBe(false);
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(true);

    // Read empty at new address -> shows setup again; forgetProviderDiscovery clears it.
    await readRouter({ models: [] });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);
    forgetProviderDiscovery("cliproxy");
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL_MOVED)).toBe(false);
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(true);

    // Read empty again, then models arrive -> clears empty note and counts.
    await readRouter({ models: [] });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);
    await readRouter({ models: [ROUTER_MODEL] });
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL_MOVED)).toBe(false);
    expect(hasDiscoveredModelList("cliproxy")).toBe(true);
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(true);

    // Once models are cached, a subsequent empty answer does not mark empty, keeps counting, and reports no catalog change.
    const genAfterModels = getCatalogChangeGeneration();
    await readRouter({ models: [] });
    expect(getCatalogChangeGeneration()).toBe(genAfterModels);
    expect(hasEmptyDiscoveredModelList("cliproxy", ROUTER_URL_MOVED)).toBe(false);
    expect(hasDiscoveredModelList("cliproxy")).toBe(true);
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(true);
  });

  it("keeps counting a router without a linked management key even when read empty; twin with management key linked shows setup", async () => {
    writeStore({ [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY } });

    seedRouter({ linked: false });
    await readRouter({ models: [] });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(true);

    // Twin: identical read-empty router differing only in having its management key linked.
    seedRouter({ linked: true });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);
  });

  it("keeps counting when a free trial sits beside a read-empty linked router; twin without the trial does not count", async () => {
    seedRouter({ linked: true });
    await readRouter({ models: [] });

    writeStore({
      [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
      [FREE_TRIAL_PROFILE]: {
        type: "api_key",
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        key: TRIAL_KEY,
        metadata: { playerOnePlanId: "free-trial", playerOnePlanName: "Free trial" },
      },
    });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(true);

    // Twin: same read-empty linked router without the free trial.
    writeStore({
      [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
    });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);
  });

  it("keeps counting when an ordinary account sits beside a read-empty linked router; twin without it does not count", async () => {
    seedRouter({ linked: true });
    await readRouter({ models: [] });

    writeStore({
      [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
      [ORDINARY_PROFILE]: { type: "api_key", provider: "anthropic", key: ORDINARY_KEY },
    });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(true);

    // Twin: same read-empty linked router without the ordinary account.
    writeStore({
      [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
    });
    expect(checkOnboardStatus(stateDir).hasCredentials).toBe(false);
  });
});
