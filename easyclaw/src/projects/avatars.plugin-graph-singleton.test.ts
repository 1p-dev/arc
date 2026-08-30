import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
} from "../plugins/sdk-alias.js";
import { configureProjectAvatarStorage, projectAvatarImagePath } from "./avatars.js";

/**
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime this module is
 * evaluated a SECOND time in a registry of its own.
 *
 * The avatar storage handle must be one object across both. Boot configures
 * the state dir exactly once, through whichever copy `plugin/index.ts` reaches
 * -- and if the two graphs held separate handles the other copy would keep
 * `stateDir: null` for the life of the process. That does not fail at boot. It
 * fails later, on the first request the OTHER graph serves, as
 * `project_avatar_storage_unconfigured` from a route that worked yesterday.
 *
 * So the guarantee is asserted rather than assumed, in both directions.
 */

type AvatarsModule = typeof import("./avatars.js");

describe("project avatar storage across plugin loader module graphs", () => {
  let pluginGraph: AvatarsModule;
  let directory = "";

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of this module in its graph.
    expect(aliasMap["easy/plugin-sdk/easy-project-avatars"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/easy-project-avatars\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "avatars.ts"),
  )) as AvatarsModule;
  // The storage configure left the easy-project-avatars seam with chunk 23's
  // http move; the proof compiles the module by path -- the same second
  // evaluation any transitive plugin-graph import gets.
  }, 120_000);

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = "";
  });

  it("is a second evaluation, not the same module object", () => {
    // If jiti handed back this graph's module the test would prove nothing, so
    // assert the split it is written to defeat.
    expect(pluginGraph.configureProjectAvatarStorage).not.toBe(configureProjectAvatarStorage);
  });

  it("a state dir configured on the gateway graph is visible on the plugin graph", async () => {
    directory = await mkdtemp(join(tmpdir(), "avatar-graph-gateway-"));
    configureProjectAvatarStorage(directory);
    expect(pluginGraph.projectAvatarImagePath("proj-one")).toBe(
      projectAvatarImagePath("proj-one"),
    );
    expect(pluginGraph.projectAvatarImagePath("proj-one").startsWith(directory)).toBe(true);
  });

  it("a state dir configured on the plugin graph is visible on the gateway graph", async () => {
    // This is the direction that actually happens: boot runs in the plugin.
    directory = await mkdtemp(join(tmpdir(), "avatar-graph-plugin-"));
    pluginGraph.configureProjectAvatarStorage(directory);
    expect(projectAvatarImagePath("proj-two").startsWith(directory)).toBe(true);
  });
});
