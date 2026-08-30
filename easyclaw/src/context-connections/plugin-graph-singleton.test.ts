import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  clearContextConnectionsServiceForTests,
  getContextConnectionsService,
} from "./default-service.js";

/**
 * The context-connections default wiring is ONE per process, across the plugin
 * loader's second graph.
 *
 * One consumer reaches it through the loader's graph since chunk 23's cutover
 * took the `context_connections.*` RPC handlers into the gateway: the
 * `context_connections` tool factory on `easy-context-connections`, whose body
 * resolves the wiring inside whatever graph loaded it. The accessor itself is
 * off that seam now, so this proof loads the wiring MODULE through the plugin
 * loader's jiti -- the same second evaluation the tool's own import gets. The
 * gateway's own callers import this module directly. Held in module scope,
 * each graph would build its own service over the same stores.
 *
 * Nothing in the wiring caches store rows today, so two would answer alike --
 * and would stop the first time one of them remembers something, silently and
 * only under a plugin, which is the worst shape a bug can have. The slot is
 * what makes that impossible rather than merely unlikely.
 */

type PluginSdkConnections = typeof import("../plugin-sdk/easy-context-connections.js");
type DefaultServiceModule = typeof import("./default-service.js");

let pluginGraph: DefaultServiceModule;
let seamGraph: PluginSdkConnections;
let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["EASY_CONFIG_PATH", "OPENCLAW_CONFIG_PATH", "OPENCLAW_STATE_DIR"] as const;

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  stateDir = await mkdtemp(path.join(os.tmpdir(), "connections-two-graph-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
  await writeFile(process.env.OPENCLAW_CONFIG_PATH, "{}\n", "utf8");

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["easy/plugin-sdk/easy-context-connections"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/easy-context-connections\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  seamGraph = (await jiti.import(
    "easy/plugin-sdk/easy-context-connections",
  )) as PluginSdkConnections;
  pluginGraph = (await jiti.import(
    path.join(path.dirname(modulePath), "default-service.ts"),
  )) as DefaultServiceModule;
});

afterAll(async () => {
  clearContextConnectionsServiceForTests();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(stateDir, { recursive: true, force: true });
});

describe("the context-connections wiring across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.getContextConnectionsService).not.toBe(getContextConnectionsService);
    expect(seamGraph.createContextConnectionsTool).toBeTypeOf("function");
  });

  it("builds one service, whichever graph asks first", async () => {
    // The plugin graph asks first, which is the production order: the loader
    // registers the tool factory and the RPC handlers before anything in the
    // gateway has reason to build the wiring.
    const fromPlugin = await pluginGraph.getContextConnectionsService();
    const fromGateway = await getContextConnectionsService();

    expect(fromGateway, "a second graph built its own wiring").toBe(fromPlugin);
    // And the other direction, on the built instance rather than the promise.
    expect(await pluginGraph.getContextConnectionsService()).toBe(fromGateway);
  });

  it("holds the built service in one record", () => {
    // The plugin graph has evaluated the module, so the record exists. Asking
    // for it again must hand back that record rather than build the sentinel.
    const sentinel = { service: undefined, sentinel: true };
    const record = resolveGlobalSingleton(
      Symbol.for("easy.context-connections.default-service"),
      () => sentinel,
    );

    expect(record, "a second graph built its own wiring slot").not.toBe(sentinel);
    expect((record as { service?: unknown }).service).toBeDefined();
  });

  it("lets the gateway reset the record the plugin graph reads", async () => {
    const before = await pluginGraph.getContextConnectionsService();
    clearContextConnectionsServiceForTests();
    const after = await pluginGraph.getContextConnectionsService();

    // The reset is the gateway's alone (it is off the seam), so this is the
    // proof that the plugin graph reads the record the gateway writes: a
    // module-scoped promise in the loader's graph would have survived it.
    expect(after).not.toBe(before);
    expect(await getContextConnectionsService()).toBe(after);
  });
});
