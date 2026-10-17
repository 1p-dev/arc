/**
 * Backup's four registries and its reaper timer are ONE each per process,
 * across the plugin loader's second graph.
 *
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so `player-one/plugin-sdk/player-one-backup` evaluates the
 * whole backup domain a SECOND time. That is not theoretical here: the plugin
 * is where the backup layer is configured and started. `plugin/index.ts` calls
 * the four `configure*` roots and `startBackupTtlCleaner` through the seam, and
 * the RPC handlers it registers install the host's scheduled-task adapter from
 * their call context.
 *
 * Split, each of the five fails silently and differently:
 *   - skill roots: a shared-skill export walks an empty root list, finds
 *     nothing, and reports a successful export of nothing
 *   - apply roots: an imported skill is written nowhere, or the applier throws
 *     "skill apply root not configured" on an instance whose boot configured it
 *   - system-note roots: every system note is skipped as "not present here"
 *   - scheduled-task adapter: a scheduled-task export refuses "unavailable"
 *     while the boot log says the host wired one
 *   - the reaper timer: two reapers on two five-minute clocks, two
 *     `export.expired` audit entries per expiry, two `rmSync` calls racing
 *
 * None of them throws where an operator would see it. This is the evidence
 * that the slots are shared, taken from the loader's own graph.
 */
import { dirname, join } from "node:path";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  backupSkillApplyRoot,
  backupSystemNoteApplyRoots,
  clearBackupApplyRootOverridesForTests,
  configureSkillApplyRoot,
  configureSystemNoteApplyRoots,
} from "./apply.js";
import {
  backupSkillRoots,
  backupSystemSkillRoots,
  clearBackupSkillRootOverridesForTests,
  configureSkillRoots,
} from "./pack.js";
import {
  configureScheduledTaskAdapter,
  getScheduledTaskAdapter,
  type ScheduledTaskAdapter,
} from "./scheduled-task-adapter.js";
import { startBackupTtlCleaner, stopBackupTtlCleaner } from "./ttl-cleaner.js";

type PluginSdkBackup = typeof import("../backup/gateway.js") & typeof import("../backup/ttl-cleaner.js");
type PluginPack = typeof import("./pack.js");
type PluginApply = typeof import("./apply.js");

interface BackupSkillRoots {
  skillRoots: string[] | null;
  systemSkillRoots: string[] | null;
}
interface BackupApplyRoots {
  skillApplyRoot: string | null;
  systemNoteApplyRoots: string[] | null;
}
interface ScheduledTaskAdapterSlot {
  adapter: ScheduledTaskAdapter | null;
}
interface TtlCleanerSlot {
  unregister: (() => void) | null;
}

const SKILL_ROOTS_SLOT = Symbol.for("player-one.backup.skill-roots");
const APPLY_ROOTS_SLOT = Symbol.for("player-one.backup.apply-roots");
const ADAPTER_SLOT = Symbol.for("player-one.backup.scheduled-task-adapter");
const CLEANER_SLOT = Symbol.for("player-one.backup.ttl-cleaner");

/** Reaching for a slot that must already exist. The factory throwing IS the assertion. */
function slot<T>(key: symbol, what: string): T {
  return resolveGlobalSingleton<T>(key, () => {
    throw new Error(`${what} is not on the shared singleton: each graph has its own`);
  });
}

let pluginGraph: PluginSdkBackup;
let pluginPack: PluginPack;
let pluginApply: PluginApply;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const here = path.dirname(modulePath);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  // The seam is what the plugin actually imports; the two root modules are
  // reached through it, so importing them from the SAME jiti instance gives the
  // same evaluations the seam holds rather than a third graph.
  pluginGraph = Object.assign(
    {},
    await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "..", "backup", "gateway.ts")),
    await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "..", "backup", "ttl-cleaner.ts")),
  ) as PluginSdkBackup;
  pluginPack = (await jiti.import(path.join(here, "pack.ts"))) as PluginPack;
  pluginApply = (await jiti.import(path.join(here, "apply.ts"))) as PluginApply;
}, 180_000);

