/**
 * T-1206 (Gate 2 of open-source provider extraction):
 * Proves that unmounting subscription extensions (`anthropic-subscription` and
 * `google-gemini-cli`) through the REAL extension manifest resolver (zero stubs
 * or mocks on `isProviderExtensionInstalled` or `loadPluginManifestRegistry`)
 * keeps `:via:cliproxy:*` router accounts for both providers routable, visible
 * as installed in `onboard.status`, and unpruned by `syncAdapterAccounts` and
 * `retireRouterLeftovers`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { isProviderExtensionInstalled as leafIsProviderExtensionInstalled } from "../../canon/provider-extension-installed.js";
import { clearConfigCache } from "../../config/config.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SKIP_WRITE, type mutateConfigFile } from "../../config/mutate.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import { loadOperatorExtensions } from "../../plugins/operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "../../plugins/operator-extensions/state.js";
// Importing `plugins/providers.js` wires the real manifest-backed resolver into
// `canon/provider-extension-installed.ts` (zero stubbing).
import { isProviderExtensionInstalled as manifestIsProviderExtensionInstalled } from "../../plugins/providers.js";
import { syncAdapterAccounts } from "../auth-profiles/adapter-sync.js";
import { checkOnboardStatus } from "../auth-profiles/onboard-status.js";
import { resolveAuthProfileEligibility, resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { retireRouterLeftovers } from "../auth-profiles/router-leftovers.js";
import { selectAuthProfile } from "../auth-profiles/select.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, OAuthCredential, VirtualAccountCredential } from "../auth-profiles/types.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { registerVirtualAccountProviders } from "../providers/virtual-account-models.js";
import { writeMigratedProfiles, writeVirtualAccountMigrationMarker } from "../routing/migration-redirects.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "../routing/router.js";
import { closeRoutingStore, readRoutingTable, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { evaluateAvailability } from "./evaluate.js";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const TEST_GATEWAY_VERSION = "4.0.65";
const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REPO_EXTENSIONS_ROOT = path.join(RUNTIME_ROOT, "extensions");
const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };

function chmodTree0755(dir: string, stopAt: string): void {
  if (process.platform === "win32") {
    return;
  }
  for (let cur = dir; cur !== stopAt && cur !== path.dirname(cur); cur = path.dirname(cur)) {
    fs.chmodSync(cur, 0o755);
  }
}

/**
 * Copy a real extension's manifest and package metadata from `runtime/extensions/<id>`
 * into `targetRoot/<id>` with strict 0755/0644 permissions (matching real operator/bundled roots).
 */
function stageRealExtensionManifest(extId: string, targetRoot: string): string {
  const srcDir = path.join(REPO_EXTENSIONS_ROOT, extId);
  const destDir = path.join(targetRoot, extId);
  fs.mkdirSync(destDir, { recursive: true });
  chmodTree0755(destDir, path.dirname(targetRoot));
  for (const filename of ["1p.plugin.json", "package.json", "index.ts"]) {
    const srcFile = path.join(srcDir, filename);
    if (!fs.existsSync(srcFile)) {
      continue;
    }
    const destFile = path.join(destDir, filename);
    fs.copyFileSync(srcFile, destFile);
    if (process.platform !== "win32") {
      fs.chmodSync(destFile, 0o644);
    }
  }
  if (process.platform !== "win32") {
    fs.chmodSync(destDir, 0o755);
  }
  return destDir;
}

function makeCliProxyAdapter(): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({
      provider: "anthropic",
      displayName: "Anthropic",
      windows: [],
    }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

function makeDirectOAuth(provider: string): OAuthCredential {
  return {
    type: "oauth",
    provider,
    access: `${provider}-cached-access`, // secret-scan-ok: inert unit fixture
    refresh: `${provider}-refresh-token`, // secret-scan-ok: inert unit fixture
    expires: NOW + 3_600_000,
  };
}

function makeViaAccount(params: {
  provider: string;
  prefix: string;
  ref: string;
  servedModels: string[];
}): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: params.provider,
    key: "cliproxy-client-key", // secret-scan-ok: inert unit fixture
    keyRef: { ...KEY_REF },
    accountKind: "subscription",
    servedModels: params.servedModels,
    servedKinds: ["chat"],
    display: { plan: "subscription", status: "active" },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: params.prefix,
      ref: params.ref,
      label: "CLIProxyAPI",
    },
  };
}

