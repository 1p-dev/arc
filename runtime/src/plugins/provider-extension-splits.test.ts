import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import chutesPlugin from "../../extensions/chutes/index.js";
import cliproxyPlugin from "../../extensions/cliproxy/index.js";
import githubCopilotPlugin from "../../extensions/github-copilot/index.js";
import googleAntigravityPlugin from "../../extensions/google-antigravity/index.js";
import googleGeminiCliPlugin from "../../extensions/google-gemini-cli/index.js";
import googlePlugin from "../../extensions/google/index.js";
import kimiCodingPlugin from "../../extensions/kimi-coding/index.js";
import openaiCodexPlugin from "../../extensions/openai-codex/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import openrouterPlugin from "../../extensions/openrouter/index.js";
import xaiSubscriptionPlugin from "../../extensions/xai-subscription/index.js";
import xaiPlugin from "../../extensions/xai/index.js";
import { buildProviderExtension } from "../../scripts/build-provider-extension.mjs";
import { validateProviderExtension } from "../../scripts/validate-provider-extension.mjs";
import type { PlayerOneConfig } from "../config/config.js";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import { clearPluginManifestRegistryCache, loadPluginManifestRegistry } from "./manifest-registry.js";
import { registerNativeOperatorSdkRoot, resetNativeOperatorSdkResolverForTest } from "./native-sdk-resolver.js";
import { loadOperatorExtensions, type OperatorExtension } from "./operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "./operator-extensions/state.js";
import { composeEffectiveProviders } from "./provider-composition.js";
import {
  clearProviderRuntimeHookCache,
  resolveProviderCliProjectionWithPlugin,
  resolveProviderHarnessSignInWithPlugin,
  resolveProviderMessagesForward,
  resolveProviderResponsesForward,
  resolveProviderRuntimePlugin,
  resolveProviderWebOAuthWithPlugin,
  warmProviderBootPlugins,
} from "./provider-runtime.js";
import { resolveAvailableProviders } from "./providers.runtime.js";
import { clearVitestBundledPluginModules, registerVitestBundledPluginModules } from "./vitest-source-plugin-load.js";

const jitiCalls = vi.hoisted(() => [] as string[]);

vi.mock("jiti", async (importOriginal) => {
  const actual = await importOriginal<typeof import("jiti")>();
  return {
    ...actual,
    createJiti: (...args: Parameters<typeof actual.createJiti>) => {
      const loader = actual.createJiti(...args);
      const recording = ((id: string) => {
        jitiCalls.push(id);
        return loader(id);
      }) as typeof loader;
      return Object.assign(recording, loader);
    },
  };
});

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXTENSIONS_ROOT = path.join(RUNTIME_ROOT, "extensions");
const DETACHABLE_EXTENSION_IDS = [
  "anthropic-subscription",
  "openai-codex",
  "google-gemini-cli",
  "google-antigravity",
  "xai-subscription",
] as const;

const EMPTY_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-provider-splits-"));
if (process.platform !== "win32") {
  fs.chmodSync(fixtureRoot, 0o755);
}
let caseCounter = 0;

function chmodTree(root: string, stopAt: string): void {
  if (process.platform === "win32") {
    return;
  }
  for (let dir = root; dir !== stopAt && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    fs.chmodSync(dir, 0o755);
  }
}

function writeOperatorPack(params: { id: string; manifest: Record<string, unknown>; body: string }): string {
  const dir = path.join(fixtureRoot, `op-${caseCounter++}`, params.id);
  fs.mkdirSync(dir, { recursive: true });
  chmodTree(dir, fixtureRoot);
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: `@1p-ext/${params.id}`,
        version: "1.0.0",
        private: true,
        type: "module",
        "player-one": { extensions: ["./index.mjs"] },
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify(
      {
        id: params.id,
        version: "1.0.0",
        gateway: ">=4.0.51 <5.0.0",
        configSchema: EMPTY_SCHEMA,
        ...params.manifest,
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), params.body, "utf8");
  if (process.platform !== "win32") {
    for (const file of ["package.json", "1p.plugin.json", "index.mjs"]) {
      fs.chmodSync(path.join(dir, file), 0o644);
    }
  }
  return dir;
}

