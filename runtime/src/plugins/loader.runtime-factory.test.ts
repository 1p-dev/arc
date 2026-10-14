/**
 * A plugin's `api.runtime` comes from the process's own plugin runtime, never
 * from a jiti copy of it (#874).
 *
 * The loader creates each plugin's runtime lazily, the first time a plugin
 * touches `api.runtime`, and it used to load `plugins/runtime/index` for that
 * through its own jiti instance. From source (every dev and e2e instance runs
 * under tsx) that is a synchronous babel transpile of the module's whole graph,
 * about 3,000 modules and 23 MB of TypeScript, then a second evaluation of all
 * of it. On a cold jiti cache that held a two-instance e2e gateway's event loop
 * for five minutes (302,870 ms, 308 s of CPU) at its first turn's tool build,
 * the first file in each CI shard. The gateway's own graph already holds the
 * module (it is statically imported from server.impl.ts), so the module
 * publishes its factory as it is evaluated and the loader takes that one.
 *
 * The first-turn tool build is the explicit-runtime load below: a private
 * generation with gateway bindings, whose plugins register against a runtime.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/config.js";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
// The process's own copy of the plugin runtime, as the gateway's graph has it.
import "./runtime/index.js";

const jitiLoads = vi.hoisted(() => [] as string[]);

vi.mock("jiti", async (importOriginal) => {
  const actual = await importOriginal<typeof import("jiti")>();
  return {
    ...actual,
    createJiti: (...args: Parameters<typeof actual.createJiti>) => {
      const loader = actual.createJiti(...args);
      const recording = ((id: string) => {
        jitiLoads.push(id);
        // Transpiling the runtime's graph takes minutes cold; refusing here
        // keeps the red run short and names what happened.
        if (/[\\/]plugins[\\/]runtime[\\/]index\.[cm]?[jt]s$/.test(id)) {
          throw new Error("the loader asked jiti for the plugin runtime module");
        }
        return loader(id);
      }) as typeof loader;
      return Object.assign(recording, loader);
    },
  };
});

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const SEEN = "__loaderRuntimeFactorySeen";

let root: string;
const previousBundledDir = process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "loader-runtime-factory-")));
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  jitiLoads.length = 0;
  delete (globalThis as Record<string, unknown>)[SEEN];
  clearPluginLoaderCache();
});

afterEach(() => {
  clearPluginLoaderCache();
  delete (globalThis as Record<string, unknown>)[SEEN];
  if (previousBundledDir === undefined) {
    delete process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = previousBundledDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function writeRuntimeTouchingPlugin(): string {
  const dir = path.join(root, "runtime-toucher");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify({ id: "runtime-toucher", configSchema: EMPTY_PLUGIN_SCHEMA }),
  );
  const file = path.join(dir, "index.cjs");
  fs.writeFileSync(
    file,
    `module.exports = { id: "runtime-toucher", register(api) { globalThis.${SEEN} = api.runtime.config.loadConfig; } };`,
  );
  return file;
}

describe("a plugin's runtime on the first turn's tool build", () => {
  it("is the process's own plugin runtime: no jiti load of its graph, and the same instances", () => {
    const file = writeRuntimeTouchingPlugin();
    const startedAt = performance.now();

    const registry = loadPlayerOnePlugins({
      cache: false,
      workspaceDir: root,
      config: { plugins: { load: { paths: [file] }, allow: ["runtime-toucher"] } },
      runtimeOptions: {
        allowGatewaySubagentBinding: true,
        allowGatewaySessionInputBinding: true,
        allowGatewayConnectionsBinding: true,
      },
    });
    const elapsedMs = performance.now() - startedAt;

    expect(registry.plugins.find((entry) => entry.id === "runtime-toucher")?.status).toBe("loaded");
    expect(jitiLoads.filter((id) => /[\\/]plugins[\\/]runtime[\\/]/.test(id))).toEqual([]);
    expect((globalThis as Record<string, unknown>)[SEEN]).toBe(loadConfig);
    // A coarse bound on the synchronous work: the transpile this replaces
    // took over a minute of CPU on a fast machine and five on a CI runner.
    expect(elapsedMs).toBeLessThan(10_000);
  });
});
