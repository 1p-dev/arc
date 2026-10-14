import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_CONFIG_PATH_ENV, PLAYER_ONE_STATE_DIR_ENV } from "../canon/env-names.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getReindexSchedulerStats, initializePluginEvents, resetPluginEventsForTests } from "./init.js";

/**
 * The boot-time event wiring runs ONCE per process, across the plugin loader's
 * second graph.
 *
 * The plugin's `boot/init.ts` calls `initializePluginEvents` through
 * `player-one/plugin-sdk/player-one-search`, which the loader compiles in a registry of its
 * own, while `rpc/search-events.ts` and the `search_index_status` tool read
 * `getReindexSchedulerStats`. Held in module scope each graph would get its own
 * copy, and nothing would report either failure:
 *
 * - a second `initialized` flag lets the whole wiring run twice -- a second
 *   event bus initialisation, a second copy of every sink, every domain event
 *   indexed twice, and a second set of recursive inotify watches against a
 *   per-uid budget shared across every container on the node;
 * - a second `watcherInstance` means the graph that did not start the watcher
 *   answers null forever, so `search.index.status` reports "not watching" on an
 *   instance that is.
 */

// initializePluginEvents left the player-one-search seam with chunk 23's boot move
// (runtime boot calls events/init.ts directly); the proof loads the module by
// path in the loader's jiti -- the two-graph concern outlives the seam route.
type PluginSdkSearch = typeof import("./init.js");

let pluginGraph: PluginSdkSearch;
let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  PLAYER_ONE_CONFIG_PATH_ENV.easy,
  PLAYER_ONE_CONFIG_PATH_ENV.legacy,
  PLAYER_ONE_STATE_DIR_ENV.easy,
  PLAYER_ONE_STATE_DIR_ENV.legacy,
  "HOME",
  "SEARCH_INDEXER_URL",
] as const;

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const api = { logger } as never;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  stateDir = await mkdtemp(path.join(os.tmpdir(), "events-two-graph-"));
  // No skills roots and no config file on disk: this proof is about the record,
  // not about the watchers, and neither watcher can be cleaned up from here.
  process.env.HOME = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "absent", "1p.json");
  // Both graphs must agree whichever spelling a rung reads (legacy composed
  // from the canon pair).
  process.env[PLAYER_ONE_CONFIG_PATH_ENV.legacy] = process.env.PLAYER_ONE_CONFIG_PATH;
  delete process.env.SEARCH_INDEXER_URL;
  await writeFile(path.join(stateDir, ".keep"), "", "utf8");

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "init.ts"),
  )) as PluginSdkSearch;
});

afterAll(async () => {
  resetPluginEventsForTests();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  await rm(stateDir, { recursive: true, force: true });
});

afterEach(() => {
  resetPluginEventsForTests();
});

describe("the boot-time event wiring across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.initializePluginEvents).not.toBe(initializePluginEvents);
    expect(pluginGraph.getReindexSchedulerStats).not.toBe(getReindexSchedulerStats);
  });

  it("initialises once whichever graph boots first", () => {
    // The plugin graph boots, which is the production order.
    pluginGraph.initializePluginEvents(api);
    const afterPluginBoot = logger.info.mock.calls.length;

    // The runtime's own call must be the no-op second call, not a second wiring.
    initializePluginEvents(api);

    expect(logger.info.mock.calls.length).toBe(afterPluginBoot);
  });

  it("holds the boot record in one slot", () => {
    pluginGraph.initializePluginEvents(api);

    const sentinel = { initialized: false, watcherInstance: null, sentinel: true };
    const record = resolveGlobalSingleton(Symbol.for("player-one.events.plugin-boot"), () => sentinel);

    expect(record, "a second graph built its own boot record").not.toBe(sentinel);
    expect((record as { initialized: boolean }).initialized).toBe(true);
  });

  it("reads the same watcher stats from the graph that did not start it", () => {
    // Started in the plugin graph; read from the runtime's, which is exactly
    // how `search.index.status` and the `search_index_status` tool reach it.
    pluginGraph.initializePluginEvents(api);

    expect(getReindexSchedulerStats()).toEqual(pluginGraph.getReindexSchedulerStats());
    // And a control: before any boot the answer is null in BOTH graphs, so the
    // agreement above is not two nulls agreeing by accident.
    resetPluginEventsForTests();
    expect(getReindexSchedulerStats()).toBeNull();
    expect(pluginGraph.getReindexSchedulerStats()).toBeNull();
  });
});
