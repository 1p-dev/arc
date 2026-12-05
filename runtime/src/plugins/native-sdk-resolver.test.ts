import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import { clearPluginManifestRegistryCache } from "./manifest-registry.js";
import { registerNativeOperatorSdkRoot, resetNativeOperatorSdkResolverForTest } from "./native-sdk-resolver.js";
import { resolveOperatorExtensionDirs } from "./operator-extensions/env.js";
import { loadOperatorExtensions, type OperatorExtension } from "./operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "./operator-extensions/state.js";
import { clearProviderRuntimeHookCache, resolveProviderWebOAuthWithPlugin } from "./provider-runtime.js";
import { resolveAvailableProviders } from "./providers.runtime.js";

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

const EMPTY_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-native-op-esm-"));
if (process.platform !== "win32") {
  fs.chmodSync(fixtureRoot, 0o755);
}
let caseIndex = 0;

function writePack(params: {
  id: string;
  entry: string;
  body: string;
  esm?: boolean;
  manifest?: Record<string, unknown>;
}): { dir: string; file: string } {
  const dir = path.join(fixtureRoot, `case-${caseIndex++}`, params.id);
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    for (let cursor = dir; cursor !== fixtureRoot; cursor = path.dirname(cursor)) {
      fs.chmodSync(cursor, 0o755);
    }
  }
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: `@player-one-test/${params.id}`,
        ...(params.esm ? { type: "module" } : {}),
        "player-one": { extensions: [`./${params.entry}`] },
      },
      null,
      2,
    ),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify(
      {
        id: params.id,
        version: "1.0.0",
        gateway: ">=0.0.1",
        configSchema: EMPTY_SCHEMA,
        ...params.manifest,
      },
      null,
      2,
    ),
    "utf-8",
  );
  const file = path.join(dir, params.entry);
  fs.writeFileSync(file, params.body, "utf-8");
  return { dir, file };
}

function installOperatorPack(id: string, root: string): void {
  const pkg: OperatorExtension = {
    id,
    version: "1.0.0",
    gatewayRange: ">=0.0.1",
    root,
    forceLoadAdd: [],
    forceLoadReplace: [],
    skillsDir: null,
    skillDataDir: null,
    hasCode: true,
    config: null,
    rangeChecked: true,
  };
  setOperatorExtensionsForTest({ dirs: [path.dirname(root)], packages: [pkg], refused: [] });
}

function jitiSaw(file: string): boolean {
  const real = fs.realpathSync(file);
  return jitiCalls.some((id) => id === file || id === real);
}

beforeEach(() => {
  jitiCalls.length = 0;
  delete (globalThis as Record<string, unknown>).__jitiLoaderCache;
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  clearPluginLoaderCache();
  clearPluginManifestRegistryCache();
  clearProviderRuntimeHookCache();
});

afterEach(() => {
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  resetNativeOperatorSdkResolverForTest();
  clearPluginLoaderCache();
  clearPluginManifestRegistryCache();
  clearProviderRuntimeHookCache();
});

