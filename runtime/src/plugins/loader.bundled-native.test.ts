/**
 * A bundled plugin that ships compiled (dist/extensions/<id>/index.js in every
 * built image and on bare metal) is loaded by Node's own require, never through
 * jiti (#824).
 *
 * Before this, every bundled load went through `getJiti(entry)(entry)`. jiti's
 * `tryNative` hands a compiled entry straight to Node's require, so jiti saved
 * nothing, and it cost three things: the loader built a 314-key SDK alias map
 * and a 33 KB cache key for every plugin on every load pass (about 1 ms each,
 * measured over the 80 bundled extensions); the boot CPU profiler charged Node's
 * own module loading to `jitiRequire`, which is how #824's 16 s block came to be
 * read as "jiti: 6.0 s"; and when Node could not load an entry, jiti silently
 * fell back to transpiling it and everything it imports, the runtime's own dist
 * chunks included, into a second module graph (and for a top-level await that
 * transform fails anyway, after half a second, with "await is not defined").
 *
 * Source entries (.ts, the dev layout) and plugins the operator or a tenant
 * installed keep the jiti path exactly as before: those need the alias map and
 * the transform. Both are pinned here so the native path cannot widen quietly.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";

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

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };

let root: string;
const previousBundledDir = process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;

function mkdirReadable(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o755);
  }
}

function writePluginDir(params: { dir: string; id: string; entry: string; body: string; esm?: boolean }): string {
  mkdirReadable(params.dir);
  fs.writeFileSync(
    path.join(params.dir, "package.json"),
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
    path.join(params.dir, "1p.plugin.json"),
    JSON.stringify({ id: params.id, configSchema: EMPTY_PLUGIN_SCHEMA }, null, 2),
    "utf-8",
  );
  const file = path.join(params.dir, params.entry);
  fs.writeFileSync(file, params.body, "utf-8");
  return file;
}

function loadBundled(ids: string[]) {
  return loadPlayerOnePlugins({
    cache: false,
    workspaceDir: root,
    config: {
      plugins: {
        allow: ids,
        entries: Object.fromEntries(ids.map((id) => [id, { enabled: true }])),
      },
    },
  });
}

function jitiSaw(file: string): boolean {
  const real = fs.realpathSync(file);
  return jitiCalls.some((id) => id === file || id === real);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "loader-bundled-native-"));
  if (process.platform !== "win32") {
    fs.chmodSync(root, 0o755);
  }
  mkdirReadable(path.join(root, "bundled"));
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = path.join(root, "bundled");
  jitiCalls.length = 0;
  // jiti loaders are kept on a process-wide slot so every load pass shares
  // one; start each case without them so a recorded call is this case's own.
  delete (globalThis as Record<string, unknown>).__jitiLoaderCache;
  clearPluginLoaderCache();
});

afterEach(() => {
  clearPluginLoaderCache();
  if (previousBundledDir === undefined) {
    delete process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = previousBundledDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a bundled plugin whose entry is compiled JavaScript", () => {
  it("loads through Node's require without jiti, for ESM and CommonJS entries alike", () => {
    const esmFile = writePluginDir({
      dir: path.join(root, "bundled", "native-esm"),
      id: "native-esm",
      entry: "index.js",
      esm: true,
      body: `export default { id: "native-esm", register() { globalThis.__nativeEsmRegistered = true; } };`,
    });
    const cjsFile = writePluginDir({
      dir: path.join(root, "bundled", "native-cjs"),
      id: "native-cjs",
      entry: "index.js",
      body: `module.exports = { id: "native-cjs", register() {} };`,
    });

    const registry = loadBundled(["native-esm", "native-cjs"]);

    expect(registry.plugins.find((entry) => entry.id === "native-esm")?.status).toBe("loaded");
    expect(registry.plugins.find((entry) => entry.id === "native-cjs")?.status).toBe("loaded");
    expect((globalThis as Record<string, unknown>).__nativeEsmRegistered).toBe(true);
    expect(jitiSaw(esmFile)).toBe(false);
    expect(jitiSaw(cjsFile)).toBe(false);
    expect(jitiCalls).toEqual([]);
    delete (globalThis as Record<string, unknown>).__nativeEsmRegistered;
  });

  it("that Node cannot load is a load error carrying Node's reason, never a jiti transpile", () => {
    // A top-level await is what fails the feishu extension's entry today (#833):
    // require() refuses an async graph, and jiti's sync transform cannot run it.
    const file = writePluginDir({
      dir: path.join(root, "bundled", "async-graph"),
      id: "async-graph",
      entry: "index.js",
      esm: true,
      body: `await Promise.resolve();\nexport default { id: "async-graph", register() {} };`,
    });
    writePluginDir({
      dir: path.join(root, "bundled", "healthy"),
      id: "healthy",
      entry: "index.js",
      body: `module.exports = { id: "healthy", register() {} };`,
    });

    const registry = loadBundled(["async-graph", "healthy"]);

    const broken = registry.plugins.find((entry) => entry.id === "async-graph");
    expect(broken?.status).toBe("error");
    expect(broken?.error).toContain("ERR_REQUIRE_ASYNC_MODULE");
    expect(jitiSaw(file)).toBe(false);
    expect(registry.plugins.find((entry) => entry.id === "healthy")?.status).toBe("loaded");
  });
});

describe("the jiti path the native one must not take over", () => {
  it("still loads a bundled source entry (.ts, the dev layout) through jiti", () => {
    const file = writePluginDir({
      dir: path.join(root, "bundled", "source-entry"),
      id: "source-entry",
      entry: "index.ts",
      esm: true,
      body: `const id: string = "source-entry";\nexport default { id, register(): void {} };`,
    });

    const registry = loadBundled(["source-entry"]);

    expect(registry.plugins.find((entry) => entry.id === "source-entry")?.status).toBe("loaded");
    expect(jitiSaw(file)).toBe(true);
  });

  it("still loads an installed (config-path) compiled entry through jiti, alias map and fallback included", () => {
    const file = writePluginDir({
      dir: path.join(root, "installed", "operator-js"),
      id: "operator-js",
      entry: "index.js",
      esm: true,
      body: `export default { id: "operator-js", register() {} };`,
    });

    const registry = loadPlayerOnePlugins({
      cache: false,
      workspaceDir: root,
      config: {
        plugins: {
          load: { paths: [path.dirname(file)] },
          allow: ["operator-js"],
        },
      },
    });

    expect(registry.plugins.find((entry) => entry.id === "operator-js")?.status).toBe("loaded");
    expect(jitiSaw(file)).toBe(true);
  });
});
