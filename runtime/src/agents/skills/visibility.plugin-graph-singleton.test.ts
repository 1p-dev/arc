import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import {
  resetWorkspaceSkillsCacheForTest,
  resolveSkillVisibilityFromInputs,
  type SearchableSkill,
  type SkillVisibilityInputs,
} from "./visibility.js";

/**
 * The workspace-discovery cache is ONE per process across the plugin loader's
 * second graph.
 *
 * The prompt builder still lives in the plugin and reaches this resolver through
 * `player-one/plugin-sdk/player-one-skills`, which the loader evaluates in a graph of its
 * own, while the runtime's own callers import the module directly. With the
 * cache in module scope each graph would hold its own Map, so every workspace
 * would be scanned once per graph instead of once per change -- a full tree walk
 * with a frontmatter parse per SKILL.md, on the per-turn hot path this cache
 * exists to keep off the clock, and the very cost this programme spent a
 * fortnight removing. Nothing would raise; turns would just get slower.
 */

// resolveSkillVisibilityFromInputs left the player-one-skills seam with chunk 23's
// trims; the proof loads the visibility module by path in the loader's jiti.
type PluginSdkSkills = typeof import("./visibility.js");

let pluginGraph: PluginSdkSkills;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "visibility.ts"))) as PluginSdkSkills;
});

let home: string;
let workspace: string;
let scans: string[];

function entry(name: string): SearchableSkill {
  return { name, description: `${name} description`, tags: [], tier: "deferred", path: "" };
}

function inputs(): SkillVisibilityInputs {
  return {
    effective: { forceLoaded: [], hinted: [] },
    isSandbox: false,
    modeForced: [],
    searchIndex: [],
    discoverWorkspaceSkills: async (dir: string) => {
      scans.push(dir);
      return [entry("pack-skill")];
    },
    discoverProjectSkills: async () => [],
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-visibility-two-graph-"));
  workspace = join(home, "workspace");
  mkdirSync(join(workspace, "skills"), { recursive: true });
  writeFileSync(join(workspace, "skills", "keep"), "x", "utf8");
  scans = [];
  resetWorkspaceSkillsCacheForTest();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("the workspace-discovery cache across both module graphs", () => {
  it("is warmed by the gateway and reused by the plugin graph", async () => {
    await resolveSkillVisibilityFromInputs(inputs(), "agent", "sess", workspace);
    expect(scans).toEqual([workspace]);

    await pluginGraph.resolveSkillVisibilityFromInputs(inputs(), "agent", "sess", workspace);
    // A second Map would have scanned again here.
    expect(scans).toEqual([workspace]);
  });

  it("is warmed by the plugin graph and reused by the gateway", async () => {
    // The other direction, which is the one that actually happens in
    // production: the plugin's prompt builder gets there first.
    await pluginGraph.resolveSkillVisibilityFromInputs(inputs(), "agent", "sess", workspace);
    expect(scans).toEqual([workspace]);

    await resolveSkillVisibilityFromInputs(inputs(), "agent", "sess", workspace);
    expect(scans).toEqual([workspace]);
  });

  it("clears in both graphs at once", async () => {
    await resolveSkillVisibilityFromInputs(inputs(), "agent", "sess", workspace);
    expect(scans).toEqual([workspace]);

    // The reset reaches the plugin graph's view too, so the next call there
    // re-scans. Two Maps would leave the plugin graph's copy warm and this
    // would still read one scan.
    resetWorkspaceSkillsCacheForTest();
    await pluginGraph.resolveSkillVisibilityFromInputs(inputs(), "agent", "sess", workspace);
    expect(scans).toEqual([workspace, workspace]);
  });

  it("is genuinely two graphs, not one module twice", () => {
    // Vacuity guard: if jiti handed back the same module object, every
    // assertion above would hold for the wrong reason.
    expect(pluginGraph.resolveSkillVisibilityFromInputs).not.toBe(resolveSkillVisibilityFromInputs);
  });
});
