import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAuthProfileOrderForUse } from "../agents/auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../agents/auth-profiles/store.js";
import { evaluateAvailability } from "../agents/availability/evaluate.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type PlayerOneConfig,
} from "../config/config.js";
import { clearPluginManifestRegistryCache } from "./manifest-registry.js";
import {
  clearOperatorPluginRegistrations,
  recordOperatorPluginRegistration,
} from "./operator-extensions/registration-state.js";
import { setOperatorExtensionsForTest } from "./operator-extensions/state.js";
import {
  clearActiveProviderManifestsCacheForTests,
  getActiveProviderManifestSelectionCountForTests,
  isProviderExtensionInstalled,
  resolveRouterManagementOwner,
  selectActiveProviderManifestRecords,
} from "./providers.js";
import { uninstallPlugin } from "./uninstall.js";

function writeProviderPlugin(params: {
  dir: string;
  id: string;
  providers?: string[];
  providerAttachments?: string[];
  credKind?: "api_key" | "oauth";
  routerUsageProvider?: string;
}) {
  fs.mkdirSync(params.dir, { recursive: true });
  fs.writeFileSync(
    path.join(params.dir, "package.json"),
    JSON.stringify({
      name: params.id,
      version: "1.0.0",
      type: "module",
      main: "./index.js",
      "player-one": { extensions: ["./index.js"] },
    }),
  );
  fs.writeFileSync(path.join(params.dir, "index.js"), "export default { register() {} };\n");
  const providers = params.providers ?? [];
  const manifest: Record<string, unknown> = {
    id: params.id,
    name: params.id,
    configSchema: { type: "object", additionalProperties: false, properties: {} },
    providers,
    ...(params.providerAttachments ? { providerAttachments: params.providerAttachments } : {}),
    ...(providers.length > 0
      ? {
          providerAuthChoices: providers.map((providerId) => ({
            id: `${providerId}-auth`,
            provider: providerId,
            kind: params.credKind ?? "api_key",
          })),
        }
      : {}),
    ...(params.routerUsageProvider
      ? {
          providerUsage: {
            [params.routerUsageProvider]: {
              displayName: params.id,
              authMode: "router-management",
            },
          },
        }
      : {}),
  };
  fs.writeFileSync(path.join(params.dir, "1p.plugin.json"), JSON.stringify(manifest, null, 2));
}

