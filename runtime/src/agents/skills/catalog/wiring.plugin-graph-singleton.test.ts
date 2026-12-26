import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../../plugins/sdk-alias.js";
import { ensureSkillCatalog, resetSkillCatalogForTest } from "./wiring.js";

/**
 * The skill catalog is ONE per process across the plugin loader's second graph.
 *
 * The plugin reaches the catalog through `player-one/plugin-sdk/player-one-skills` ->
 * `agents/skills/resolution.ts` -> this module, which the loader evaluates in a
 * graph of its own, while the runtime's own callers import it directly. With
 * `instance` / `initPromise` / `sweepTimer` in module scope each graph builds
 * its own catalog: the boot scan runs twice, two five-minute sweep timers run
 * forever, both write the same snapshot file, and `resetSkillCatalogForTest`
 * clears only the half the caller happens to hold. Nothing raises -- the
 * instance just does twice the work and races itself on one file.
 *
 * `[skill-catalog] ready` is logged exactly once per catalog built, so counting
 * it is the discriminator.
 */

// catalogSkillMeta left the player-one-skills seam with chunk 23's trims; the
// process-global concern outlives the seam route, so the proof loads the
// resolution module by path in the loader's jiti.
type PluginSdkSkills = typeof import("../resolution.js");

let pluginGraph: PluginSdkSkills;
let home: string;
let previousHome: string | undefined;
let previousState: string | undefined;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "catalog-two-graph-"));
  previousHome = process.env.PLAYER_ONE_HOME;
  previousState = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  mkdirSync(join(home, ".1p"), { recursive: true });

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = await jiti.import<PluginSdkSkills>(
    join(dirname(fileURLToPath(import.meta.url)), "..", "resolution.ts"),
  );
});

afterAll(() => {
  resetSkillCatalogForTest();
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

describe("the skill catalog across both module graphs", () => {
  it("builds once, however many graphs ask for it", async () => {
    resetSkillCatalogForTest();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const gateway = await ensureSkillCatalog();
    // The plugin graph's route in: the seam's resolver consults the catalog.
    await pluginGraph.catalogSkillMeta("no-such-skill");
    // And again from the runtime, to prove nothing rebuilt in between.
    const gatewayAgain = await ensureSkillCatalog();

    const ready = log.mock.calls
      .map((c) => String(c[0] ?? ""))
      .filter((line) => line.includes("[skill-catalog] ready"));
    log.mockRestore();

    expect(gatewayAgain).toBe(gateway);
    // Two module-scoped instances would log this twice.
    expect(ready).toHaveLength(1);
  });

  it("clears in both graphs at once", async () => {
    resetSkillCatalogForTest();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    // Warm from the PLUGIN graph first -- the order production takes, since the
    // prompt builder gets there before any runtime caller.
    await pluginGraph.catalogSkillMeta("no-such-skill");
    resetSkillCatalogForTest();
    await pluginGraph.catalogSkillMeta("no-such-skill");

    const ready = log.mock.calls
      .map((c) => String(c[0] ?? ""))
      .filter((line) => line.includes("[skill-catalog] ready"));
    log.mockRestore();

    // One build, the reset, one rebuild. A reset that reached only the runtime's
    // half would leave the plugin graph warm and log this once.
    expect(ready).toHaveLength(2);
  });

  it("is genuinely two graphs, not one module twice", async () => {
    // Vacuity guard: if jiti returned the same module object, the assertions
    // above would hold for the wrong reason.
    const { catalogSkillMeta } = await import("../resolution.js");
    expect(pluginGraph.catalogSkillMeta).not.toBe(catalogSkillMeta);
  });
});
