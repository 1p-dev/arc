/**
 * T-1213:
 * 1. Proves that an operator extension's manifest contributions (`connectCards`,
 *    `authKinds`, `providerSignIn`, `uiMeta`, `providerUsage`, `providerAuthEnvVars`,
 *    `providerReplaces`, `isProviderExtensionInstalled`, and `onboard.status`) count
 *    only when the extension actually registered its provider or attachment at
 *    runtime, while bundled behaviour stays unchanged.
 * 2. Proves that the real `anthropic-subscription` and `openai-codex` extensions
 *    load cleanly from an operator-extensions directory with real manifests at floor
 *    `>=4.0.68 <5.0.0` (and are refused at `4.0.67`), including when tenant plugins
 *    are disabled (`plugins.enabled: false`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { checkOnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { isProviderExtensionInstalled as leafIsProviderExtensionInstalled } from "../../canon/provider-extension-installed.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { clearPluginLoaderCache } from "../loader.js";
import { clearPluginManifestRegistryCache } from "../manifest-registry.js";
import {
  clearProviderRuntimeHookCache,
  resolveProviderMessagesForward,
  resolveProviderWebOAuthWithPlugin,
} from "../provider-runtime.js";
import {
  isProviderExtensionInstalled,
  resolveCliProjectionPluginScope,
  resolveProviderUsagePluginScope,
  resolveSignInPluginScopeForCapability,
  resolveUsageProvidersFromManifests,
} from "../providers.js";
import { resolveAvailableProviders } from "../providers.runtime.js";
import { loadOperatorExtensions } from "./load.js";
import { setOperatorExtensionsForTest } from "./state.js";

const uid = process.getuid?.() ?? 0;
const EMPTY_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REPO_EXTENSIONS_ROOT = path.join(RUNTIME_ROOT, "extensions");
const FLOOR_RANGE = ">=4.0.68 <5.0.0";
const GATEWAY_AT_FLOOR = "4.0.68";
const GATEWAY_BELOW_FLOOR = "4.0.67";

function chmodTree0755(dir: string, stopAt: string): void {
  if (process.platform === "win32") {
    return;
  }
  for (let cur = dir; cur !== stopAt && cur !== path.dirname(cur); cur = path.dirname(cur)) {
    fs.chmodSync(cur, 0o755);
  }
}

function writeTrustedFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o755);
  }
  fs.writeFileSync(filePath, content, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o644);
  }
}

function writeOperatorPackage(params: {
  parentDir: string;
  id: string;
  gateway?: string;
  manifest: Record<string, unknown>;
  code: string;
}): string {
  const root = path.join(params.parentDir, params.id);
  fs.mkdirSync(root, { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(root, 0o755);
  }
  writeTrustedFile(
    path.join(root, "1p.plugin.json"),
    JSON.stringify(
      {
        id: params.id,
        version: "2026.3.22",
        gateway: params.gateway ?? FLOOR_RANGE,
        configSchema: EMPTY_SCHEMA,
        ...params.manifest,
      },
      null,
      2,
    ),
  );
  writeTrustedFile(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: `@player-one-test/${params.id}`,
        "player-one": { extensions: ["./index.cjs"] },
      },
      null,
      2,
    ),
  );
  writeTrustedFile(path.join(root, "index.cjs"), params.code);
  return root;
}

/**
 * Copy a real extension from `runtime/extensions/<extId>` into `targetRoot/<extId>`,
 * skipping test files, with strict 0755/0644 permissions and optional manifest patch.
 */