describe("active provider manifest snapshot memoization", () => {
  let tmpRoot: string;
  let stateDir: string;
  let bundledDir: string;
  let extensionsDir: string;
  let agentDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "providers-installed-cache-"));
    stateDir = path.join(tmpRoot, "state");
    bundledDir = path.join(tmpRoot, "bundled");
    extensionsDir = path.join(stateDir, "extensions");
    agentDir = path.join(stateDir, "agents", "default", "agent");
    fs.mkdirSync(bundledDir, { recursive: true });
    fs.mkdirSync(extensionsDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });

    savedEnv = {
      PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
      PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
      PLAYER_ONE_BUNDLED_PLUGINS_DIR: process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR,
      PLAYER_ONE_DISABLE_PLUGIN_MANIFEST_CACHE: process.env.PLAYER_ONE_DISABLE_PLUGIN_MANIFEST_CACHE,
      PLAYER_ONE_PLUGIN_MANIFEST_CACHE_MS: process.env.PLAYER_ONE_PLUGIN_MANIFEST_CACHE_MS,
      PLAYER_ONE_AUTH_SINGLE_STORE: process.env.PLAYER_ONE_AUTH_SINGLE_STORE,
    };
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
    process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = bundledDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    delete process.env.PLAYER_ONE_DISABLE_PLUGIN_MANIFEST_CACHE;
    delete process.env.PLAYER_ONE_PLUGIN_MANIFEST_CACHE_MS;

    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearPluginManifestRegistryCache();
    clearOperatorPluginRegistrations();
    setOperatorExtensionsForTest(null);
    clearActiveProviderManifestsCacheForTests();
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearPluginManifestRegistryCache();
    clearOperatorPluginRegistrations();
    setOperatorExtensionsForTest(null);
    clearActiveProviderManifestsCacheForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("memoizes repeated isProviderExtensionInstalled lookups to a single manifest selection", () => {
    writeProviderPlugin({
      dir: path.join(bundledDir, "openai"),
      id: "openai",
      providers: ["openai"],
      credKind: "api_key",
    });
    const cfg: PlayerOneConfig = { plugins: { enabled: true } };
    setRuntimeConfigSnapshot(cfg);
    clearActiveProviderManifestsCacheForTests();

    for (let i = 0; i < 50; i += 1) {
      expect(isProviderExtensionInstalled("openai", "api_key")).toBe(true);
      expect(isProviderExtensionInstalled("openai", "oauth")).toBe(false);
      expect(isProviderExtensionInstalled("anthropic", "oauth")).toBe(false);
    }

    expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);
  });

  it("drops immediately on config reload (setRuntimeConfigSnapshot / clearConfigCache) and flips installed verdict", () => {
    const customDir = path.join(extensionsDir, "acme-ext");
    writeProviderPlugin({
      dir: customDir,
      id: "acme-ext",
      providers: ["acme-provider"],
      credKind: "api_key",
    });

    const enabledCfg: PlayerOneConfig = {
      plugins: {
        enabled: true,
        entries: { "acme-ext": { enabled: true } },
      },
    };
    setRuntimeConfigSnapshot(enabledCfg);
    clearActiveProviderManifestsCacheForTests();

    expect(isProviderExtensionInstalled("acme-provider", "api_key")).toBe(true);
    expect(isProviderExtensionInstalled("acme-provider", "api_key")).toBe(true);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);

    // Config reload disabling the plugin drops the memo immediately on the next call.
    const disabledCfg: PlayerOneConfig = {
      plugins: {
        enabled: true,
        entries: { "acme-ext": { enabled: false } },
      },
    };
    setRuntimeConfigSnapshot(disabledCfg);
    expect(isProviderExtensionInstalled("acme-provider", "api_key")).toBe(false);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);

    // Explicit clearConfigCache (as on SIGUSR1 / reload) also drops the memo.
    clearConfigCache();
    expect(isProviderExtensionInstalled("acme-provider", "api_key")).toBe(false);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(3);
  });

  it("drops immediately on plugin install and uninstall via uninstallPlugin", async () => {
    const pluginId = "acme-custom-ext";
    const pluginDir = path.join(extensionsDir, pluginId);
    const baseCfg: PlayerOneConfig = {
      plugins: {
        enabled: true,
        entries: { [pluginId]: { enabled: true } },
        installs: {
          [pluginId]: {
            source: "npm",
            installPath: pluginDir,
          },
        },
      },
    };
    setRuntimeConfigSnapshot(baseCfg);
    clearActiveProviderManifestsCacheForTests();

    expect(isProviderExtensionInstalled("acme-custom", "api_key")).toBe(false);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);

    // Install plugin on disk and clear manifest registry cache (as install flows do).
    writeProviderPlugin({
      dir: pluginDir,
      id: pluginId,
      providers: ["acme-custom"],
      credKind: "api_key",
    });
    clearPluginManifestRegistryCache();

    expect(isProviderExtensionInstalled("acme-custom", "api_key")).toBe(true);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);

    // Uninstall via uninstallPlugin: clears manifest registry cache immediately even before config reload.
    const uninstalled = await uninstallPlugin({
      config: baseCfg,
      pluginId,
      deleteFiles: true,
      extensionsDir,
    });
    expect(uninstalled.ok).toBe(true);
    expect(isProviderExtensionInstalled("acme-custom", "api_key")).toBe(false);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(3);
  });

  it("stops offering accounts of an uninstalled provider extension on the very next call", () => {
    const codexDir = path.join(bundledDir, "openai-codex");
    const cfg: PlayerOneConfig = { plugins: { enabled: true } };
    setRuntimeConfigSnapshot(cfg);
    clearActiveProviderManifestsCacheForTests();

    writeProviderPlugin({
      dir: codexDir,
      id: "openai-codex",
      providers: ["openai-codex"],
      credKind: "oauth",
    });
    clearPluginManifestRegistryCache();

    expect(isProviderExtensionInstalled("openai-codex", "oauth")).toBe(true);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);

    const store = {
      version: 1,
      profiles: {
        "openai-codex:sub": {
          type: "oauth" as const,
          provider: "openai-codex",
          access: "fixture-access-token", // secret-scan-ok
          refresh: "fixture-refresh-token", // secret-scan-ok
          expires: Date.now() + 3_600_000,
        },
      },
    };
    saveAuthProfileStore(store, agentDir);

    const orderInstalled = resolveAuthProfileOrderForUse({
      cfg,
      store,
      provider: "openai-codex",
      routableFor: "chat",
    });
    expect(orderInstalled.order).toContain("openai-codex:sub");
    const verdictInstalled = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "openai-codex", model: "gpt-5.4" }, caller: "automatic" },
      {
        store,
        providers: [],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
      },
    );
    expect(verdictInstalled.automatic).toBe(true);
    // Repeated checks during order + availability reused the single memoized manifest snapshot.
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);

    // Remove the provider extension and flush the manifest registry cache.
    fs.rmSync(codexDir, { recursive: true, force: true });
    clearPluginManifestRegistryCache();

    expect(isProviderExtensionInstalled("openai-codex", "oauth")).toBe(false);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);

    const orderUninstalled = resolveAuthProfileOrderForUse({
      cfg,
      store,
      provider: "openai-codex",
      routableFor: "chat",
    });
    expect(orderUninstalled.order).not.toContain("openai-codex:sub");
    const verdictUninstalled = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "openai-codex", model: "gpt-5.4" }, caller: "automatic" },
      {
        store,
        providers: [],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
      },
    );
    expect(verdictUninstalled.automatic).toBe(false);
    expect(verdictUninstalled.reason).toBe("extension_not_installed");
  });

  it("drops immediately on operator registration changes while keeping declared router guards unfiltered", () => {
    writeProviderPlugin({
      dir: path.join(bundledDir, "cliproxy"),
      id: "cliproxy",
      providers: ["cliproxy"],
      credKind: "api_key",
      routerUsageProvider: "cliproxy",
    });

    const opRoot = path.join(tmpRoot, "operator-ext", "op-router");
    writeProviderPlugin({
      dir: opRoot,
      id: "op-router",
      providers: ["op-custom"],
      providerAttachments: ["cliproxy"],
      credKind: "api_key",
    });
    setOperatorExtensionsForTest({
      dirs: [path.join(tmpRoot, "operator-ext")],
      packages: [
        {
          id: "op-router",
          version: "1.0.0",
          gatewayRange: ">=0.0.0",
          root: opRoot,
          forceLoadAdd: [],
          forceLoadReplace: [],
          skillsDir: null,
          skillDataDir: null,
          hasCode: true,
          providers: ["op-custom"],
          rangeChecked: false,
        },
      ],
      refused: [],
    });
    setRuntimeConfigSnapshot({ plugins: { enabled: true } });
    clearActiveProviderManifestsCacheForTests();

    // Operator extension recorded with empty registration: not installed, and fail-closed router guard refuses key handover.
    recordOperatorPluginRegistration({
      pluginId: "op-router",
      rootDir: opRoot,
      providers: [],
      providerReplaces: [],
      providerAttachments: [],
    });
    expect(isProviderExtensionInstalled("op-custom", "api_key")).toBe(false);
    expect(resolveRouterManagementOwner({ provider: "cliproxy" })).toBeUndefined();
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);

    // Registering the provider drops the memo and flips isProviderExtensionInstalled to true on the next call.
    recordOperatorPluginRegistration({
      pluginId: "op-router",
      rootDir: opRoot,
      providers: ["op-custom"],
      providerReplaces: [],
      providerAttachments: [],
    });
    expect(isProviderExtensionInstalled("op-custom", "api_key")).toBe(true);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);

    // Clearing registration drops the memo again and flips back to false while router guard stays fail-closed.
    recordOperatorPluginRegistration({
      pluginId: "op-router",
      rootDir: opRoot,
      providers: [],
      providerReplaces: [],
      providerAttachments: [],
    });
    expect(isProviderExtensionInstalled("op-custom", "api_key")).toBe(false);
    expect(resolveRouterManagementOwner({ provider: "cliproxy" })).toBeUndefined();
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(3);
  });

  describe("plugins block keying", () => {
    function pluginsStringifyCalls(spy: { mock: { calls: unknown[][] } }, plugins: unknown): number {
      return spy.mock.calls.filter((call) => call[0] === plugins).length;
    }

    it("keys the pinned runtime snapshot on the plugins reference without serialising it", () => {
      writeProviderPlugin({ dir: path.join(bundledDir, "openai"), id: "openai", providers: ["openai"] });
      const plugins = { enabled: true, entries: { openai: { enabled: true } } };
      setRuntimeConfigSnapshot({ plugins });
      clearActiveProviderManifestsCacheForTests();

      const spy = vi.spyOn(JSON, "stringify");
      try {
        for (let i = 0; i < 5; i += 1) {
          isProviderExtensionInstalled("openai", "api_key");
        }
        expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);
        expect(pluginsStringifyCalls(spy, plugins)).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it("still serialises the plugins block for an explicit config", () => {
      writeProviderPlugin({ dir: path.join(bundledDir, "openai"), id: "openai", providers: ["openai"] });
      const plugins = { enabled: true, entries: { openai: { enabled: true } } };
      const config: PlayerOneConfig = { plugins };
      clearActiveProviderManifestsCacheForTests();

      const spy = vi.spyOn(JSON, "stringify");
      try {
        selectActiveProviderManifestRecords({ config });
        selectActiveProviderManifestRecords({ config });
        expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);
        expect(pluginsStringifyCalls(spy, plugins)).toBe(2);
        // An equal-by-value config built afresh still hits the explicit-config memo.
        selectActiveProviderManifestRecords({ config: { plugins: structuredClone(plugins) } });
        expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });

    it("does not serve a pinned entry to an explicit config or the reverse", () => {
      writeProviderPlugin({ dir: path.join(bundledDir, "openai"), id: "openai", providers: ["openai"] });
      const plugins = { enabled: true, entries: { openai: { enabled: true } } };
      setRuntimeConfigSnapshot({ plugins });
      clearActiveProviderManifestsCacheForTests();

      selectActiveProviderManifestRecords();
      selectActiveProviderManifestRecords({ config: { plugins } });
      expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);
      selectActiveProviderManifestRecords();
      expect(getActiveProviderManifestSelectionCountForTests()).toBe(3);
    });

    it("drops the pinned memo when the snapshot is swapped for one with an equal plugins block", () => {
      writeProviderPlugin({ dir: path.join(bundledDir, "openai"), id: "openai", providers: ["openai"] });
      const plugins = { enabled: true, entries: { openai: { enabled: true } } };
      setRuntimeConfigSnapshot({ plugins });
      clearActiveProviderManifestsCacheForTests();

      isProviderExtensionInstalled("openai", "api_key");
      isProviderExtensionInstalled("openai", "api_key");
      expect(getActiveProviderManifestSelectionCountForTests()).toBe(1);

      setRuntimeConfigSnapshot({ plugins: structuredClone(plugins) });
      isProviderExtensionInstalled("openai", "api_key");
      expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);
      isProviderExtensionInstalled("openai", "api_key");
      expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);
    });
  });

  it("bypasses the memo when manifest caching is disabled via env", () => {
    writeProviderPlugin({
      dir: path.join(bundledDir, "openai"),
      id: "openai",
      providers: ["openai"],
      credKind: "api_key",
    });
    setRuntimeConfigSnapshot({ plugins: { enabled: true } });
    process.env.PLAYER_ONE_DISABLE_PLUGIN_MANIFEST_CACHE = "1";
    clearActiveProviderManifestsCacheForTests();

    expect(isProviderExtensionInstalled("openai", "api_key")).toBe(true);
    expect(isProviderExtensionInstalled("openai", "api_key")).toBe(true);
    expect(getActiveProviderManifestSelectionCountForTests()).toBe(2);
  });
});
