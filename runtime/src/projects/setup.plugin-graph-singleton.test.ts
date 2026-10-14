import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { canonicalProjectWorkspacePath } from "./setup.js";

/**
 * The two provisioning guards are ONE pair per process across the plugin
 * loader's second graph.
 *
 * `createProvisionedProject` and the projects-changed reconciler have always
 * been different callers, and the seam puts them in different module graphs:
 * the plugin's boot registers the reconciler, while `tools/project-admin.ts`
 * provisions through the same functions -- and so does the backup importer,
 * which is runtime code as of chunk 21 but is still reached in the plugin's
 * graph, because the plugin registers the backup RPCs through
 * `player-one/plugin-sdk/player-one-backup`. Split the pair
 * and both guards fail open together -- the reconciler starts a second
 * provisioning pass over the canonical Workspace path while the first holds it,
 * and the lock does not see it because it is a different map. Neither throws;
 * the symptom is two passes racing over one directory.
 */
type PluginSdkProjects = typeof import("../plugin-sdk/projects.js");
type SetupGuards = { locks: Map<string, unknown>; createDepth: number };

const GUARD_SLOT = Symbol.for("player-one.projects.setup-guards");
let pluginGraph: PluginSdkProjects;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/projects"]?.replace(/\\/g, "/")).toMatch(/\/src\/plugin-sdk\/projects\.ts$/);
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  // The plugin graph evaluates first, so the slot below is populated by the
  // loader's copy rather than by this file's own import.
  pluginGraph = (await jiti.import("player-one/plugin-sdk/projects")) as PluginSdkProjects;
}, 180_000);

describe("the project setup guards are one pair across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.canonicalProjectWorkspacePath).not.toBe(canonicalProjectWorkspacePath);
    // Same answer either side: the canonical path is a pure function of the id,
    // and both graphs must agree on it or they would provision two directories
    // before the guards ever came into it.
    const id = "11111111-1111-4111-8111-111111111111";
    expect(pluginGraph.canonicalProjectWorkspacePath(id)).toBe(canonicalProjectWorkspacePath(id));
  });

  it("both evaluations resolve the same guard pair, not one each", () => {
    // If the guards were module-scoped, NEITHER graph would have populated the
    // slot and this factory would run. Reaching for it is the assertion.
    const guards = resolveGlobalSingleton<SetupGuards>(GUARD_SLOT, () => {
      throw new Error("the setup guards are not on the shared singleton: each graph has its own");
    });
    expect(guards.locks).toBeInstanceOf(Map);
    expect(typeof guards.createDepth).toBe("number");
  });

  it("holds the lock map and the depth as ONE mutable pair", () => {
    const guards = resolveGlobalSingleton<SetupGuards>(GUARD_SLOT, () => {
      throw new Error("slot empty");
    });
    const again = resolveGlobalSingleton<SetupGuards>(GUARD_SLOT, () => {
      throw new Error("slot empty");
    });

    // The depth is a NUMBER, so the slot has to hold a box: resolving twice
    // must give the same object, or an increment made through one reference
    // would be invisible through the other and the reconciler would never see
    // a create in flight.
    expect(again).toBe(guards);
    const before = guards.createDepth;
    guards.createDepth += 1;
    expect(again.createDepth).toBe(before + 1);
    guards.createDepth = before;

    const sentinel = Promise.resolve("sentinel");
    guards.locks.set("zz-probe", sentinel);
    expect(again.locks.get("zz-probe")).toBe(sentinel);
    guards.locks.delete("zz-probe");
  });
});
