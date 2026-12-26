import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { ensureOrchestrationSkills, getSearchIndex, resetSearchIndexForTest } from "./sync.js";

/**
 * The search index is ONE per process across the plugin loader's second graph.
 *
 * The plugin's boot calls `ensureOrchestrationSkills` through
 * `player-one/plugin-sdk/player-one-skills`, which the loader evaluates in a graph of its
 * own, while `skills_search`, `context_search` and the hinted-metadata lookup
 * read `getSearchIndex()` -- some of them from the runtime's graph. Two
 * module-scoped arrays would leave one filled and the other permanently empty:
 * every search answering nothing and every hinted row rendering blank, with no
 * error anywhere and nothing in the logs. This is matrix row C7.
 */

// The sync surface left the player-one-skills seam with chunk 23's boot move; the
// process-global concern outlives the seam route, so the proof loads the
// sync module by path in the loader's jiti.
type PluginSdkSkills = typeof import("./sync.js");

let pluginGraph: PluginSdkSkills;
let home: string;
let bundle: string;
let previousHome: string | undefined;
let previousState: string | undefined;
const log = { info: () => {}, warn: () => {} };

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
  pluginGraph = await jiti.import<PluginSdkSkills>(join(dirname(fileURLToPath(import.meta.url)), "sync.ts"));
});

/**
 * A bundle small enough to sync fast; the prune's health guard skips it.
 *
 * The skill names carry a per-case suffix. The index is process-global and only
 * the RUNTIME's copy can be reset from here -- the plugin graph's is reachable
 * only through the seam, which rightly does not carry a test hook -- so without
 * unique names a case reads an earlier case's leftovers and passes whatever the
 * code does. That is exactly how the first draft of this file agreed with the
 * module-scoped index it was written to reject.
 */
let caseId = 0;
let alpha = "";
let beta = "";

function buildBundle(): void {
  const skills: Array<Record<string, unknown>> = [];
  caseId += 1;
  alpha = `alpha-skill-${caseId}`;
  beta = `beta-skill-${caseId}`;
  for (const name of ["skill-router", alpha, beta]) {
    const content = `---\nname: ${name}\ndescription: ${name} body\ntier: deferred\ntags: []\n---\n\n# ${name}\n`;
    mkdirSync(join(bundle, "skills", name), { recursive: true });
    writeFileSync(join(bundle, "skills", name, "SKILL.md"), content, "utf8");
    skills.push({
      name,
      kind: "universal",
      tier: "deferred",
      description: `${name} body`,
      tags: [],
      md5: createHash("md5").update(content).digest("hex"),
    });
  }
  writeFileSync(join(bundle, "skills-index.json"), JSON.stringify({ version: 1, skills }), "utf8");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sync-two-graph-"));
  bundle = join(home, "bundle");
  mkdirSync(bundle, { recursive: true });
  previousHome = process.env.PLAYER_ONE_HOME;
  previousState = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  mkdirSync(join(home, ".1p"), { recursive: true });
  buildBundle();
  // The index is process-global. Without this a case passes on the previous
  // case's state, which is exactly how the first draft of this file agreed with
  // a module-scoped index it was written to reject.
  resetSearchIndexForTest();
});

afterEach(() => {
  if (previousHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = previousHome;
  }
  if (previousState === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousState;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("the skills search index across both module graphs", () => {
  it("is filled by the plugin graph and read by the gateway", async () => {
    // The order production takes: the plugin's boot syncs, runtime callers read.
    await pluginGraph.ensureOrchestrationSkills(log, [bundle]);

    const names = getSearchIndex().map((s) => s.name);
    expect(names).toContain(alpha);
    expect(names).toContain(beta);
  });

  it("is filled by the gateway and read by the plugin graph", async () => {
    await ensureOrchestrationSkills(log, [bundle]);

    const names = pluginGraph.getSearchIndex().map((s) => s.name);
    expect(names).toContain(alpha);
    expect(names).toContain(beta);
  });

  it("serves searches from either graph off the one index", async () => {
    await pluginGraph.ensureOrchestrationSkills(log, [bundle]);

    const fromGateway = await (await import("./sync.js")).searchSkills(alpha, 3);
    const fromPlugin = await pluginGraph.searchSkills(alpha, 3);
    expect(fromGateway.map((s) => s.name)).toEqual(fromPlugin.map((s) => s.name));
    expect(fromGateway.map((s) => s.name)).toContain(alpha);
  });

  it("is genuinely two graphs, not one module twice", () => {
    // Vacuity guard: same module object would make all of the above hold for
    // the wrong reason.
    expect(pluginGraph.getSearchIndex).not.toBe(getSearchIndex);
  });
});