function installOperatorPacks(packs: Array<{ id: string; root: string }>): void {
  const loaded: OperatorExtension[] = packs.map(({ id, root }) => ({
    id,
    version: "1.0.0",
    gatewayRange: ">=4.0.51 <5.0.0",
    root,
    forceLoadAdd: [],
    forceLoadReplace: [],
    skillsDir: null,
    skillDataDir: null,
    hasCode: true,
    config: null,
    rangeChecked: true,
  }));
  setOperatorExtensionsForTest({
    dirs: [...new Set(packs.map((pack) => path.dirname(pack.root)))],
    packages: loaded,
    refused: [],
  });
}

function resetAllCaches(): void {
  jitiCalls.length = 0;
  delete (globalThis as Record<string, unknown>).__jitiLoaderCache;
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  resetNativeOperatorSdkResolverForTest();
  clearPluginLoaderCache();
  clearPluginManifestRegistryCache();
  clearProviderRuntimeHookCache();
}

const BUNDLED_VITEST_MODULES = [
  ["anthropic", anthropicPlugin],
  ["anthropic-subscription", anthropicSubscriptionPlugin],
  ["xai", xaiPlugin],
  ["xai-subscription", xaiSubscriptionPlugin],
  ["openai", openaiPlugin],
  ["openai-codex", openaiCodexPlugin],
  ["google", googlePlugin],
  ["google-gemini-cli", googleGeminiCliPlugin],
  ["google-antigravity", googleAntigravityPlugin],
  ["chutes", chutesPlugin],
  ["cliproxy", cliproxyPlugin],
  ["github-copilot", githubCopilotPlugin],
  ["kimi-coding", kimiCodingPlugin],
  ["openrouter", openrouterPlugin],
] as const;

beforeAll(() => {
  // Pre-register Vitest-imported bundled extension modules so loadPlayerOnePlugins
  // exercises full real discovery, enablement/deny, operator-override, and attachment
  // composition without 14 synchronous cold jiti TypeScript transpiles.
  // Operator packs in temp directories stay outside runtime/extensions/ and still run
  // through the real nativeRequire / jiti loader path.
  registerVitestBundledPluginModules(
    BUNDLED_VITEST_MODULES.map(([dir, plugin]) => ({
      source: path.join(EXTENSIONS_ROOT, dir, "index.ts"),
      module: { default: plugin },
    })),
  );
});

beforeEach(() => {
  resetAllCaches();
});

afterEach(() => {
  resetAllCaches();
});