function stageRealExtension(params: {
  extId: string;
  targetRoot: string;
  manifestOverride?: Record<string, unknown>;
}): string {
  const srcDir = path.join(REPO_EXTENSIONS_ROOT, params.extId);
  const destDir = path.join(params.targetRoot, params.extId);
  fs.mkdirSync(destDir, { recursive: true });
  chmodTree0755(destDir, path.dirname(params.targetRoot));

  const copyDir = (src: string, dest: string) => {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.name.endsWith(".test.ts") || entry.name === "node_modules") {
        continue;
      }
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        if (process.platform !== "win32") {
          fs.chmodSync(destPath, 0o755);
        }
        copyDir(srcPath, destPath);
      } else if (entry.isFile()) {
        if (entry.name === "1p.plugin.json" && params.manifestOverride) {
          const parsed = JSON.parse(fs.readFileSync(srcPath, "utf8")) as Record<string, unknown>;
          writeTrustedFile(destPath, `${JSON.stringify({ ...parsed, ...params.manifestOverride }, null, 2)}\n`);
        } else {
          fs.copyFileSync(srcPath, destPath);
          if (process.platform !== "win32") {
            fs.chmodSync(destPath, 0o644);
          }
        }
      }
    }
  };

  copyDir(srcDir, destDir);
  if (process.platform !== "win32") {
    fs.chmodSync(destDir, 0o755);
  }
  return destDir;
}