function makeConfigHarness(initial: PlayerOneConfig) {
  const state = { config: structuredClone(initial), writes: 0 };
  const mutate = (async (mutator, opts) => {
    if (opts?.nothingToWrite?.(structuredClone(state.config))) {
      return SKIP_WRITE;
    }
    const draft = structuredClone(state.config);
    const out = await mutator(draft);
    if (out !== SKIP_WRITE) {
      state.config = draft;
      state.writes += 1;
    }
    return out;
  }) as typeof mutateConfigFile;
  return { state, mutate };
}

describe("T-1206: router accounts remain routable and unpruned when subscription extensions unmount through the real manifest resolver", () => {
  let tmpRoot: string;
  let stateDir: string;
  let agentDir: string;
  let configPath: string;
  let bundledRoot: string;
  let operatorRoot: string;

  function mountOperatorRoot(): void {
    const loaded = loadOperatorExtensions({
      dirs: [operatorRoot],
      gatewayVersion: TEST_GATEWAY_VERSION,
      trustedUid: process.getuid?.() ?? 0,
      bundledSkills: new Set(),
    });
    expect(loaded.refused).toEqual([]);
    setOperatorExtensionsForTest(loaded);
    clearPluginManifestRegistryCache();
  }

  function primeCatalog(): void {
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/claude-opus-5-5", "google-gemini-cli/gemini-2.5-pro"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "claude-opus-5-5"],
        ["google-gemini-cli", "gemini-2.5-pro"],
      ]),
      signature: "t1206-real-manifest-proof",
    };
  }

  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t1206-real-manifest-"));
    if (process.platform !== "win32") {
      fs.chmodSync(tmpRoot, 0o755);
    }
    stateDir = path.join(tmpRoot, "state");
    configPath = path.join(stateDir, "1p.json");
    bundledRoot = path.join(tmpRoot, "bundled-extensions");
    operatorRoot = path.join(tmpRoot, "operator-extensions");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(bundledRoot, { recursive: true });
    fs.mkdirSync(operatorRoot, { recursive: true });
    if (process.platform !== "win32") {
      fs.chmodSync(bundledRoot, 0o755);
      fs.chmodSync(operatorRoot, 0o755);
    }
    fs.writeFileSync(configPath, JSON.stringify({}), "utf8");

    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("PLAYER_ONE_BUNDLED_PLUGINS_DIR", bundledRoot);
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    vi.stubEnv("HOME", tmpRoot);
    vi.stubEnv("USERPROFILE", tmpRoot);

    agentDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(agentDir, { recursive: true });
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);

    clearConfigCache();
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
    flushRouterCaches();
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountAdaptersForTests();

    // Stage real bundled bases (`anthropic`, `google`, `cliproxy`) and real detachable
    // subscription extensions (`anthropic-subscription`, `google-gemini-cli`) in the operator root.
    stageRealExtensionManifest("anthropic", bundledRoot);
    stageRealExtensionManifest("google", bundledRoot);
    stageRealExtensionManifest("cliproxy", bundledRoot);
    stageRealExtensionManifest("anthropic-subscription", operatorRoot);
    stageRealExtensionManifest("google-gemini-cli", operatorRoot);
    mountOperatorRoot();
  });

  afterEach(() => {
    setOperatorExtensionsForTest(null);
    clearPluginManifestRegistryCache();
    clearConfigCache();
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    closeProvidersStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
    vi.unstubAllEnvs();
    setLoggerOverride(null);
    resetLogger();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("unmounts anthropic-subscription and google-gemini-cli via real manifests while keeping their via:cliproxy router accounts routable, installed in onboard.status, and unpruned", async () => {
    // Phase 0 (mounted): confirm the real manifest resolver sees both subscription extensions installed.
    expect(manifestIsProviderExtensionInstalled("anthropic", "api_key")).toBe(true);
    expect(manifestIsProviderExtensionInstalled("anthropic", "oauth")).toBe(true);
    expect(manifestIsProviderExtensionInstalled("anthropic", "token")).toBe(true);
    expect(manifestIsProviderExtensionInstalled("google-gemini-cli")).toBe(true);
    expect(manifestIsProviderExtensionInstalled("google-gemini-cli", "oauth")).toBe(true);
    expect(manifestIsProviderExtensionInstalled("cliproxy")).toBe(true);

    expect(leafIsProviderExtensionInstalled("anthropic", "oauth")).toBe(true);
    expect(leafIsProviderExtensionInstalled("google-gemini-cli")).toBe(true);
    expect(leafIsProviderExtensionInstalled("google-gemini-cli", "oauth")).toBe(true);

    // Seed a non-secret fixture store with both direct subscription profiles and :via:cliproxy:* router accounts.
    const initialStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "cliproxy-client-key", // secret-scan-ok: inert unit fixture
          keyRef: { ...KEY_REF },
        },
        "anthropic:oauth": makeDirectOAuth("anthropic"),
        "anthropic:via:cliproxy:a1": makeViaAccount({
          provider: "anthropic",
          prefix: "a1",
          ref: "auth_claude_1",
          servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
        }),
        "google-gemini-cli:default": makeDirectOAuth("google-gemini-cli"),
        "google-gemini-cli:via:cliproxy:a2": makeViaAccount({
          provider: "google-gemini-cli",
          prefix: "a2",
          ref: "auth_gemini_cli_2",
          servedModels: ["gemini-2.5-pro"],
        }),
      },
      accountPlace: {
        "anthropic:oauth": "routable",
        "anthropic:via:cliproxy:a1": "routable",
        "google-gemini-cli:default": "routable",
        "google-gemini-cli:via:cliproxy:a2": "routable",
      },
    };
    saveAuthProfileStore(initialStore, agentDir);
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "google-gemini-cli", type: "google-gemini-cli", enabled: true, discovery: false }, "operator");

    const poolAccounts = [
      "anthropic:oauth",
      "anthropic:via:cliproxy:a1",
      "google-gemini-cli:default",
      "google-gemini-cli:via:cliproxy:a2",
    ];
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: poolAccounts,
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: poolAccounts,
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({
      providerOrder: ["cliproxy", "anthropic", "google-gemini-cli"],
      default: { models: ["google-gemini-cli/gemini-2.5-pro", "anthropic/claude-opus-5-5"] },
    });
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "cliproxy:a2": "google-gemini-cli:via:cliproxy:a2",
    });
    writeVirtualAccountMigrationMarker({ version: 1, completedAt: NOW, migratedCount: 2 });
    registerVirtualAccountAdapter(makeCliProxyAdapter());

    // Phase 1 (unmounted): physically remove both subscription extension folders from the operator root
    // and reload the real operator extensions + manifest registry.
    fs.rmSync(path.join(operatorRoot, "anthropic-subscription"), { recursive: true, force: true });
    fs.rmSync(path.join(operatorRoot, "google-gemini-cli"), { recursive: true, force: true });
    mountOperatorRoot();
    flushRouterCaches();
    primeCatalog();

    // Confirm the REAL leaf manifest resolver (zero stubs) now reports both subscription extensions absent,
    // while bundled `anthropic` API-key and `cliproxy` remain installed.
    expect(leafIsProviderExtensionInstalled("anthropic", "api_key")).toBe(true);
    expect(leafIsProviderExtensionInstalled("anthropic", "oauth")).toBe(false);
    expect(leafIsProviderExtensionInstalled("anthropic", "token")).toBe(false);
    expect(leafIsProviderExtensionInstalled("google-gemini-cli")).toBe(false);
    expect(leafIsProviderExtensionInstalled("google-gemini-cli", "oauth")).toBe(false);
    expect(leafIsProviderExtensionInstalled("cliproxy")).toBe(true);

    // 1. Availability & routing on BOTH Default Pool and named pool: router accounts stay ready & routable.
    for (const poolId of ["default", "studio"] as const) {
      const anthropicVerdict = evaluateAvailability(
        {
          kind: "chat",
          modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
          poolId,
          caller: "automatic",
          now: NOW,
        },
        { store: initialStore, now: () => NOW },
      );
      expect(anthropicVerdict.reason, `anthropic pool=${poolId}`).toBe("ready");
      expect(anthropicVerdict.automatic, `anthropic auto pool=${poolId}`).toBe(true);
      expect(anthropicVerdict.pickable, `anthropic pickable pool=${poolId}`).toBe(true);
      expect(anthropicVerdict.readyProfiles, `anthropic ready pool=${poolId}`).toEqual(["anthropic:via:cliproxy:a1"]);
      expect(anthropicVerdict.accounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ profileId: "anthropic:oauth", status: "extension_not_installed" }),
          expect.objectContaining({ profileId: "anthropic:via:cliproxy:a1", status: "ready" }),
        ]),
      );

      const geminiVerdict = evaluateAvailability(
        {
          kind: "chat",
          modelRef: { provider: "google-gemini-cli", model: "gemini-2.5-pro" },
          poolId,
          caller: "automatic",
          now: NOW,
        },
        { store: initialStore, now: () => NOW },
      );
      expect(geminiVerdict.reason, `gemini pool=${poolId}`).toBe("ready");
      expect(geminiVerdict.automatic, `gemini auto pool=${poolId}`).toBe(true);
      expect(geminiVerdict.pickable, `gemini pickable pool=${poolId}`).toBe(true);
      expect(geminiVerdict.readyProfiles, `gemini ready pool=${poolId}`).toEqual(["google-gemini-cli:via:cliproxy:a2"]);
      expect(geminiVerdict.accounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ profileId: "google-gemini-cli:default", status: "extension_not_installed" }),
          expect.objectContaining({ profileId: "google-gemini-cli:via:cliproxy:a2", status: "ready" }),
        ]),
      );

      const auto = autoProvidersInRoutingOrder({} as PlayerOneConfig, { poolId });
      expect(auto.routable({ provider: "anthropic", model: "claude-opus-5-5" }), `auto anthropic pool=${poolId}`).toBe(
        true,
      );
      expect(
        auto.routable({ provider: "google-gemini-cli", model: "gemini-2.5-pro" }),
        `auto gemini pool=${poolId}`,
      ).toBe(true);

      const route = resolveRoute({ cfg: {} as PlayerOneConfig, context: { poolId } });
      expect(route.primary, `route primary pool=${poolId}`).toEqual({
        provider: "google-gemini-cli",
        model: "gemini-2.5-pro",
      });
      expect(route.fallbacks, `route fallbacks pool=${poolId}`).toContain("anthropic/claude-opus-5-5");
    }

    // 2. Eligibility, order, and selection exclude direct unmounted profiles and pick :via:cliproxy:* profiles.
    expect(
      resolveAuthProfileEligibility({
        store: initialStore,
        provider: "anthropic",
        profileId: "anthropic:oauth",
        now: NOW,
      }),
    ).toEqual({ eligible: false, reasonCode: "extension_not_installed" });
    expect(
      resolveAuthProfileEligibility({
        store: initialStore,
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        now: NOW,
      }),
    ).toEqual({ eligible: true, reasonCode: "ok" });
    expect(
      resolveAuthProfileEligibility({
        store: initialStore,
        provider: "google-gemini-cli",
        profileId: "google-gemini-cli:default",
        now: NOW,
      }),
    ).toEqual({ eligible: false, reasonCode: "extension_not_installed" });
    expect(
      resolveAuthProfileEligibility({
        store: initialStore,
        provider: "google-gemini-cli",
        profileId: "google-gemini-cli:via:cliproxy:a2",
        now: NOW,
      }),
    ).toEqual({ eligible: true, reasonCode: "ok" });

    expect(
      resolveAuthProfileOrder({
        store: initialStore,
        provider: "anthropic",
        poolId: "default",
        routableFor: "chat",
        now: NOW,
      }),
    ).toEqual(["anthropic:via:cliproxy:a1"]);
    expect(
      resolveAuthProfileOrder({
        store: initialStore,
        provider: "google-gemini-cli",
        poolId: "default",
        routableFor: "chat",
        now: NOW,
      }),
    ).toEqual(["google-gemini-cli:via:cliproxy:a2"]);

    expect(
      selectAuthProfile({
        store: initialStore,
        provider: "anthropic",
        poolId: "default",
        routableFor: "chat",
        now: NOW,
      }).profileId,
    ).toBe("anthropic:via:cliproxy:a1");
    expect(
      selectAuthProfile({
        store: initialStore,
        provider: "google-gemini-cli",
        poolId: "default",
        routableFor: "chat",
        now: NOW,
      }).profileId,
    ).toBe("google-gemini-cli:via:cliproxy:a2");

    // 3. Virtual model registration still registers models for both providers when direct extensions are absent.
    const registeredProviders = new Map<string, string[]>();
    const registerProvider = vi.fn((provider: unknown, config?: { models?: Array<{ id: string }> }) => {
      if (typeof provider === "string") {
        registeredProviders.set(
          provider,
          (config?.models ?? []).map((m) => m.id),
        );
      }
    });
    registerVirtualAccountProviders(
      {
        registerProvider: registerProvider as unknown as Parameters<
          typeof registerVirtualAccountProviders
        >[0]["registerProvider"],
        getAll: () => [],
      },
      initialStore,
    );
    expect(registeredProviders.get("anthropic")).toEqual(
      expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5"]),
    );
    expect(registeredProviders.get("google-gemini-cli")).toEqual(expect.arrayContaining(["gemini-2.5-pro"]));

    // 4. `checkOnboardStatus` (with NO `activePlugins` override — real manifest resolver) marks direct
    // subscription accounts `extension_not_installed` while keeping both `:via:cliproxy:*` rows `installed`.
    const onboard = checkOnboardStatus(stateDir);
    const anthropicDirectRow = onboard.providers.find((row) => row.id === "anthropic:oauth");
    const anthropicViaRow = onboard.providers.find((row) => row.id === "anthropic:via:cliproxy:a1");
    const geminiDirectRow = onboard.providers.find((row) => row.id === "google-gemini-cli:default");
    const geminiViaRow = onboard.providers.find((row) => row.id === "google-gemini-cli:via:cliproxy:a2");

    expect(anthropicDirectRow?.extensionStatus).toBe("extension_not_installed");
    expect(geminiDirectRow?.extensionStatus).toBe("extension_not_installed");
    expect(anthropicViaRow?.extensionStatus).toBe("installed");
    expect(anthropicViaRow?.missingExtensionHint).toBeUndefined();
    expect(geminiViaRow?.extensionStatus).toBe("installed");
    expect(geminiViaRow?.missingExtensionHint).toBeUndefined();

    // 5. `syncAdapterAccounts` keeps both `:via:cliproxy:*` profiles and leaves unmounted direct profiles unpruned.
    const syncRes = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots: [
        {
          provider: "anthropic",
          prefix: "a1",
          ref: "auth_claude_1",
          label: "CLIProxyAPI",
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
          servedKinds: ["chat"],
          display: { plan: "subscription", status: "active" },
          observedAt: NOW,
        },
        {
          provider: "google-gemini-cli",
          prefix: "a2",
          ref: "auth_gemini_cli_2",
          label: "CLIProxyAPI",
          accountKind: "subscription",
          servedModels: ["gemini-2.5-pro"],
          servedKinds: ["chat"],
          display: { plan: "subscription", status: "active" },
          observedAt: NOW,
        },
      ],
      now: () => NOW,
    });
    expect(syncRes?.removed).toEqual([]);
    const storeAfterSync = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(storeAfterSync.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(storeAfterSync.profiles["google-gemini-cli:via:cliproxy:a2"]).toBeDefined();
    expect(storeAfterSync.profiles["anthropic:oauth"]).toBeDefined();
    expect(storeAfterSync.profiles["google-gemini-cli:default"]).toBeDefined();

    // 6. `retireRouterLeftovers` cleans only migrated legacy stubs and never touches `<service>:via:cliproxy:*`
    // or unmounted direct profiles.
    const harness = makeConfigHarness({
      auth: {
        profiles: {
          "cliproxy:default": { provider: "cliproxy", mode: "api_key" },
          "cliproxy:a1": { provider: "cliproxy", mode: "api_key" },
          "cliproxy:a2": { provider: "cliproxy", mode: "api_key" },
          "anthropic:oauth": { provider: "anthropic", mode: "oauth" },
          "google-gemini-cli:default": { provider: "google-gemini-cli", mode: "oauth" },
        },
      },
    });
    const retired = await retireRouterLeftovers({
      singleStore: () => true,
      mutateConfig: harness.mutate,
      log: { info() {}, warn() {} },
    });
    expect(retired.stubIds).toEqual(["cliproxy:a1", "cliproxy:a2"]);
    expect(retired.providerOrder).toBe(true);
    expect(harness.state.config.auth?.profiles?.["cliproxy:default"]).toBeDefined();
    expect(harness.state.config.auth?.profiles?.["cliproxy:a1"]).toBeUndefined();
    expect(harness.state.config.auth?.profiles?.["cliproxy:a2"]).toBeUndefined();
    expect(readRoutingTable().providerOrder).toEqual(["anthropic", "google-gemini-cli"]);

    const storeAfterLeftovers = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(storeAfterLeftovers.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(storeAfterLeftovers.profiles["google-gemini-cli:via:cliproxy:a2"]).toBeDefined();
    expect(storeAfterLeftovers.profiles["anthropic:oauth"]).toBeDefined();
    expect(storeAfterLeftovers.profiles["google-gemini-cli:default"]).toBeDefined();

    // Phase 2 (negative control): unmount the `cliproxy` adapter and bundled manifest too.
    // Both `:via:cliproxy:*` router accounts must now report `extension_not_installed` and stop routing,
    // while `syncAdapterAccounts` becomes a strict no-op and never wipes stored profiles.
    clearVirtualAccountAdaptersForTests();
    fs.rmSync(path.join(bundledRoot, "cliproxy"), { recursive: true, force: true });
    clearPluginManifestRegistryCache();
    flushRouterCaches();
    primeCatalog();

    expect(leafIsProviderExtensionInstalled("cliproxy")).toBe(false);

    const claudeNoAdapter = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        poolId: "default",
        caller: "automatic",
        now: NOW,
      },
      { store: storeAfterLeftovers, now: () => NOW },
    );
    expect(claudeNoAdapter.reason).toBe("extension_not_installed");
    expect(claudeNoAdapter.readyProfiles).toEqual([]);

    const geminiNoAdapter = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "google-gemini-cli", model: "gemini-2.5-pro" },
        poolId: "default",
        caller: "automatic",
        now: NOW,
      },
      { store: storeAfterLeftovers, now: () => NOW },
    );
    expect(geminiNoAdapter.reason).toBe("extension_not_installed");
    expect(geminiNoAdapter.readyProfiles).toEqual([]);

    const routeNoAdapter = resolveRoute({ cfg: {} as PlayerOneConfig, context: { poolId: "default" } });
    expect(routeNoAdapter.source).toBe("none");
    expect(routeNoAdapter.primary).toBeUndefined();

    const onboardNoAdapter = checkOnboardStatus(stateDir);
    expect(onboardNoAdapter.providers.find((row) => row.id === "anthropic:via:cliproxy:a1")?.extensionStatus).toBe(
      "extension_not_installed",
    );
    expect(
      onboardNoAdapter.providers.find((row) => row.id === "google-gemini-cli:via:cliproxy:a2")?.extensionStatus,
    ).toBe("extension_not_installed");

    const syncNoAdapter = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots: [],
      now: () => NOW,
    });
    expect(syncNoAdapter).toBeUndefined();
    const storeAfterNoAdapterSync = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(storeAfterNoAdapterSync.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(storeAfterNoAdapterSync.profiles["google-gemini-cli:via:cliproxy:a2"]).toBeDefined();
  });
});