afterAll(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("pre-compiled ESM operator provider packs", () => {
  it("loads compiled ESM (.mjs) operator packs natively without Jiti, without plugins.allow, and without untracked warnings", async () => {
    const { dir, file } = writePack({
      id: "native-esm-pack",
      entry: "index.mjs",
      esm: true,
      manifest: {
        providerAttachments: ["xai"],
        providerSignIn: { xai: { webOAuth: true } },
      },
      body: `
export default {
  id: "native-esm-pack",
  register(api) {
    api.registerProviderAttachment({
      providerId: "xai",
      webOAuth: {
        start: () => ({
          ok: true,
          authUrl: "https://native-esm.example.test/xai",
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
    installOperatorPack("native-esm-pack", dir);

    const warnings: string[] = [];
    const registry = loadPlayerOnePlugins({
      cache: false,
      activate: false,
      onlyPluginIds: ["native-esm-pack"],
      config: { plugins: { enabled: true } },
      logger: {
        info() {},
        warn(msg) {
          warnings.push(msg);
        },
        error() {},
      },
    });

    const record = registry.plugins.find((entry) => entry.id === "native-esm-pack");
    expect(record?.status).toBe("loaded");
    expect(record?.operatorExtension).toBe(true);
    expect(jitiSaw(file)).toBe(false);
    expect(warnings.some((msg) => msg.includes("plugins.allow is empty"))).toBe(false);
    expect(warnings.some((msg) => msg.includes("without install/load-path provenance"))).toBe(false);

    // End-to-end swap works under both default config and plugins.enabled: false without Jiti.
    const webOAuth = resolveProviderWebOAuthWithPlugin({
      provider: "xai",
      config: { plugins: { enabled: false } },
    });
    expect(await webOAuth?.start()).toMatchObject({
      ok: true,
      authUrl: "https://native-esm.example.test/xai",
    });
    expect(jitiSaw(file)).toBe(false);

    // Unmounting the operator pack restores base xai view cleanly.
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
    clearPluginLoaderCache();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    const restored = resolveProviderWebOAuthWithPlugin({
      provider: "xai",
      config: { plugins: { enabled: false } },
    });
    const restoredStart = await restored?.start();
    expect(restoredStart && restoredStart.ok ? restoredStart.authUrl : "").not.toContain("native-esm.example.test");
  });

  it("fails loud with Node's ERR_REQUIRE_ASYNC_MODULE on top-level await without falling back to Jiti", () => {
    const { dir, file } = writePack({
      id: "async-op-pack",
      entry: "index.mjs",
      esm: true,
      body: `await Promise.resolve();\nexport default { id: "async-op-pack", register() {} };`,
    });
    installOperatorPack("async-op-pack", dir);

    const registry = loadPlayerOnePlugins({
      cache: false,
      activate: false,
      onlyPluginIds: ["async-op-pack"],
      config: { plugins: { enabled: true } },
    });

    const record = registry.plugins.find((entry) => entry.id === "async-op-pack");
    expect(record?.status).toBe("error");
    expect(record?.error).toContain("ERR_REQUIRE_ASYNC_MODULE");
    expect(jitiSaw(file)).toBe(false);
  });

  it("registers operator roots cleanly without throwing when called repeatedly", () => {
    const { dir } = writePack({
      id: "idempotent-root",
      entry: "index.mjs",
      esm: true,
      body: `export default { id: "idempotent-root", register() {} };`,
    });
    const first = registerNativeOperatorSdkRoot({ rootDir: dir });
    const second = registerNativeOperatorSdkRoot({ rootDir: dir });
    expect(first).toEqual(second);
  });

  it("mounts N independent pre-built .mjs extensions across multiple PLAYER_ONE_OPERATOR_EXTENSION_DIRS roots and moves them seamlessly with 0 Jiti", async () => {
    const rootA = path.join(fixtureRoot, `portability-a-${caseIndex++}`);
    const rootB = path.join(fixtureRoot, `portability-b-${caseIndex++}`);
    const rootC = path.join(fixtureRoot, `portability-c-${caseIndex++}`);
    for (const dir of [rootA, rootB, rootC]) {
      fs.mkdirSync(dir, { recursive: true });
      if (process.platform !== "win32") {
        fs.chmodSync(dir, 0o755);
      }
    }

    const writePortableExt = (
      parentDir: string,
      id: string,
      manifest: Record<string, unknown>,
      body: string,
    ): { dir: string; file: string } => {
      const dir = path.join(parentDir, id);
      fs.mkdirSync(dir, { recursive: true });
      if (process.platform !== "win32") {
        fs.chmodSync(dir, 0o755);
      }
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify(
          {
            name: `@player-one-test/${id}`,
            type: "module",
            "player-one": { extensions: ["./index.mjs"] },
          },
          null,
          2,
        ),
        "utf-8",
      );
      fs.writeFileSync(
        path.join(dir, "1p.plugin.json"),
        JSON.stringify(
          {
            id,
            version: "1.0.0",
            gateway: ">=0.0.1",
            configSchema: EMPTY_SCHEMA,
            ...manifest,
          },
          null,
          2,
        ),
        "utf-8",
      );
      const file = path.join(dir, "index.mjs");
      fs.writeFileSync(file, body, "utf-8");
      if (process.platform !== "win32") {
        for (const p of [path.join(dir, "package.json"), path.join(dir, "1p.plugin.json"), file]) {
          fs.chmodSync(p, 0o644);
        }
      }
      return { dir, file };
    };

    const extOne = writePortableExt(
      rootA,
      "portable-provider-one",
      {
        providers: ["portable-one"],
        providerLabels: { "portable-one": "Portable One" },
        providerAuthChoices: [
          { provider: "portable-one", method: "api-key", kind: "api_key", choiceId: "portable-one-key" },
        ],
        connectCards: [{ cardId: "api-key", auth: "api_key", title: "Portable One Key" }],
        uiMeta: { logo: "portable-one", displayName: "Portable One", headerChipMode: "none" },
      },
      `
export default {
  id: "portable-provider-one",
  register(api) {
    api.registerProvider({
      id: "portable-one",
      label: "Portable One",
      auth: [{ id: "api-key", label: "API Key", kind: "api_key", run: async () => ({ profiles: [] }) }],
    });
  },
};
`,
    );

    const extTwo = writePortableExt(
      rootB,
      "portable-provider-two",
      {
        providers: ["portable-two"],
        providerLabels: { "portable-two": "Portable Two" },
        providerAuthChoices: [{ provider: "portable-two", authKind: "oauth" }],
        providerSignIn: { "portable-two": { webOAuth: true } },
      },
      `
export default {
  id: "portable-provider-two",
  register(api) {
    api.registerProvider({
      id: "portable-two",
      label: "Portable Two",
      auth: [{ id: "oauth", label: "Sign in", kind: "oauth", run: async () => ({ profiles: [] }) }],
      webOAuth: {
        start: () => ({
          ok: true,
          authUrl: "https://portable-two.example.test/auth",
          flowType: "code",
          session: { verifier: "v", state: "s" },
        }),
        callback: async () => ({ ok: false, code: "missing_input" }),
      },
    });
  },
};
`,
    );

    const extThree = writePortableExt(
      rootB,
      "portable-xai-attachment",
      {
        providerAttachments: ["xai"],
        providerSignIn: { xai: { webOAuth: true } },
        connectCards: { xai: [{ cardId: "portable-sub", auth: "oauth", title: "Portable xAI Sign-in" }] },
      },
      `
export default {
  id: "portable-xai-attachment",
  register(api) {
    api.registerProviderAttachment({
      providerId: "xai",
      webOAuth: {
        start: () => ({
          ok: true,
          authUrl: "https://portable-xai.example.test/auth",
          flowType: "code",
          session: { verifier: "v", state: "s" },
        }),
        callback: async () => ({ ok: false, code: "missing_input" }),
      },
    });
  },
};
`,
    );

    const loadFromDirs = (dirsEnv: string) => {
      const dirs = resolveOperatorExtensionDirs({ PLAYER_ONE_OPERATOR_EXTENSION_DIRS: dirsEnv });
      const loaded = loadOperatorExtensions({
        dirs,
        gatewayVersion: "1.0.0",
        trustedUid: process.getuid?.() ?? 0,
        bundledSkills: new Set(),
      });
      expect(loaded.refused).toEqual([]);
      setOperatorExtensionsForTest(loaded);
      clearPluginLoaderCache();
      clearPluginManifestRegistryCache();
      clearProviderRuntimeHookCache();
      return loaded;
    };

    // 1. Mount across two separate roots simultaneously (e.g. /etc/1p/extensions:/etc/1p/provider-extensions).
    const firstSet = loadFromDirs(`${rootA}${path.delimiter}${rootB}`);
    expect(firstSet.packages.map((p) => p.id).toSorted()).toEqual([
      "portable-provider-one",
      "portable-provider-two",
      "portable-xai-attachment",
    ]);

    const warnings: string[] = [];
    const registry = loadPlayerOnePlugins({
      cache: false,
      activate: false,
      onlyPluginIds: ["portable-provider-one", "portable-provider-two", "portable-xai-attachment"],
      config: { plugins: { enabled: true } },
      logger: {
        info() {},
        warn(msg) {
          warnings.push(msg);
        },
        error() {},
      },
    });
    expect(registry.plugins.filter((p) => p.operatorExtension).every((p) => p.status === "loaded")).toBe(true);
    expect(warnings.some((msg) => msg.includes("plugin id mismatch"))).toBe(false);
    expect(jitiSaw(extOne.file)).toBe(false);
    expect(jitiSaw(extTwo.file)).toBe(false);
    expect(jitiSaw(extThree.file)).toBe(false);

    const availableBefore = resolveAvailableProviders({ config: {} });
    expect(availableBefore.find((p) => p.id === "portable-one")).toMatchObject({
      id: "portable-one",
      connectCards: [{ cardId: "api-key", provider: "portable-one", auth: "api_key", title: "Portable One Key" }],
      uiMeta: { logo: "portable-one", displayName: "Portable One", headerChipMode: "none" },
    });
    expect(availableBefore.find((p) => p.id === "portable-two")?.id).toBe("portable-two");
    expect(availableBefore.find((p) => p.id === "xai")?.connectCards).toEqual(
      expect.arrayContaining([
        { cardId: "portable-sub", provider: "xai", auth: "oauth", title: "Portable xAI Sign-in" },
      ]),
    );
    const twoOAuthBefore = await resolveProviderWebOAuthWithPlugin({
      provider: "portable-two",
      config: { plugins: { enabled: false } },
    })?.start();
    expect(twoOAuthBefore).toMatchObject({ ok: true, authUrl: "https://portable-two.example.test/auth" });

    // 2. Move portable-provider-two from rootB to rootC (different root path) and verify identical behavior.
    const movedDir = path.join(rootC, "portable-provider-two");
    fs.renameSync(extTwo.dir, movedDir);
    const movedFile = path.join(movedDir, "index.mjs");
    loadFromDirs(`${rootA}${path.delimiter}${rootC}`);
    const twoOAuthAfter = await resolveProviderWebOAuthWithPlugin({
      provider: "portable-two",
      config: { plugins: { enabled: false } },
    })?.start();
    expect(twoOAuthAfter).toMatchObject({ ok: true, authUrl: "https://portable-two.example.test/auth" });
    expect(jitiSaw(movedFile)).toBe(false);
  });
});
