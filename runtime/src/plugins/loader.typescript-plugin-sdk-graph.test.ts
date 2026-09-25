/**
 * A plugin loaded from TypeScript shares the gateway's own instances of the
 * compiled SDK it imports (#832).
 *
 * A TypeScript entry gets a jiti loader with tryNative off, and every module
 * jiti loaded for it inherited that. The SDK aliases (`easy/plugin-sdk/<x>`)
 * point into the built install's dist, so jiti transpiled those compiled
 * modules and every dist chunk they import, and evaluated them a second time:
 * a second module graph with its own copy of every module-level state (mai
 * showed 172 runtime chunks in jiti's cache from one plugin loaded from
 * source). Here a stand-in built install holds one SDK subpath and one chunk
 * it imports; the gateway's graph loads them natively first, then the plugin
 * loads from TypeScript and must see those same instances, evaluated once.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearPluginLoaderCache, loadEasyPlugins } from "./loader.js";
import { buildPluginLoaderJitiOptions } from "./sdk-alias.js";

const nodeRequire = createRequire(import.meta.url);
const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const SEEN = "__tsPluginSdkGraphSeen";
const SDK_EVALS = "__tsPluginSdkGraphSdkEvals";
const CHUNK_EVALS = "__tsPluginSdkGraphChunkEvals";

let root: string;
const previousBundledDir = process.env.EASY_BUNDLED_PLUGINS_DIR;

function write(file: string, contents: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, "utf-8");
  return file;
}

function resetGlobals(): void {
  for (const key of [SEEN, SDK_EVALS, CHUNK_EVALS]) {
    delete (globalThis as Record<string, unknown>)[key];
  }
}

/** A built install: package.json, one compiled SDK subpath, a chunk it imports, and a TypeScript plugin. */
function writeBuiltInstallWithTypeScriptPlugin(): { sdkFile: string; pluginDir: string } {
  write(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "easy",
      type: "module",
      exports: {
        "./plugin-sdk": "./dist/plugin-sdk/index.js",
        "./plugin-sdk/fixture": "./dist/plugin-sdk/fixture.js",
        "./cli-entry": "./dist/cli-entry.js",
      },
    }),
  );
  write(
    path.join(root, "dist", "chunk-AbCd1234.js"),
    `globalThis.${CHUNK_EVALS} = (globalThis.${CHUNK_EVALS} ?? 0) + 1;\nexport const chunkState = { from: "chunk" };\n`,
  );
  const sdkFile = write(
    path.join(root, "dist", "plugin-sdk", "fixture.js"),
    `import { chunkState } from "../chunk-AbCd1234.js";\n` +
      `globalThis.${SDK_EVALS} = (globalThis.${SDK_EVALS} ?? 0) + 1;\n` +
      `export const sdkState = { from: "sdk" };\nexport { chunkState };\n`,
  );
  const pluginDir = path.join(root, "extensions", "ts-demo");
  write(
    path.join(pluginDir, "package.json"),
    JSON.stringify({ name: "@easy-test/ts-demo", type: "module", openclaw: { extensions: ["./index.ts"] } }),
  );
  write(
    path.join(pluginDir, "openclaw.plugin.json"),
    JSON.stringify({ id: "ts-demo", configSchema: EMPTY_PLUGIN_SCHEMA }),
  );
  write(
    path.join(pluginDir, "index.ts"),
    `import { chunkState, sdkState } from "easy/plugin-sdk/fixture";\n` +
      `type Seen = { sdkState: object; chunkState: object };\n` +
      `export default {\n  id: "ts-demo",\n  register(): void {\n` +
      `    (globalThis as unknown as Record<string, Seen>).${SEEN} = { sdkState, chunkState };\n  },\n};\n`,
  );
  return { sdkFile, pluginDir };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ts-plugin-sdk-graph-")));
  process.env.EASY_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  resetGlobals();
  clearPluginLoaderCache();
});

afterEach(() => {
  clearPluginLoaderCache();
  resetGlobals();
  if (previousBundledDir === undefined) {
    delete process.env.EASY_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.EASY_BUNDLED_PLUGINS_DIR = previousBundledDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a plugin loaded from TypeScript in a built install", () => {
  it("gets the gateway's own instances of the compiled SDK and its chunks, evaluated once", async () => {
    const { sdkFile, pluginDir } = writeBuiltInstallWithTypeScriptPlugin();
    // The gateway's graph: Node's own ESM import of the compiled SDK, as the
    // gateway's entry imports it. The import has to be Node's, not vitest's,
    // so it runs from a native helper module; a require() here would not do,
    // because jiti reuses require.cache and would hide the second graph.
    const helper = write(path.join(root, "native-import.mjs"), "export const nativeImport = (url) => import(url);\n");
    const { nativeImport } = nodeRequire(helper) as { nativeImport: (url: string) => Promise<unknown> };
    const gatewaySdk = (await nativeImport(pathToFileURL(sdkFile).href)) as { sdkState: object; chunkState: object };

    const registry = loadEasyPlugins({
      cache: false,
      workspaceDir: root,
      config: { plugins: { load: { paths: [pluginDir] }, allow: ["ts-demo"] } },
    });

    expect(registry.plugins.find((entry) => entry.id === "ts-demo")?.status).toBe("loaded");
    const seen = (globalThis as Record<string, unknown>)[SEEN] as { sdkState: object; chunkState: object };
    expect(seen.sdkState).toBe(gatewaySdk.sdkState);
    expect(seen.chunkState).toBe(gatewaySdk.chunkState);
    expect((globalThis as Record<string, unknown>)[SDK_EVALS]).toBe(1);
    expect((globalThis as Record<string, unknown>)[CHUNK_EVALS]).toBe(1);
  });
});

describe("the SDK modules jiti is handed", () => {
  it("answers only aliases whose target is compiled, so a source runtime keeps jiti's transform", () => {
    const options = buildPluginLoaderJitiOptions(
      {
        "easy/plugin-sdk/built": "/install/dist/plugin-sdk/built.js",
        "easy/plugin-sdk/source": "/checkout/src/plugin-sdk/source.ts",
      },
      (target) => ({ target }),
    );
    const modules = options.virtualModules as Record<string, unknown>;

    expect("easy/plugin-sdk/built" in modules).toBe(true);
    expect(modules["easy/plugin-sdk/built"]).toEqual({ target: "/install/dist/plugin-sdk/built.js" });
    expect("easy/plugin-sdk/source" in modules).toBe(false);
    expect("easy/plugin-sdk/unknown" in modules).toBe(false);
    expect(
      buildPluginLoaderJitiOptions({ "easy/plugin-sdk/source": "/checkout/src/plugin-sdk/source.ts" }, () => ({}))
        .virtualModules,
    ).toBeUndefined();
  });

  it("leaves a target Node refuses to jiti, as before", () => {
    const options = buildPluginLoaderJitiOptions(
      { "easy/plugin-sdk/async": "/install/dist/plugin-sdk/async.js" },
      () => {
        throw Object.assign(new Error("top-level await"), { code: "ERR_REQUIRE_ASYNC_MODULE" });
      },
    );

    expect("easy/plugin-sdk/async" in (options.virtualModules as Record<string, unknown>)).toBe(false);
  });
});
