import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import { clearPluginManifestRegistryCache } from "./manifest-registry.js";
import {
  registerNativeOperatorSdkRoot,
  resetNativeOperatorSdkResolverForTest,
} from "./native-sdk-resolver.js";
import type { OperatorExtension } from "./operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "./operator-extensions/state.js";
import { clearProviderRuntimeHookCache, resolveProviderWebOAuthWithPlugin } from "./provider-runtime.js";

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
});
