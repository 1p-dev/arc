import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { FoldClient, getFoldBaseUrl, isFoldConfigured } from "./fold-client.js";
import { resetFoldSourceCredentialStoreForTests } from "./fold-source-credentials.js";

/**
 * The Fold layer's three pieces of module state are ONE each per process,
 * across the plugin loader's second graph.
 *
 * Every Fold caller left in the plugin -- context sources, the memory tools,
 * the runtime service, the heal path -- reaches these modules through
 * `easy/plugin-sdk/easy-fold`, which the loader evaluates in its own graph,
 * while the gateway's own callers import them directly. Held in module scope
 * each graph would get its own:
 *
 * - the endpoint config cache is read ONCE and never invalidated, so two
 *   caches read at two different moments means one graph can answer
 *   `isFoldConfigured()` true while the other answers false, for the same
 *   process, forever;
 * - the credential-store mutation queue would stop serialising, and two
 *   writers would race the vault for one source;
 * - the one-shot endpoint migration would run twice, scrubbing a config and a
 *   `.env` the first run already scrubbed.
 *
 * None of those raises anything. The per-endpoint search gate is NOT in this
 * list: it lives in the gateway's gate registry, which is already process-wide,
 * and that was measured rather than assumed.
 */

type PluginSdkFold = typeof import("../plugin-sdk/easy-fold.js");

let pluginGraph: PluginSdkFold;
let stateDir: string;
let configPath: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["FOLD_URL", "EASY_CONFIG_PATH", "OPENCLAW_CONFIG_PATH"] as const;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  stateDir = await mkdtemp(path.join(os.tmpdir(), "fold-two-graph-"));
  configPath = path.join(stateDir, "easy.json");
  process.env.EASY_CONFIG_PATH = configPath;
  await writeFile(configPath, JSON.stringify({ fold: { url: "https://first.example/fold" } }), "utf8");

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["easy/plugin-sdk/easy-fold"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/easy-fold\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import("easy/plugin-sdk/easy-fold")) as PluginSdkFold;
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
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
    // of the process, and with two caches the gateway would now read the NEW
    // value while the plugin kept the old one.
    await writeFile(
      configPath,
      JSON.stringify({ fold: { url: "https://second.example/fold" } }),
      "utf8",
    );

    expect(getFoldBaseUrl()).toBe("https://first.example/fold");
    expect(isFoldConfigured()).toBe(true);
    expect(pluginGraph.getFoldBaseUrl()).toBe(getFoldBaseUrl());
  });

  it("holds the credential store's queue and migration guard in one record", () => {
    // The plugin graph has evaluated the module, so the record exists. Asking
    // for it again must hand back that record rather than build the sentinel.
    const sentinel = { migrationPromise: null, mutationQueue: Promise.resolve(), sentinel: true };
    const record = resolveGlobalSingleton(
      Symbol.for("easy.knowledge.fold-source-credentials.state"),
      () => sentinel,
    );

    expect(record, "a second graph built its own credential-store state").not.toBe(sentinel);

    // And the gateway writes THAT record: the reset the suites call is what
    // clears the migration guard the plugin graph would otherwise re-await.
    (record as { migrationPromise: Promise<void> | null }).migrationPromise = Promise.resolve();
    resetFoldSourceCredentialStoreForTests();
    expect((record as { migrationPromise: Promise<void> | null }).migrationPromise).toBeNull();
  });

  it("holds the endpoint migration guard and its report in one record", () => {
    const sentinel = { migrationPromise: null, latestReport: null, sentinel: true };
    const record = resolveGlobalSingleton(
      Symbol.for("easy.knowledge.fold-endpoint-credentials.state"),
      () => sentinel,
    );

    expect(record, "a second graph built its own endpoint-migration state").not.toBe(sentinel);
  });

  it("holds the cached client in one record", () => {
    const sentinel = { client: null, configCache: undefined, sentinel: true };
    const record = resolveGlobalSingleton(Symbol.for("easy.knowledge.fold-client.state"), () => sentinel);

    expect(record, "a second graph built its own client cache").not.toBe(sentinel);
    // The config cache proved above lives in this same record, so one client is
    // built per credential id for the whole process rather than per graph.
    expect((record as { configCache?: { url: string | null } }).configCache).toEqual({
      url: "https://first.example/fold",
    });
  });
});