afterAll(() => {
  stopBackupTtlCleaner();
  configureScheduledTaskAdapter(null);
  clearBackupSkillRootOverridesForTests();
  clearBackupApplyRootOverridesForTests();
});

describe("backup state across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    // The control for every case below: if this were the same function object
    // the graphs would not be separate and nothing here would prove anything.
    expect(pluginPack.configureSkillRoots).not.toBe(configureSkillRoots);
    expect(pluginGraph.startBackupTtlCleaner).not.toBe(startBackupTtlCleaner);
  });

  it("both graphs resolve the SAME skill roots from the canon, with no override", () => {
    // This is what the roots fix buys. They used to be handed in by the
    // plugin's boot, so only the graph that received them had them; now each
    // graph asks the canon and the two cannot disagree.
    clearBackupSkillRootOverridesForTests();
    clearBackupApplyRootOverridesForTests();

    expect(pluginPack.backupSkillRoots()).toEqual(backupSkillRoots());
    expect(pluginPack.backupSystemSkillRoots()).toEqual(backupSystemSkillRoots());
    expect(pluginApply.backupSkillApplyRoot()).toBe(backupSkillApplyRoot());
    expect(pluginApply.backupSystemNoteApplyRoots()).toEqual(backupSystemNoteApplyRoots());

    // Vacuity guard: the canon really answered rather than both sides agreeing
    // on an empty list.
    expect(backupSkillRoots()).toHaveLength(1);
    expect(backupSystemSkillRoots()).toHaveLength(2);
  });

  it("an override taken in one graph is the override the other graph reads", () => {
    pluginPack.configureSkillRoots(["/probe/plugin-graph/custom-skills"]);
    pluginPack.configureSystemSkillRoots(["/probe/plugin-graph/skills"]);

    const roots = slot<BackupSkillRoots>(SKILL_ROOTS_SLOT, "the backup skill roots");
    expect(roots.skillRoots).toEqual(["/probe/plugin-graph/custom-skills"]);
    expect(backupSkillRoots()).toEqual(["/probe/plugin-graph/custom-skills"]);
    expect(backupSystemSkillRoots()).toEqual(["/probe/plugin-graph/skills"]);

    // And the reverse direction: this graph writes, the plugin graph reads the
    // same box. One box, two writers, one truth.
    configureSkillRoots(["/probe/gateway-graph/custom-skills"]);
    expect(pluginPack.backupSkillRoots()).toEqual(["/probe/gateway-graph/custom-skills"]);

    // Clearing in one graph restores the canon in the other, rather than
    // leaving a fixture root behind for the next suite to read as "the canon".
    clearBackupSkillRootOverridesForTests();
    expect(pluginPack.backupSkillRoots()).toEqual(backupSkillRoots());
    expect(roots.skillRoots).toBeNull();
  });

  it("the apply-root override is one box across both graphs", () => {
    pluginApply.configureSkillApplyRoot("/probe/plugin-graph/apply");
    pluginApply.configureSystemNoteApplyRoots(["/probe/plugin-graph/notes"]);

    const roots = slot<BackupApplyRoots>(APPLY_ROOTS_SLOT, "the backup apply roots");
    expect(roots.skillApplyRoot).toBe("/probe/plugin-graph/apply");
    expect(backupSkillApplyRoot()).toBe("/probe/plugin-graph/apply");
    expect(backupSystemNoteApplyRoots()).toEqual(["/probe/plugin-graph/notes"]);

    configureSkillApplyRoot("/probe/gateway-graph/apply");
    configureSystemNoteApplyRoots(["/probe/gateway-graph/notes"]);
    expect(pluginApply.backupSkillApplyRoot()).toBe("/probe/gateway-graph/apply");
    expect(pluginApply.backupSystemNoteApplyRoots()).toEqual(["/probe/gateway-graph/notes"]);

    clearBackupApplyRootOverridesForTests();
    expect(pluginApply.backupSkillApplyRoot()).toBe(backupSkillApplyRoot());
  });

  it("an adapter installed in one graph is the adapter the other graph reads", () => {
    // The production shape exactly: an RPC handler registered from the plugin
    // installs it, and the packer that lists scheduled tasks reads it.
    const hostAdapter: ScheduledTaskAdapter = {
      list: async () => [{ id: "task-1" }],
      getJob: () => undefined,
      restorePortable: async (job) => job,
      remove: async () => ({ removed: false }),
    };

    configureScheduledTaskAdapter(null);
    expect(() => getScheduledTaskAdapter()).toThrow("scheduled-task backup adapter is unavailable");

    configureScheduledTaskAdapter(hostAdapter);
    const box = slot<ScheduledTaskAdapterSlot>(ADAPTER_SLOT, "the scheduled-task adapter");
    expect(box.adapter).toBe(hostAdapter);
    // Read it back through THIS graph's accessor, which is what the packer uses.
    expect(getScheduledTaskAdapter()).toBe(hostAdapter);

    configureScheduledTaskAdapter(null);
    expect(box.adapter).toBeNull();
  });

  it("survives the plugin registering four times in one process", () => {
    // The plugin's `register()` runs more than once per process on a real boot
    // -- four passes were observed on mai -- and deploy 63 went down because a
    // sibling chunk's slot registration THREW on the second pass. Nothing in
    // this domain's boot wiring may do that: a repeat pass must be a no-op,
    // never an error and never a second timer or a second adapter.
    stopBackupTtlCleaner();
    configureScheduledTaskAdapter(null);

    const cron: ScheduledTaskAdapter = {
      list: async () => [],
      getJob: () => undefined,
      restorePortable: async (job: Parameters<ScheduledTaskAdapter["restorePortable"]>[0]) => job,
      remove: async () => ({ removed: false }),
    };
    const handlers = new Map<string, unknown>();
    const api = {
      registerGatewayMethod: (name: string, handler: unknown) => {
        handlers.set(name, handler);
      },
    };

    // Four passes of exactly what plugin/index.ts does at boot.
    for (let pass = 0; pass < 4; pass++) {
      expect(
        () => {
          pluginGraph.startBackupTtlCleaner();
          pluginGraph.registerBackupGatewayMethods(
            api as Parameters<typeof pluginGraph.registerBackupGatewayMethods>[0],
            { platformVersion: "test" },
          );
          configureScheduledTaskAdapter(cron);
        },
        `pass ${pass + 1}`,
      ).not.toThrow();
    }

    const cleanerBox = slot<TtlCleanerSlot>(CLEANER_SLOT, "the backup TTL cleaner's registration");
    const adapterBox = slot<ScheduledTaskAdapterSlot>(ADAPTER_SLOT, "the scheduled-task adapter");
    expect(cleanerBox.unregister).toBeTypeOf("function");
    expect(adapterBox.adapter).toBe(cron);
    // Twenty-seven names (twenty with Go live, the estimate's release, the
    // paged counts and items and the export's notes, and the move's seven), not
    // a hundred and eight: a registrar that appended per pass would still
    // "work" here and be wrong.
    expect(handlers.size).toBe(27);

    stopBackupTtlCleaner();
    configureScheduledTaskAdapter(null);
  });

  it("the reaper started in the plugin graph is the only reaper", () => {
    // This is the case the plugin's own `globalThis.__backupTtlStarted` flag
    // used to cover. The box makes it the module's guard instead.
    stopBackupTtlCleaner();
    const box = slot<TtlCleanerSlot>(CLEANER_SLOT, "the backup TTL cleaner's registration");
    expect(box.unregister).toBeNull();

    pluginGraph.startBackupTtlCleaner();
    const first = box.unregister;
    expect(first).toBeTypeOf("function");

    // A second start from EITHER graph is a no-op, not a second job (which the
    // maintenance scheduler would refuse by name).
    expect(() => pluginGraph.startBackupTtlCleaner()).not.toThrow();
    expect(box.unregister).toBe(first);
    expect(() => startBackupTtlCleaner()).not.toThrow();
    expect(box.unregister).toBe(first);

    // And this graph's stop really takes the plugin graph's job off.
    stopBackupTtlCleaner();
    expect(box.unregister).toBeNull();
    expect(() => startBackupTtlCleaner()).not.toThrow();
    stopBackupTtlCleaner();
  });
});