describe("operator extension registration gating and subscription add-on manifest proof (T-1213)", () => {
  let tmpRoot: string;
  let stateDir: string;
  let configPath: string;
  let bundledRoot: string;
  let operatorRoot: string;
  let agentDir: string;

  function mountOperatorDir(gatewayVersion = GATEWAY_AT_FLOOR) {
    const loaded = loadOperatorExtensions({
      dirs: [operatorRoot],
      gatewayVersion,
      trustedUid: uid,
      bundledSkills: new Set(),
    });
    setOperatorExtensionsForTest(loaded);
    clearPluginLoaderCache();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    return loaded;
  }

  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t1213-op-reg-"));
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
    clearRuntimeAuthProfileStoreSnapshots();
    clearPluginLoaderCache();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  });

  afterEach(() => {
    setOperatorExtensionsForTest(null);
    clearPluginLoaderCache();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    clearRuntimeAuthProfileStoreSnapshots();
    clearConfigCache();
    vi.unstubAllEnvs();
    setLoggerOverride(null);
    resetLogger();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const ATTACHMENT_MANIFEST = {
    providerAttachments: ["anthropic"],
    providerMessagesForward: true,
    providerUsage: { anthropic: { authMode: "oauth-accounts" } },
    providerSignIn: {
      anthropic: {
        webOAuth: true,
        accountIdentity: true,
        refreshOAuth: true,
        cliProjection: ["claude"],
      },
    },
    providerAuthEnvVars: { anthropic: ["ANTHROPIC_OAUTH_TOKEN"] },
    providerAuthChoices: [
      {
        provider: "anthropic",
        method: "setup-token",
        kind: "token",
        choiceId: "token",
        choiceLabel: "Anthropic token (paste setup-token)",
        groupId: "anthropic",
        groupLabel: "Anthropic",
      },
    ],
    connectCards: [
      {
        cardId: "claude-code",
        provider: "anthropic",
        title: "Claude Subscription",
        subtitle: "Sign in with your Claude Pro or Max account",
        auth: "oauth",
        quickAdd: true,
        quickAddOrder: 1,
        oauthProviderLabel: "Claude",
      },
    ],
    uiMeta: {
      anthropic: {
        headerChipMode: "usage",
      },
    },
  };

  it("shows connect card, authKinds, uiMeta, installed status, and onboard.status when an operator attachment registers", () => {
    stageRealExtension({ extId: "anthropic", targetRoot: bundledRoot });
    writeOperatorPackage({
      parentDir: operatorRoot,
      id: "test-anthropic-addon",
      manifest: ATTACHMENT_MANIFEST,
      code: `module.exports = {
        id: "test-anthropic-addon",
        name: "Test Anthropic Add-on",
        register(api) {
          api.registerProviderAttachment({
            providerId: "anthropic",
            auth: [{ id: "setup-token", label: "setup-token", kind: "token", run: async () => ({ profiles: [] }) }],
            usage: { authMode: "oauth-accounts" },
            webOAuth: { start: async () => ({ authorizeUrl: "https://example.invalid", state: "s" }), complete: async () => ({ profiles: [] }) },
          });
        },
      };`,
    });

    const loaded = mountOperatorDir();
    expect(loaded.refused).toEqual([]);

    const available = resolveAvailableProviders({ config: {} });
    const anthropic = available.find((entry) => entry.id === "anthropic");
    expect(anthropic).toBeDefined();
    expect(anthropic?.authKinds).toEqual(expect.arrayContaining(["api_key", "token", "oauth"]));
    expect(anthropic?.connectCards?.map((card) => card.cardId)).toContain("claude-code");
    expect(anthropic?.uiMeta?.headerChipMode).toBe("usage");

    expect(isProviderExtensionInstalled("anthropic", "api_key")).toBe(true);
    expect(isProviderExtensionInstalled("anthropic", "oauth")).toBe(true);
    expect(isProviderExtensionInstalled("anthropic", "token")).toBe(true);
    expect(leafIsProviderExtensionInstalled("anthropic", "oauth")).toBe(true);
    expect(resolveUsageProvidersFromManifests({ config: {} })).toContain("anthropic");

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:sub": {
          type: "oauth",
          provider: "anthropic",
          access: "test-access", // secret-scan-ok: inert unit fixture
          refresh: "test-refresh", // secret-scan-ok: inert unit fixture
          expires: Date.now() + 3_600_000,
        },
      },
    };
    saveAuthProfileStore(store, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();

    const onboard = checkOnboardStatus(stateDir);
    const row = onboard.providers.find((entry) => entry.id === "anthropic:sub");
    expect(row?.extensionStatus).toBe("installed");
    expect(row?.headerChipMode).toBe("usage");
  });

  it("hides connect card, authKinds, uiMeta, installed status, and onboard.status OAuth support when an operator attachment registers nothing", () => {
    stageRealExtension({ extId: "anthropic", targetRoot: bundledRoot });
    writeOperatorPackage({
      parentDir: operatorRoot,
      id: "test-anthropic-addon",
      manifest: ATTACHMENT_MANIFEST,
      code: `module.exports = {
        id: "test-anthropic-addon",
        name: "Test Anthropic Add-on",
        register() {
          // Intentionally registers nothing.
        },
      };`,
    });

    const loaded = mountOperatorDir();
    expect(loaded.refused).toEqual([]);

    // Cold manifest checks BEFORE resolveAvailableProviders runs must already reflect
    // the unregistered operator attachment via lazy operator registration lookup.
    expect(isProviderExtensionInstalled("anthropic", "api_key")).toBe(true);
    expect(isProviderExtensionInstalled("anthropic", "oauth")).toBe(false);
    expect(isProviderExtensionInstalled("anthropic", "token")).toBe(false);
    expect(leafIsProviderExtensionInstalled("anthropic", "oauth")).toBe(false);
    expect(resolveUsageProvidersFromManifests({ config: {} }) ?? []).not.toContain("anthropic");

    const available = resolveAvailableProviders({ config: {} });
    const anthropic = available.find((entry) => entry.id === "anthropic");
    expect(anthropic).toBeDefined();
    expect(anthropic?.authKinds).toEqual(["api_key"]);
    expect(anthropic?.connectCards?.map((card) => card.cardId) ?? []).not.toContain("claude-code");
    expect(anthropic?.uiMeta?.headerChipMode).not.toBe("usage");

    // Stored OAuth account reports extension_not_installed, and no extra env hints appear.
    vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "sk-ant-oat01-fixture"); // secret-scan-ok: inert unit fixture
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:sub": {
          type: "oauth",
          provider: "anthropic",
          access: "test-access", // secret-scan-ok: inert unit fixture
          refresh: "test-refresh", // secret-scan-ok: inert unit fixture
          expires: Date.now() + 3_600_000,
        },
      },
    };
    saveAuthProfileStore(store, agentDir);
    clearRuntimeAuthProfileStoreSnapshots();

    const onboard = checkOnboardStatus(stateDir);
    const row = onboard.providers.find((entry) => entry.id === "anthropic:sub");
    expect(row?.extensionStatus).toBe("extension_not_installed");
    expect(row?.missingExtensionHint).toMatch(/extension is not installed/i);
    expect(onboard.providers.some((entry) => entry.source === "env" && entry.id === "env:ANTHROPIC_OAUTH_TOKEN")).toBe(
      false,
    );
  });

  it("hides a standalone operator provider from providers.available, isProviderExtensionInstalled, and onboard.status env hints when it registers nothing (and shows them when it registers)", () => {
    stageRealExtension({ extId: "google", targetRoot: bundledRoot });
    const standaloneManifest = {
      providers: ["openai"],
      providerLabels: { openai: "Test OpenAI Operator" },
      providerUsage: { openai: { authMode: "oauth-accounts" } },
      providerSignIn: { openai: { refreshOAuth: true } },
      providerAuthEnvVars: { openai: ["OPENAI_API_KEY"] },
      providerAuthChoices: [
        {
          provider: "openai",
          method: "oauth",
          kind: "oauth",
          choiceId: "openai-oauth",
          choiceLabel: "Test OpenAI Operator",
          groupId: "openai",
          groupLabel: "OpenAI",
        },
      ],
      connectCards: [
        {
          cardId: "openai-operator",
          provider: "openai",
          title: "Test OpenAI Operator",
          auth: "oauth",
        },
      ],
    };

    writeOperatorPackage({
      parentDir: operatorRoot,
      id: "test-standalone-addon",
      manifest: standaloneManifest,
      code: `module.exports = {
        id: "test-standalone-addon",
        name: "Test Standalone Add-on",
        register() {
          // Intentionally registers nothing.
        },
      };`,
    });

    const loaded = mountOperatorDir();
    expect(loaded.refused).toEqual([]);

    expect(isProviderExtensionInstalled("openai")).toBe(false);
    expect(isProviderExtensionInstalled("openai", "oauth")).toBe(false);
    expect(leafIsProviderExtensionInstalled("openai")).toBe(false);
    expect(resolveUsageProvidersFromManifests({ config: {} }) ?? []).not.toContain("openai");

    const available = resolveAvailableProviders({ config: {} });
    expect(available.some((entry) => entry.id === "openai")).toBe(false);

    vi.stubEnv("OPENAI_API_KEY", "sk-fixture-not-real"); // secret-scan-ok: inert unit fixture
    const onboardOff = checkOnboardStatus(stateDir);
    expect(onboardOff.providers.some((entry) => entry.source === "env" && entry.id === "env:OPENAI_API_KEY")).toBe(
      false,
    );

    // Flip to a registered standalone operator provider (fresh folder so Node's require cache
    // does not reuse the unregistered .cjs module): card, installed, and env hint appear.
    fs.rmSync(path.join(operatorRoot, "test-standalone-addon"), { recursive: true, force: true });
    writeOperatorPackage({
      parentDir: operatorRoot,
      id: "test-standalone-addon-on",
      manifest: standaloneManifest,
      code: `module.exports = {
        id: "test-standalone-addon-on",
        name: "Test Standalone Add-on",
        register(api) {
          api.registerProvider({
            id: "openai",
            label: "Test OpenAI Operator",
            auth: [{ id: "oauth", label: "OAuth", kind: "oauth", run: async () => ({ profiles: [] }) }],
          });
        },
      };`,
    });
    const loadedOn = mountOperatorDir();
    expect(loadedOn.refused).toEqual([]);

    const availableOn = resolveAvailableProviders({ config: {} });
    expect(availableOn.some((entry) => entry.id === "openai")).toBe(true);
    expect(isProviderExtensionInstalled("openai", "oauth")).toBe(true);
    const onboardOn = checkOnboardStatus(stateDir);
    expect(onboardOn.providers.some((entry) => entry.source === "env" && entry.id === "env:OPENAI_API_KEY")).toBe(true);
  });

  it("does not suppress a bundled provider when an operator extension declaring providerReplaces registers nothing", () => {
    stageRealExtension({ extId: "anthropic", targetRoot: bundledRoot });
    writeOperatorPackage({
      parentDir: operatorRoot,
      id: "test-anthropic-replacer",
      manifest: {
        providers: ["anthropic"],
        providerReplaces: ["anthropic"],
        providerLabels: { anthropic: "Replaced Anthropic" },
      },
      code: `module.exports = {
        id: "test-anthropic-replacer",
        name: "Test Replacer",
        register() {
          // Intentionally registers nothing.
        },
      };`,
    });

    const loaded = mountOperatorDir();
    expect(loaded.refused).toEqual([]);

    const available = resolveAvailableProviders({ config: {} });
    const anthropic = available.find((entry) => entry.id === "anthropic");
    expect(anthropic).toBeDefined();
    expect(anthropic?.fromExtension).toBeUndefined();
    expect(anthropic?.authKinds).toContain("api_key");
    expect(isProviderExtensionInstalled("anthropic", "api_key")).toBe(true);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps bundled attachment behaviour unchanged when no operator extension overrides it",
    () => {
      stageRealExtension({ extId: "anthropic", targetRoot: bundledRoot });
      stageRealExtension({ extId: "anthropic-subscription", targetRoot: bundledRoot });

      const available = resolveAvailableProviders({ config: {} });
      const anthropic = available.find((entry) => entry.id === "anthropic");
      expect(anthropic).toBeDefined();
      expect(anthropic?.authKinds).toEqual(expect.arrayContaining(["api_key", "token", "oauth"]));
      expect(anthropic?.connectCards?.map((card) => card.cardId)).toContain("claude-code");
      expect(isProviderExtensionInstalled("anthropic", "oauth")).toBe(true);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "shadows a same-id bundled extension when an operator extension with that id loads and registers nothing",
    () => {
      stageRealExtension({ extId: "anthropic", targetRoot: bundledRoot });
      stageRealExtension({ extId: "anthropic-subscription", targetRoot: bundledRoot });
      stageRealExtension({ extId: "openai-codex", targetRoot: bundledRoot });

      writeOperatorPackage({
        parentDir: operatorRoot,
        id: "anthropic-subscription",
        manifest: ATTACHMENT_MANIFEST,
        code: `module.exports = { id: "anthropic-subscription", name: "Anthropic Subscription", register() {} };`,
      });
      writeOperatorPackage({
        parentDir: operatorRoot,
        id: "openai-codex",
        manifest: {
          providers: ["openai-codex"],
          providerLabels: { "openai-codex": "OpenAI Codex" },
          providerSignIn: { "openai-codex": { refreshOAuth: true } },
          connectCards: [{ cardId: "codex", provider: "openai-codex", title: "ChatGPT Subscription", auth: "oauth" }],
        },
        code: `module.exports = { id: "openai-codex", name: "OpenAI Codex", register() {} };`,
      });

      const loaded = mountOperatorDir();
      expect(loaded.refused).toEqual([]);

      const available = resolveAvailableProviders({ config: {} });
      const anthropic = available.find((entry) => entry.id === "anthropic");
      expect(anthropic?.authKinds).toEqual(["api_key"]);
      expect(anthropic?.connectCards?.map((card) => card.cardId) ?? []).not.toContain("claude-code");
      expect(available.some((entry) => entry.id === "openai-codex")).toBe(false);

      expect(isProviderExtensionInstalled("anthropic", "oauth")).toBe(false);
      expect(isProviderExtensionInstalled("openai-codex")).toBe(false);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "loads real anthropic-subscription and openai-codex from an operator dir at floor >=4.0.68 <5.0.0 and refuses 4.0.67",
    () => {
      // Only base bundled providers (`anthropic`, `openai`) are present — NO bundled
      // `anthropic-subscription` or `openai-codex`.
      stageRealExtension({ extId: "anthropic", targetRoot: bundledRoot });
      stageRealExtension({ extId: "openai", targetRoot: bundledRoot });

      stageRealExtension({
        extId: "anthropic-subscription",
        targetRoot: operatorRoot,
        manifestOverride: { gateway: FLOOR_RANGE },
      });
      stageRealExtension({
        extId: "openai-codex",
        targetRoot: operatorRoot,
        manifestOverride: { gateway: FLOOR_RANGE },
      });

      // Pre-floor gateway (4.0.67) must refuse both packages.
      const refusedAtPreFloor = loadOperatorExtensions({
        dirs: [operatorRoot],
        gatewayVersion: GATEWAY_BELOW_FLOOR,
        trustedUid: uid,
        bundledSkills: new Set(),
      });
      expect(refusedAtPreFloor.packages).toEqual([]);
      expect(
        refusedAtPreFloor.refused.map((r) => r.id ?? "").toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(["anthropic-subscription", "openai-codex"]);
      for (const refusal of refusedAtPreFloor.refused) {
        expect(refusal.reason).toContain(FLOOR_RANGE);
      }

      // Floor gateway (4.0.68) accepts both packages with code.
      const loadedAtFloor = mountOperatorDir(GATEWAY_AT_FLOOR);
      expect(loadedAtFloor.refused).toEqual([]);
      expect(loadedAtFloor.packages.map((pkg) => pkg.id)).toEqual(["anthropic-subscription", "openai-codex"]);
      expect(loadedAtFloor.packages.every((pkg) => pkg.hasCode && pkg.rangeChecked)).toBe(true);

      // Check both default config and `plugins.enabled: false` (operator extensions stay active).
      const defaultAvailable = resolveAvailableProviders({ config: {} });
      const defaultAnthropic = defaultAvailable.find((entry) => entry.id === "anthropic");
      expect(defaultAnthropic).toBeDefined();
      expect(defaultAnthropic?.authKinds).toEqual(expect.arrayContaining(["api_key", "token", "oauth"]));
      expect(defaultAnthropic?.connectCards?.map((card) => card.cardId)).toContain("claude-code");
      expect(defaultAnthropic?.uiMeta?.headerChipMode).toBe("usage");

      for (const cfg of [{}, { plugins: { enabled: false } }] satisfies PlayerOneConfig[]) {
        const available = resolveAvailableProviders({ config: cfg });
        const codex = available.find((entry) => entry.id === "openai-codex");
        expect(codex).toBeDefined();
        expect(codex?.fromExtension).toBe(true);
        expect(codex?.authKinds).toEqual(["oauth"]);
        expect(codex?.connectCards?.map((card) => card.cardId)).toContain("codex");

        expect(isProviderExtensionInstalled("anthropic", "oauth", { config: cfg })).toBe(true);
        expect(isProviderExtensionInstalled("anthropic", "token", { config: cfg })).toBe(true);
        expect(isProviderExtensionInstalled("openai-codex", "oauth", { config: cfg })).toBe(true);

        // Runtime sign-in, forwarding, CLI projection, and usage scopes all resolve from operator extensions.
        expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic", config: cfg })).toBeDefined();
        expect(resolveProviderMessagesForward({ provider: "anthropic", config: cfg })).toBeDefined();
        expect(resolveCliProjectionPluginScope({ harness: "claude", config: cfg })?.operatorIds).toContain(
          "anthropic-subscription",
        );
        expect(resolveProviderUsagePluginScope({ provider: "anthropic", config: cfg })?.operatorIds).toContain(
          "anthropic-subscription",
        );
        expect(resolveProviderUsagePluginScope({ provider: "openai-codex", config: cfg })?.operatorIds).toContain(
          "openai-codex",
        );
        expect(
          resolveSignInPluginScopeForCapability({
            provider: "openai-codex",
            capability: "refreshOAuth",
            config: cfg,
          })?.operatorIds,
        ).toContain("openai-codex");
      }
    },
  );
});
