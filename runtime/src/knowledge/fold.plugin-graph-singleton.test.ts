import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { PLAYER_ONE_CONFIG_PATH_ENV } from "../canon/env-names.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { FoldClient, getFoldBaseUrl, isFoldConfigured } from "./fold-client.js";
import { resetFoldSourceCredentialStoreForTests } from "./fold-source-credentials.js";

/**
 * The Fold layer's three pieces of module state are ONE each per process,
 * across the plugin loader's second graph.
 *
 * The last plugin caller left with `boot/init.ts` (chunk 23) and the
 * player-one-fold seam died with it, but the process-global concern outlives the
 * seam route: any future seam that rides into these modules would compile a
 * second copy, so the proof loads the module by path in the loader's jiti.
 * Held in module scope each graph would get its own:
 *
 * - the endpoint config cache (now `fold-endpoint-url.ts`, re-exported here) is
 *   read ONCE and never invalidated, so two caches read at two different
 *   moments means one graph can answer `isFoldConfigured()` true while the
 *   other answers false, for the same process, forever;
 * - the credential-store mutation queue would stop serialising, and two
 *   writers would race the vault for one source;
 * - the one-shot endpoint migration would run twice, scrubbing a config and a
 *   `.env` the first run already scrubbed.
 *
 * None of those raises anything. The per-endpoint search gate is NOT in this
 * list: it lives in the runtime's gate registry, which is already process-wide,
 * and that was measured rather than assumed.
 */

// The seam died with boot/init.ts (chunk 23); the process-global concern
// outlives the seam route, so the proof loads the module by path in the
// loader's jiti -- the shape any future seam-riding copy would take.
type PluginSdkFold = typeof import("./fold-client.js");

let pluginGraph: PluginSdkFold;
let stateDir: string;
let configPath: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["FOLD_URL", PLAYER_ONE_CONFIG_PATH_ENV.easy, PLAYER_ONE_CONFIG_PATH_ENV.legacy] as const;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  stateDir = await mkdtemp(path.join(os.tmpdir(), "fold-two-graph-"));
  configPath = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  await writeFile(configPath, JSON.stringify({ fold: { url: "https://first.example/fold" } }), "utf8");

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
    path.join(path.dirname(fileURLToPath(import.meta.url)), "fold-client.ts"),
  )) as PluginSdkFold;
});

afterAll(async () => {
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
  resetFoldSourceCredentialStoreForTests();
});

describe("the Fold layer across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.isFoldConfigured).not.toBe(isFoldConfigured);
    // Even the class is a second one: an `instanceof` check across the boundary
    // would fail, which is why nothing here relies on identity of instances.
    expect(pluginGraph.FoldClient).not.toBe(FoldClient);
  });

  it("shares one endpoint config cache, so the two graphs cannot disagree about Fold", async () => {
    // Read it in the plugin graph first, which fills the cache.
    expect(pluginGraph.isFoldConfigured()).toBe(true);
    expect(pluginGraph.getFoldBaseUrl()).toBe("https://first.example/fold");

    // Change the file. Neither graph re-reads: the answer is fixed for the life
    // of the process, and with two caches the runtime would now read the NEW
    // value while the plugin kept the old one.
    await writeFile(configPath, JSON.stringify({ fold: { url: "https://second.example/fold" } }), "utf8");

    expect(getFoldBaseUrl()).toBe("https://first.example/fold");
    expect(isFoldConfigured()).toBe(true);
    expect(pluginGraph.getFoldBaseUrl()).toBe(getFoldBaseUrl());
  });

  it("holds the credential store's queue and migration guard in one record", () => {
    // The plugin graph has evaluated the module, so the record exists. Asking
    // for it again must hand back that record rather than build the sentinel.
    const sentinel = { migrationPromise: null, mutationQueue: Promise.resolve(), sentinel: true };
    const record = resolveGlobalSingleton(Symbol.for("player-one.knowledge.fold-source-credentials.state"), () => sentinel);

    expect(record, "a second graph built its own credential-store state").not.toBe(sentinel);

    // And the runtime writes THAT record: the reset the suites call is what
    // clears the migration guard the plugin graph would otherwise re-await.
    (record as { migrationPromise: Promise<void> | null }).migrationPromise = Promise.resolve();
    resetFoldSourceCredentialStoreForTests();
    expect((record as { migrationPromise: Promise<void> | null }).migrationPromise).toBeNull();
  });

  it("holds the endpoint migration guard and its report in one record", () => {
    const sentinel = { migrationPromise: null, latestReport: null, sentinel: true };
    const record = resolveGlobalSingleton(Symbol.for("player-one.knowledge.fold-endpoint-credentials.state"), () => sentinel);

    expect(record, "a second graph built its own endpoint-migration state").not.toBe(sentinel);
  });

  it("holds the cached client in one record", () => {
    const sentinel = { client: null, sentinel: true };
    const record = resolveGlobalSingleton(Symbol.for("player-one.knowledge.fold-client.state"), () => sentinel);

    expect(record, "a second graph built its own client cache").not.toBe(sentinel);
  });

  it("holds the endpoint config cache in one record", () => {
    // The URL half of the client lives in `fold-endpoint-url.ts`, so that the
    // cheap modules asking "is this endpoint ours" do not pull the client, its
    // request gate and the credential graph. Its cache is the record the case
    // above reads through both graphs, and it is one per process.
    const sentinel = { configCache: undefined, sentinel: true };
    const record = resolveGlobalSingleton(Symbol.for("player-one.knowledge.fold-endpoint-url.state"), () => sentinel);

    expect(record, "a second graph built its own endpoint config cache").not.toBe(sentinel);
    // The URL is what identity is decided on; the sweep interval rides the same
    // record because it comes from the same config read. Asserted by field so a
    // later field added beside them does not fail a test about sharing.
    expect((record as { configCache?: { url: string | null } }).configCache?.url).toBe("https://first.example/fold");
  });
});
