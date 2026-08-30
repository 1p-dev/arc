/**
 * Backup's four registries and its reaper timer are ONE each per process,
 * across the plugin loader's second graph.
 *
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so `easy/plugin-sdk/easy-backup` evaluates the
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
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { configureSkillRoots } from "./pack.js";
import { configureSkillApplyRoot, configureSystemNoteApplyRoots } from "./apply.js";
import {
  configureScheduledTaskAdapter,
  getScheduledTaskAdapter,
  type ScheduledTaskAdapter,
} from "./scheduled-task-adapter.js";
import { startBackupTtlCleaner, stopBackupTtlCleaner } from "./ttl-cleaner.js";

type PluginSdkBackup = typeof import("../plugin-sdk/easy-backup.js");

interface BackupSkillRoots {
  skillRoots: string[];
  systemSkillRoots: string[];
}
interface BackupApplyRoots {
  skillApplyRoot: string | null;
  systemNoteApplyRoots: string[];
}
interface ScheduledTaskAdapterSlot {
  adapter: ScheduledTaskAdapter | null;
}
interface TtlCleanerSlot {
  timer: NodeJS.Timeout | null;
}

const SKILL_ROOTS_SLOT = Symbol.for("easy.backup.skill-roots");
const APPLY_ROOTS_SLOT = Symbol.for("easy.backup.apply-roots");
const ADAPTER_SLOT = Symbol.for("easy.backup.scheduled-task-adapter");
const CLEANER_SLOT = Symbol.for("easy.backup.ttl-cleaner");

/** Reaching for a slot that must already exist. The factory throwing IS the assertion. */
function slot<T>(key: symbol, what: string): T {
  return resolveGlobalSingleton<T>(key, () => {
    throw new Error(`${what} is not on the shared singleton: each graph has its own`);
  });
}

let pluginGraph: PluginSdkBackup;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["easy/plugin-sdk/easy-backup"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/easy-backup\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import("easy/plugin-sdk/easy-backup")) as PluginSdkBackup;
}, 180_000);

afterAll(() => {
  stopBackupTtlCleaner();
  configureScheduledTaskAdapter(null);
});

describe("backup state across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    // The control for every case below: if this were the same function object
    // the graphs would not be separate and nothing here would prove anything.
    expect(pluginGraph.configureSkillRoots).not.toBe(configureSkillRoots);
    expect(pluginGraph.startBackupTtlCleaner).not.toBe(startBackupTtlCleaner);
  });

  it("the plugin graph's configureSkillRoots is visible to this graph's packer", () => {
    pluginGraph.configureSkillRoots(["/probe/plugin-graph/custom-skills"]);
    pluginGraph.configureSystemSkillRoots(["/probe/plugin-graph/skills"]);

    const roots = slot<BackupSkillRoots>(SKILL_ROOTS_SLOT, "the backup skill roots");
    expect(roots.skillRoots).toEqual(["/probe/plugin-graph/custom-skills"]);
    expect(roots.systemSkillRoots).toEqual(["/probe/plugin-graph/skills"]);

    // And the reverse direction: this graph writes, the plugin graph reads the
    // same box. One box, two writers, one truth.
    configureSkillRoots(["/probe/gateway-graph/custom-skills"]);
    expect(roots.skillRoots).toEqual(["/probe/gateway-graph/custom-skills"]);
  });

  it("the plugin graph's apply roots are visible to this graph's applier", () => {
    pluginGraph.configureSkillApplyRoot("/probe/plugin-graph/apply");
    pluginGraph.configureSystemNoteApplyRoots(["/probe/plugin-graph/notes"]);

    const roots = slot<BackupApplyRoots>(APPLY_ROOTS_SLOT, "the backup apply roots");
    expect(roots.skillApplyRoot).toBe("/probe/plugin-graph/apply");
    expect(roots.systemNoteApplyRoots).toEqual(["/probe/plugin-graph/notes"]);

    configureSkillApplyRoot("/probe/gateway-graph/apply");
    configureSystemNoteApplyRoots(["/probe/gateway-graph/notes"]);
    expect(roots.skillApplyRoot).toBe("/probe/gateway-graph/apply");
    expect(roots.systemNoteApplyRoots).toEqual(["/probe/gateway-graph/notes"]);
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
    expect(() => getScheduledTaskAdapter()).toThrow(
      "scheduled-task backup adapter is unavailable",
    );

    configureScheduledTaskAdapter(hostAdapter);
    const box = slot<ScheduledTaskAdapterSlot>(ADAPTER_SLOT, "the scheduled-task adapter");
    expect(box.adapter).toBe(hostAdapter);
    // Read it back through THIS graph's accessor, which is what the packer uses.
    expect(getScheduledTaskAdapter()).toBe(hostAdapter);

    configureScheduledTaskAdapter(null);
    expect(box.adapter).toBeNull();
  });

  it("the reaper started in the plugin graph is the only reaper", () => {
    // This is the case the plugin's own `globalThis.__backupTtlStarted` flag
    // used to cover. The box makes it the module's guard instead.
    stopBackupTtlCleaner();
    const box = slot<TtlCleanerSlot>(CLEANER_SLOT, "the backup TTL cleaner timer");
    expect(box.timer).toBeNull();

    pluginGraph.startBackupTtlCleaner();
    const first = box.timer;
    expect(first).not.toBeNull();

    // A second start from EITHER graph is a no-op, not a second interval.
    pluginGraph.startBackupTtlCleaner();
    expect(box.timer).toBe(first);
    startBackupTtlCleaner();
    expect(box.timer).toBe(first);

    // And this graph's stop really stops the plugin graph's timer.
    stopBackupTtlCleaner();
    expect(box.timer).toBeNull();
  });
});
