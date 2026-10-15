import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { clearProjectEntityPresenceChecks, projectEntityPresence } from "./entity-presence.js";
import { bulkMembership, createProject, linkEntity, setSystemAgentIds } from "./store.js";

/**
 * The presence registry is written by the orchestration plugin, through the SDK,
 * and read by core: `store.ts` refuses a membership write only because the
 * plugin told it a job is gone. The plugin loader aliases `player-one/plugin-sdk/*`
 * onto `src/**` and compiles it with its own jiti instance, so outside a dist
 * runtime every core module the SDK re-exports is evaluated a SECOND time in a
 * registry of its own.
 *
 * A module-level `Map` would therefore exist once per graph, and core would read
 * an empty copy: the guard would silently stop refusing anything while every
 * same-graph unit test still passed. That is why the registry lives on
 * `globalThis` via `resolveGlobalMap` keyed with `Symbol.for`. These tests hold
 * both graphs at once and assert they meet. Background: old tracker #240 and the
 * vault's equivalent guard in `src/vault/plugin-graph-singleton.test.ts`.
 */

type PluginSdkProjects = typeof import("../plugin-sdk/projects.js");

let pluginGraph: PluginSdkProjects;
let directory = "";

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of these modules in its graph.
  expect(aliasMap["player-one/plugin-sdk/projects"]?.replace(/\\/g, "/")).toMatch(/\/src\/plugin-sdk\/projects\.ts$/);
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import("player-one/plugin-sdk/projects")) as PluginSdkProjects;
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-projects-graph-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  clearProjectEntityPresenceChecks();
  pluginGraph.clearProjectEntityPresenceChecks();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

afterAll(() => {
  clearProjectEntityPresenceChecks();
});

describe("entity presence registry across plugin loader module graphs", () => {
  it("really is a second copy, so the convergence assertions cannot pass vacuously", () => {
    expect(pluginGraph.clearProjectEntityPresenceChecks).not.toBe(clearProjectEntityPresenceChecks);
    expect(pluginGraph.projectEntityPresence).not.toBe(projectEntityPresence);
  });

  it("lets core read a check the plugin graph registered", () => {
    const project = createProject({ name: "Delivery" });
    // The plugin owns the jobs table, so this is the direction that matters:
    // the registration happens in the plugin's graph, the refusal in core's.
    pluginGraph.registerProjectEntityPresenceCheck("job", (entityId) => entityId === "job-real");

    expect(projectEntityPresence("job", "job-real")).toBe("present");
    expect(projectEntityPresence("job", "job-ghost")).toBe("absent");
    expect(() => linkEntity("job", "job-ghost", project.id)).toThrow("project_entity_not_found:job:job-ghost");
    linkEntity("job", "job-real", project.id);
    expect(bulkMembership("job")).toEqual({ "job-real": [project.id] });
  });

  it("lets the plugin graph read a check core registered, and clears in both directions", () => {
    pluginGraph.registerProjectEntityPresenceCheck("contact_list", () => false);
    expect(pluginGraph.projectEntityPresence("contact_list", "list-a")).toBe("absent");
    expect(projectEntityPresence("contact_list", "list-a")).toBe("absent");

    // A clear through either copy has to empty the one shared registry, or a
    // test-only reset would leave a live check behind in the other graph.
    clearProjectEntityPresenceChecks();
    expect(pluginGraph.projectEntityPresence("contact_list", "list-a")).toBe("unknown");
    expect(projectEntityPresence("contact_list", "list-a")).toBe("unknown");
  });
});
