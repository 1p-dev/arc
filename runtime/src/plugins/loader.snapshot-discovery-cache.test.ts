/**
 * A read-only snapshot load (`activate: false`) must pass `cache: false`: the
 * loader throws otherwise, so that a registry whose commands were never
 * globally registered is never kept. That flag also reached discovery and the
 * manifest registry, so every snapshot re-walked every plugin root and re-read
 * every manifest even when both caches were warm: about 25 ms and 1,600 sync
 * fs calls per provider lookup on the model session's bench (#824).
 *
 * For a snapshot, `cache: false` now means only "do not keep this load's
 * result". Discovery and the manifest registry keep their caches, whose
 * freshness is owned by the explicit clears (`clearPluginManifestRegistryCache`
 * after an install or enable, cascading to discovery). An ACTIVATING caller's
 * `cache: false` still asks for fresh discovery (a plugin installed since the
 * last build), and that is pinned here too.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import { clearPluginManifestRegistryCache } from "./manifest-registry.js";

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };

let root: string;
let bundledDir: string;
const previousBundledDir = process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;

function mkdirReadable(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o755);
  }
}

function writeBundledPlugin(id: string): void {
  const dir = path.join(bundledDir, id);
  mkdirReadable(dir);
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `@player-one-test/${id}`, "player-one": { extensions: ["./index.cjs"] } }, null, 2),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify({ id, configSchema: EMPTY_PLUGIN_SCHEMA }, null, 2),
    "utf-8",
  );
  fs.writeFileSync(path.join(dir, "index.cjs"), `module.exports = { id: ${JSON.stringify(id)}, register() {} };`);
}

function config(ids: string[]) {
  return {
    plugins: {
      allow: ids,
      entries: Object.fromEntries(ids.map((id) => [id, { enabled: true }])),
    },
  };
}

function snapshot(ids: string[]) {
  return loadPlayerOnePlugins({ cache: false, activate: false, workspaceDir: root, config: config(ids) });
}

/** Sync fs calls made while `run` executes, by method. */
function countFsCalls<T>(run: () => T): { result: T; calls: Record<string, number> } {
  const methods = ["readdirSync", "statSync", "lstatSync", "readFileSync", "existsSync", "realpathSync"] as const;
  const calls: Record<string, number> = {};
  const spies = methods.map((method) => {
    calls[method] = 0;
    const original = fs[method] as (...args: unknown[]) => unknown;
    return vi.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
      calls[method] += 1;
      return original.apply(fs, args);
    }) as never);
  });
  try {
    return { result: run(), calls };
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "loader-snapshot-discovery-"));
  if (process.platform !== "win32") {
    fs.chmodSync(root, 0o755);
  }
  bundledDir = path.join(root, "bundled");
  mkdirReadable(bundledDir);
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = bundledDir;
  clearPluginManifestRegistryCache();
  clearPluginLoaderCache();
});

afterEach(() => {
  clearPluginManifestRegistryCache();
  clearPluginLoaderCache();
  if (previousBundledDir === undefined) {
    delete process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = previousBundledDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a read-only snapshot load against warm discovery and manifest caches", () => {
  it("walks no plugin root and reads no manifest", () => {
    for (const id of ["alpha", "beta", "gamma"]) {
      writeBundledPlugin(id);
    }
    const ids = ["alpha", "beta", "gamma"];
    // The boot's activating load warms both caches and builds the generation.
    expect(loadPlayerOnePlugins({ workspaceDir: root, config: config(ids) }).plugins.map((p) => p.status)).toEqual([
      "loaded",
      "loaded",
      "loaded",
    ]);

    const { result, calls } = countFsCalls(() => snapshot(ids));

    expect(result.plugins.map((p) => p.id).toSorted()).toEqual(ids);
    expect(calls.readdirSync).toBe(0);
    expect(calls.readFileSync).toBe(0);
  });

  it("still sees a plugin installed after an explicit manifest clear", () => {
    writeBundledPlugin("alpha");
    expect(snapshot(["alpha", "late"]).plugins.map((p) => p.id)).toEqual(["alpha"]);

    writeBundledPlugin("late");
    // The install and enable flows own freshness: they clear the manifest
    // registry cache, which clears discovery too.
    clearPluginManifestRegistryCache();

    expect(
      snapshot(["alpha", "late"])
        .plugins.map((p) => p.id)
        .toSorted(),
    ).toEqual(["alpha", "late"]);
  });
});

describe("an activating load with cache: false", () => {
  it("still discovers afresh, finding a plugin added since the last build without any clear", () => {
    writeBundledPlugin("alpha");
    const ids = ["alpha", "late"];
    expect(loadPlayerOnePlugins({ workspaceDir: root, config: config(ids) }).plugins.map((p) => p.id)).toEqual([
      "alpha",
    ]);

    writeBundledPlugin("late");

    const registry = loadPlayerOnePlugins({ cache: false, workspaceDir: root, config: config(ids) });
    expect(registry.plugins.map((p) => p.id).toSorted()).toEqual(["alpha", "late"]);
  });
});