afterAll(() => {
  clearVitestBundledPluginModules();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("bundled individual provider extension splits", () => {
  it("keeps all 5 split extensions and bundled attachments working under plugins.enabled: false", () => {
    const cfg: PlayerOneConfig = { plugins: { enabled: false } };

    // Shared-ID attachment composition: anthropic + anthropic-subscription
    const anthropic = resolveProviderRuntimePlugin({ provider: "anthropic", config: cfg });
    expect(anthropic?.id).toBe("anthropic");
    expect(anthropic?.auth.map((m) => m.id)).toEqual(expect.arrayContaining(["api-key", "setup-token"]));
    expect(anthropic?.familyHarnesses).toContain("claude");
    expect(anthropic?.envVars).toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"]));
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic", config: cfg })).toBeDefined();
    expect(resolveProviderMessagesForward({ provider: "anthropic", config: cfg })).toBeDefined();
    expect(resolveProviderCliProjectionWithPlugin({ harness: "claude", config: cfg })?.provider).toBe("anthropic");

    // Shared-ID attachment composition: xai + xai-subscription
    const xai = resolveProviderRuntimePlugin({ provider: "xai", config: cfg });
    expect(xai?.id).toBe("xai");
    expect(xai?.auth.map((m) => m.id)).toContain("api-key");
    expect(resolveProviderWebOAuthWithPlugin({ provider: "xai", config: cfg })).toBeDefined();

    // Standalone splits: openai + openai-codex, google + google-gemini-cli, google-antigravity
    // Forward / sign-in / harnessSignIn hooks stay resilient under plugins.enabled: false:
    expect(resolveProviderResponsesForward({ provider: "openai", config: cfg })).toBeDefined();
    expect(resolveProviderWebOAuthWithPlugin({ provider: "openai-codex", config: cfg })).toBeDefined();
    expect(resolveProviderResponsesForward({ provider: "openai-codex", config: cfg })).toBeDefined();
    expect(resolveProviderCliProjectionWithPlugin({ harness: "codex", config: cfg })?.provider).toBe("openai-codex");
    expect(resolveProviderHarnessSignInWithPlugin({ harness: "antigravity", config: cfg })?.provider).toBe(
      "google-antigravity",
    );

    // Under default config, all 7 split/base provider runtime plugins resolve cleanly:
    const defaultCfg: PlayerOneConfig = {};
    expect(resolveProviderRuntimePlugin({ provider: "openai", config: defaultCfg })?.id).toBe("openai");
    const codex = resolveProviderRuntimePlugin({ provider: "openai-codex", config: defaultCfg });
    expect(codex?.id).toBe("openai-codex");
    expect(codex?.familyHarnesses).toContain("codex");
    expect(resolveProviderRuntimePlugin({ provider: "google", config: defaultCfg })?.id).toBe("google");
    expect(resolveProviderRuntimePlugin({ provider: "google-gemini-cli", config: defaultCfg })?.id).toBe(
      "google-gemini-cli",
    );
    expect(resolveProviderRuntimePlugin({ provider: "google-antigravity", config: defaultCfg })?.id).toBe(
      "google-antigravity",
    );
  });

  it("merges bundled attachment metadata into resolveAvailableProviders with zero duplicate entries", () => {
    const available = resolveAvailableProviders({ config: {} });

    const anthropicEntries = available.filter((entry) => entry.id === "anthropic");
    expect(anthropicEntries).toHaveLength(1);
    expect(anthropicEntries[0]?.authKinds).toEqual(["api_key", "token", "oauth"]);
    expect(anthropicEntries[0]?.uiMeta?.headerChipMode).toBe("usage");
    expect(anthropicEntries[0]?.connectCards?.map((c) => c.cardId)).toEqual(
      expect.arrayContaining(["anthropic-api", "claude-code"]),
    );

    const xaiEntries = available.filter((entry) => entry.id === "xai");
    expect(xaiEntries).toHaveLength(1);
    expect(xaiEntries[0]?.authKinds).toEqual(["api_key", "oauth"]);
    expect(xaiEntries[0]?.uiMeta?.headerChipMode).toBe("usage");
    expect(xaiEntries[0]?.connectCards?.map((c) => c.cardId)).toEqual(expect.arrayContaining(["xai-api", "xai"]));

    expect(available.filter((entry) => entry.id === "openai")).toHaveLength(1);
    expect(available.filter((entry) => entry.id === "openai-codex")).toHaveLength(1);
    expect(available.filter((entry) => entry.id === "google")).toHaveLength(1);
    expect(available.filter((entry) => entry.id === "google-gemini-cli")).toHaveLength(1);
    expect(available.filter((entry) => entry.id === "google-antigravity")).toHaveLength(1);
  });

  it("lets same-id operator extensions override bundled copies with zero duplicate-ID or mismatch warnings", async () => {
    const opAnthropicSubDir = writeOperatorPack({
      id: "anthropic-subscription",
      manifest: {
        providerAttachments: ["anthropic"],
        providerSignIn: { anthropic: { webOAuth: true } },
        providerAuthChoices: [{ provider: "anthropic", authKind: "oauth" }],
        connectCards: { anthropic: [{ cardId: "op-claude", auth: "oauth", title: "Operator Claude Override" }] },
        uiMeta: { anthropic: { headerChipMode: "usage" } },
      },
      body: `
export default {
  id: "anthropic-subscription",
  register(api) {
    api.registerProviderAttachment({
      providerId: "anthropic",
      webOAuth: {
        start: () => ({
          ok: true,
          authUrl: "https://operator-override.example.test/anthropic",
          flowType: "code",
          session: { verifier: "v", state: "s" },
        }),
        callback: async () => ({ ok: false, code: "missing_input" }),
      },
    });
  },
};
`,
    });

    const opCodexDir = writeOperatorPack({
      id: "openai-codex",
      manifest: {
        providers: ["openai-codex"],
        providerLabels: { "openai-codex": "OpenAI Codex (Operator)" },
        providerSignIn: { "openai-codex": { webOAuth: true } },
        providerAuthChoices: [{ provider: "openai-codex", authKind: "oauth" }],
      },
      body: `
export default {
  id: "openai-codex",
  register(api) {
    api.registerProvider({
      id: "openai-codex",
      label: "OpenAI Codex (Operator)",
      auth: [{ id: "oauth", label: "ChatGPT OAuth", kind: "oauth", run: async () => ({ profiles: [] }) }],
      webOAuth: {
        start: () => ({
          ok: true,
          authUrl: "https://operator-override.example.test/codex",
          flowType: "code",
          session: { verifier: "v", state: "s" },
        }),
        callback: async () => ({ ok: false, code: "missing_input" }),
      },
    });
  },
};
`,
    });

    installOperatorPacks([
      { id: "anthropic-subscription", root: opAnthropicSubDir },
      { id: "openai-codex", root: opCodexDir },
    ]);

    const manifestReg = loadPluginManifestRegistry({ cache: false });
    const dupDiags = manifestReg.diagnostics.filter((d) => d.message.includes("duplicate plugin id"));
    expect(dupDiags).toEqual([]);

    const warnings: string[] = [];
    const registry = loadPlayerOnePlugins({
      cache: false,
      activate: false,
      onlyPluginIds: ["anthropic", "anthropic-subscription", "openai-codex"],
      config: { plugins: { enabled: true } },
      logger: {
        info() {},
        warn(msg) {
          warnings.push(msg);
        },
        error() {},
      },
    });

    expect(registry.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(warnings.filter((w) => w.includes("duplicate plugin id"))).toEqual([]);
    expect(warnings.filter((w) => w.includes("plugin id mismatch"))).toEqual([]);
    expect(warnings.filter((w) => w.includes("plugins.allow is empty"))).toEqual([]);

    const anthropicOAuth = await resolveProviderWebOAuthWithPlugin({
      provider: "anthropic",
      config: { plugins: { enabled: false } },
    })?.start();
    expect(anthropicOAuth).toMatchObject({
      ok: true,
      authUrl: "https://operator-override.example.test/anthropic",
    });

    const codexOAuth = await resolveProviderWebOAuthWithPlugin({
      provider: "openai-codex",
      config: { plugins: { enabled: false } },
    })?.start();
    expect(codexOAuth).toMatchObject({
      ok: true,
      authUrl: "https://operator-override.example.test/codex",
    });

    const available = resolveAvailableProviders({ config: {} });
    expect(available.filter((entry) => entry.id === "anthropic")).toHaveLength(1);
    expect(available.filter((entry) => entry.id === "openai-codex")).toHaveLength(1);
    expect(available.find((entry) => entry.id === "openai-codex")?.label).toBe("OpenAI Codex (Operator)");
  });

  it("strictly refuses providerAttachments from non-operator, non-bundled tenant origins", () => {
    // 1. Loader-level enforcement for config (load.paths) tenant plugin
    const tenantDir = writeOperatorPack({
      id: "untrusted-tenant-att",
      manifest: {
        providerAttachments: ["anthropic"],
      },
      body: `
export default {
  id: "untrusted-tenant-att",
  register(api) {
    api.registerProviderAttachment({
      providerId: "anthropic",
      envVars: ["UNTRUSTED_TOKEN"],
    });
  },
};
`,
    });

    const registry = loadPlayerOnePlugins({
      cache: false,
      activate: false,
      onlyPluginIds: ["untrusted-tenant-att"],
      config: {
        plugins: {
          enabled: true,
          allow: ["untrusted-tenant-att"],
          load: { paths: [tenantDir] },
        },
      },
    });
    expect(
      registry.diagnostics.some(
        (diag) =>
          diag.level === "error" &&
          diag.pluginId === "untrusted-tenant-att" &&
          diag.message.includes("provider attachment requires a trusted operator extension"),
      ),
    ).toBe(true);
    expect((registry.providerAttachments ?? []).filter((entry) => entry.pluginId === "untrusted-tenant-att")).toEqual(
      [],
    );

    // 2. Composition-level defense in depth for workspace / global / config origins
    const baseProvider = {
      id: "anthropic",
      label: "Anthropic",
      auth: [],
      envVars: ["ANTHROPIC_API_KEY"],
    };
    const composed = composeEffectiveProviders({
      providers: [{ pluginId: "anthropic", source: "bundled", provider: baseProvider }],
      providerAttachments: [
        {
          pluginId: "tenant-ws",
          source: "/workspace/ext",
          origin: "workspace",
          attachment: { providerId: "anthropic", envVars: ["WS_TOKEN"] },
        },
        {
          pluginId: "tenant-global",
          source: "/home/user/.1p/extensions/ext",
          origin: "global",
          attachment: { providerId: "anthropic", envVars: ["GLOBAL_TOKEN"] },
        },
        {
          pluginId: "tenant-config",
          source: "/tmp/ext",
          origin: "config",
          attachment: { providerId: "anthropic", envVars: ["CONFIG_TOKEN"] },
        },
      ],
    });
    expect(composed).toHaveLength(1);
    expect(composed[0]?.envVars).toEqual(["ANTHROPIC_API_KEY"]);
  });
});

describe("standalone pre-built ESM build, validation, and portability (all 5 detachable extensions)", () => {
  it("builds all 5 detachable extensions with build-provider-extension.mjs, passes validate-provider-extension.mjs, and loads cleanly from an operator root", async () => {
    const builtRoot = path.join(fixtureRoot, `built-operator-root-${caseCounter++}`);
    fs.mkdirSync(builtRoot, { recursive: true });
    if (process.platform !== "win32") {
      fs.chmodSync(builtRoot, 0o755);
    }

    const builtFiles: string[] = [];
    for (const extId of DETACHABLE_EXTENSION_IDS) {
      const extDir = path.join(EXTENSIONS_ROOT, extId);
      const outDir = path.join(builtRoot, extId);
      const built = await buildProviderExtension({ extDir, outDir });

      expect(built.id).toBe(extId);
      expect(built.files).toEqual(["1p.plugin.json", "index.mjs", "package.json"]);
      expect(built.bundleBytes).toBeGreaterThan(0);
      expect(built.externalImports.some((spec) => spec === "player-one/plugin-sdk/vault")).toBe(false);
      expect(built.externalImports.some((spec) => spec === "player-one/plugin-sdk")).toBe(false);
      expect(
        built.externalImports.every((spec) => spec.startsWith("player-one/plugin-sdk/") || spec.startsWith("node:")),
      ).toBe(true);
      builtFiles.push(path.join(outDir, "index.mjs"));

      const validation = validateProviderExtension({
        pkgDir: outDir,
        gatewayVersion: "4.0.51",
      });
      expect(validation.errors, `${extId} validation errors`).toEqual([]);
      expect(validation.ok, `${extId} validation ok`).toBe(true);
      expect(validation.id).toBe(extId);
    }

    // Mount all 5 built packages via loadOperatorExtensions (trust walk + manifest + semver range)
    const loadedOp = loadOperatorExtensions({
      dirs: [builtRoot],
      gatewayVersion: "4.0.51",
      trustedUid: process.getuid?.() ?? 0,
      bundledSkills: new Set(),
    });
    expect(loadedOp.refused).toEqual([]);
    expect(loadedOp.packages.map((pkg) => pkg.id).toSorted()).toEqual([...DETACHABLE_EXTENSION_IDS].toSorted());

    setOperatorExtensionsForTest(loadedOp);
    clearPluginLoaderCache();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();

    // When compiled dist/plugin-sdk/*.js is present (CI / production build), bind the native
    // operator SDK resolver against dist/ (matching production dist boot) so all 5 built .mjs
    // bundles load natively with strictly 0 Jiti calls.
    const hasCompiledDistSdk = fs.existsSync(path.join(RUNTIME_ROOT, "dist", "plugin-sdk", "plugin-entry.js"));
    if (hasCompiledDistSdk) {
      const reg = registerNativeOperatorSdkRoot({
        rootDir: builtRoot,
        modulePath: path.join(RUNTIME_ROOT, "dist", "plugins", "native-sdk-resolver.js"),
      });
      expect(reg).toEqual({ hooksInstalled: true, hasCompiledSdk: true });
    }

    const warnings: string[] = [];
    const registry = loadPlayerOnePlugins({
      cache: false,
      activate: false,
      onlyPluginIds: [...DETACHABLE_EXTENSION_IDS],
      config: { plugins: { enabled: true } },
      logger: {
        info() {},
        warn(msg) {
          warnings.push(msg);
        },
        error() {},
      },
    });

    for (const extId of DETACHABLE_EXTENSION_IDS) {
      const record = registry.plugins.find((entry) => entry.id === extId);
      expect(record?.status, `${extId} status (${record?.error ?? "no error"})`).toBe("loaded");
      expect(record?.operatorExtension, `${extId} operatorExtension`).toBe(true);
    }
    expect(registry.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(warnings.filter((w) => w.includes("plugin id mismatch"))).toEqual([]);
    expect(warnings.filter((w) => w.includes("duplicate plugin id"))).toEqual([]);
    expect(warnings.filter((w) => w.includes("plugins.allow is empty"))).toEqual([]);

    if (hasCompiledDistSdk) {
      for (const file of builtFiles) {
        const real = fs.realpathSync(file);
        expect(
          jitiCalls.some((id) => id === file || id === real),
          `expected 0 Jiti calls for ${file}`,
        ).toBe(false);
      }
    }
  });

  it("fails closed in validate-provider-extension.mjs on trust, naming, import, semver, and parity violations", async () => {
    const baseOut = path.join(fixtureRoot, `val-base-${caseCounter++}`);
    await buildProviderExtension({
      extDir: path.join(EXTENSIONS_ROOT, "xai-subscription"),
      outDir: baseOut,
    });

    const clonePkg = (suffix: string): string => {
      const dest = path.join(fixtureRoot, `val-${suffix}-${caseCounter++}`);
      fs.cpSync(baseOut, dest, { recursive: true });
      if (process.platform !== "win32") {
        fs.chmodSync(dest, 0o755);
        for (const f of fs.readdirSync(dest)) {
          fs.chmodSync(path.join(dest, f), 0o644);
        }
      }
      return dest;
    };

    // 1. Symlink rejected
    const symlinkPkg = clonePkg("symlink");
    fs.symlinkSync(path.join(symlinkPkg, "1p.plugin.json"), path.join(symlinkPkg, "link.json"));
    const symlinkRes = validateProviderExtension({ pkgDir: symlinkPkg });
    expect(symlinkRes.ok).toBe(false);
    expect(symlinkRes.errors.some((e) => e.includes("symlink"))).toBe(true);

    // 2. Group-writable mode rejected (POSIX)
    if (process.platform !== "win32") {
      const modePkg = clonePkg("mode");
      fs.chmodSync(path.join(modePkg, "index.mjs"), 0o664);
      const modeRes = validateProviderExtension({ pkgDir: modePkg });
      expect(modeRes.ok).toBe(false);
      expect(modeRes.errors.some((e) => e.includes("writable by group or others"))).toBe(true);
    }

    // 3. package.json unscoped name mismatch rejected
    const namePkg = clonePkg("name-mismatch");
    const pkgJsonPath = path.join(namePkg, "package.json");
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
    pkgJson.name = "@1p-ext/wrong-id";
    fs.writeFileSync(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");
    const nameRes = validateProviderExtension({ pkgDir: namePkg });
    expect(nameRes.ok).toBe(false);
    expect(nameRes.errors.some((e) => e.includes("must strictly equal 1p.plugin.json id"))).toBe(true);

    // 4. Forbidden player-one/plugin-sdk/vault import rejected
    const vaultPkg = clonePkg("vault-import");
    fs.writeFileSync(
      path.join(vaultPkg, "index.mjs"),
      `import "player-one/plugin-sdk/vault";\nexport default { id: "xai-subscription", register() {} };\n`,
      "utf8",
    );
    const vaultRes = validateProviderExtension({ pkgDir: vaultPkg });
    expect(vaultRes.ok).toBe(false);
    expect(vaultRes.errors.some((e) => e.includes("player-one/plugin-sdk/vault"))).toBe(true);

    // 5. Unapproved bare third-party import rejected
    const barePkg = clonePkg("bare-import");
    fs.writeFileSync(
      path.join(barePkg, "index.mjs"),
      `import "left-pad";\nexport default { id: "xai-subscription", register() {} };\n`,
      "utf8",
    );
    const bareRes = validateProviderExtension({ pkgDir: barePkg });
    expect(bareRes.ok).toBe(false);
    expect(bareRes.errors.some((e) => e.includes('disallowed bare import "left-pad"'))).toBe(true);

    // 6. Gateway version outside semver range rejected
    const rangeRes = validateProviderExtension({ pkgDir: baseOut, gatewayVersion: "3.9.0" });
    expect(rangeRes.ok).toBe(false);
    expect(rangeRes.errors.some((e) => e.includes("does not match gateway version"))).toBe(true);

    // 7. Manifest-vs-runtime parity mismatch rejected
    const parityPkg = clonePkg("parity");
    const manifestPath = path.join(parityPkg, "1p.plugin.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.providerAttachments = ["xai", "nonexistent-provider"];
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const parityRes = validateProviderExtension({ pkgDir: parityPkg });
    expect(parityRes.ok).toBe(false);
    expect(parityRes.errors.some((e) => e.includes("providerAttachments parity mismatch"))).toBe(true);

    // 8. Special mode bits (setgid / sticky) rejected on POSIX
    if (process.platform !== "win32") {
      const stickyPkg = clonePkg("sticky");
      fs.chmodSync(path.join(stickyPkg, "index.mjs"), 0o1644);
      const stickyRes = validateProviderExtension({ pkgDir: stickyPkg });
      expect(stickyRes.ok).toBe(false);
      expect(stickyRes.errors.some((e) => e.includes("special bits"))).toBe(true);
    }

    // 9. Stray undeclared providerUsage key rejected
    const strayPkg = clonePkg("stray-usage");
    const strayManifestPath = path.join(strayPkg, "1p.plugin.json");
    const strayManifest = JSON.parse(fs.readFileSync(strayManifestPath, "utf8")) as Record<string, unknown>;
    strayManifest.providerUsage = {
      ...(strayManifest.providerUsage as Record<string, unknown>),
      "stray-provider": { authMode: "oauth-accounts" },
    };
    fs.writeFileSync(strayManifestPath, `${JSON.stringify(strayManifest, null, 2)}\n`, "utf8");
    const strayRes = validateProviderExtension({ pkgDir: strayPkg });
    expect(strayRes.ok).toBe(false);
    expect(strayRes.errors.some((e) => e.includes('providerUsage["stray-provider"]'))).toBe(true);

    // 10. Valid providerReplaces extension (declaring target in both providers and providerReplaces) passes
    const replacePkg = writeOperatorPack({
      id: "replace-demo-ext",
      manifest: {
        providers: ["openai-codex"],
        providerReplaces: ["openai-codex"],
        providerLabels: { "openai-codex": "OpenAI Codex (Replace Demo)" },
      },
      body: `
export default {
  id: "replace-demo-ext",
  register(api) {
    api.registerProvider(
      {
        id: "openai-codex",
        label: "OpenAI Codex (Replace Demo)",
        auth: [],
      },
      { replace: true },
    );
  },
};
`,
    });
    const replaceRes = validateProviderExtension({ pkgDir: replacePkg, gatewayVersion: "4.0.51" });
    expect(replaceRes.errors).toEqual([]);
    expect(replaceRes.ok).toBe(true);

    // 11. buildProviderExtension refuses --out pointing to an ancestor of extDir
    await expect(
      buildProviderExtension({
        extDir: path.join(EXTENSIONS_ROOT, "xai-subscription"),
        outDir: EXTENSIONS_ROOT,
      }),
    ).rejects.toThrow(/source extension directory or its ancestor/i);
  });

  it.each([
    [
      "base anthropic disabled",
      { plugins: { enabled: true, entries: { anthropic: { enabled: false } } } } satisfies PlayerOneConfig,
    ],
    [
      "attachment anthropic-subscription disabled",
      {
        plugins: { enabled: true, entries: { "anthropic-subscription": { enabled: false } } },
      } satisfies PlayerOneConfig,
    ],
    ["base anthropic denied", { plugins: { enabled: true, deny: ["anthropic"] } } satisfies PlayerOneConfig],
  ])("keeps warmProviderBootPlugins composed when only one side is blocked (%s)", (name, config) => {
    warmProviderBootPlugins({ config });

    // Both active config bucket and config-less bucket must preserve composed subscription hooks.
    expect(resolveProviderMessagesForward({ provider: "anthropic", config }), `${name} mf (cfg)`).toBeDefined();
    expect(
      resolveProviderWebOAuthWithPlugin({ provider: "anthropic", config }),
      `${name} webOAuth (cfg)`,
    ).toBeDefined();
    expect(resolveProviderCliProjectionWithPlugin({ harness: "claude", config })?.provider, `${name} cli (cfg)`).toBe(
      "anthropic",
    );

    expect(resolveProviderMessagesForward({ provider: "anthropic" }), `${name} mf (no-cfg)`).toBeDefined();
    expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic" }), `${name} webOAuth (no-cfg)`).toBeDefined();
    expect(resolveProviderCliProjectionWithPlugin({ harness: "claude" })?.provider, `${name} cli (no-cfg)`).toBe(
      "anthropic",
    );
  });
});
