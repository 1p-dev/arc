import nodeFs, * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One definition can be made unwritable, for the case where the migration is
// cut short. Everything else in the storage module is the real thing.
const storageFault = vi.hoisted(() => ({ unwritable: new Set<string>() }));
vi.mock("../../runtime/src/agents/tools/dynamic/storage.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../runtime/src/agents/tools/dynamic/storage.js")>();
  return {
    ...real,
    rewriteDefinitionSync: (def: { name: string }) => {
      if (storageFault.unwritable.has(def.name)) {
        throw new Error("EACCES: fixture");
      }
      real.rewriteDefinitionSync(def as Parameters<typeof real.rewriteDefinitionSync>[0]);
    },
  };
});

import { updatePluginStateFile } from "../../runtime/src/agents/agent-record/plugin-state-file.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../runtime/src/agents/policy/local-resource-principal.js";
import { resolveAgentTools } from "../../runtime/src/agents/registry/provision-tool-policy.js";
import { setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import { registerAllOnBoot } from "../../runtime/src/agents/tools/dynamic/registrar.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";
import {
  adoptToolConfigFrom,
  deleteAgentToolConfig,
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
  TOOL_CONFIG_VERSION,
} from "../../runtime/src/agents/tools/registry/agent-tool-config.js";

/**
 * The `coder` tool group went on 2026-11-11 and its agents are `worker` now.
 * Dynamic tools are aimed at groups by name, so reading the two names as one
 * would have handed every tool aimed at `coder` to every worker, and every tool
 * aimed at `worker` to the agents that were `coder`.
 *
 * The rule held here: across the tool config migration that ends the group,
 * every agent holds exactly the dynamic tools it held before. A tool aimed at
 * `coder` is aimed at the agents that were `coder` by id, and each of those
 * agents has the `worker` tools it did not have in its stored `deny`.
 *
 * Each case goes through the boot's own order (`loadToolConfigCache`, then the
 * registrar's scan of the definitions) and asks `resolveAgentTools`, the one
 * path that decides what an agent is registered with.
 */

const BEFORE_THE_GROUP_WENT = TOOL_CONFIG_VERSION - 1;

let stateDir: string;
const savedEnv = new Map<string, string | undefined>();

const statePath = () => path.join(stateDir, "plugin-state.json");
const definitionPath = (name: string) => path.join(stateDir, "dynamic-tools", name, "definition.json");

function writeState(toolConfig: Record<string, unknown>, toolConfigVersion: number = BEFORE_THE_GROUP_WENT): void {
  fs.writeFileSync(statePath(), JSON.stringify({ toolConfigVersion, toolConfig }, null, 2) + "\n", "utf-8");
}

function readState(): { toolConfigVersion: number; toolConfig: Record<string, Record<string, unknown>> } {
  return JSON.parse(fs.readFileSync(statePath(), "utf-8"));
}

function writeAgents(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH as string, JSON.stringify({ agents: { list: agents } }), "utf-8");
  invalidateAgentLocalResourcePrincipalCache();
}

type Aim = { agents?: string[]; groups?: string[] };

function writeTool(name: string, aim: Aim, extra: Partial<DynamicToolDefinition> = {}): void {
  const definition = {
    name,
    description: `${name} is a fixture with a long enough description`,
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "https://api.example.test/x" },
    response: { fields: [] },
    ...(aim.agents && { availableToAgents: aim.agents }),
    ...(aim.groups && { availableToGroups: aim.groups }),
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    verification: { status: "verified", testedAt: "2026-07-02T00:00:00Z", mode: "live", by: "main" },
    ...extra,
  };
  fs.mkdirSync(path.dirname(definitionPath(name)), { recursive: true });
  fs.writeFileSync(definitionPath(name), JSON.stringify(definition, null, 2) + "\n", "utf-8");
}

const readTool = (name: string) => JSON.parse(fs.readFileSync(definitionPath(name), "utf-8")) as DynamicToolDefinition;
const toolBytes = (name: string) => fs.readFileSync(definitionPath(name), "utf-8");

/** The boot, in its order: the tool config first (which migrates), then the registrar's scan. */
function boot(): void {
  loadToolConfigCache();
  registerAllOnBoot({ registerTool: () => {}, logger: { info: () => {}, warn: () => {} } });
}

/** Which of the fixture's dynamic tools an agent is registered with. */
function dynamicToolsOf(agentId: string, options: { jailed?: boolean; isDefault?: boolean } = {}): string[] {
  const resolved = resolveAgentTools(agentId, "worker", options.isDefault ?? false, options.jailed ?? false);
  const granted = new Set([...(resolved.allow ?? []), ...(resolved.alsoAllow ?? [])]);
  return fs
    .readdirSync(path.join(stateDir, "dynamic-tools"))
    .filter((name) => granted.has(name))
    .toSorted();
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "former-group-dynamic-tools-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  fs.mkdirSync(path.join(stateDir, "dynamic-tools"));
  writeAgents([{ id: "ada" }, { id: "bob" }, { id: "cy" }, { id: "mo" }]);
  storageFault.unwritable.clear();
  setCatalogue([]);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
  setCatalogue([]);
  invalidateAgentLocalResourcePrincipalCache();
  vi.restoreAllMocks();
});

// ada was stored as `coder`; bob is stored as `worker`; cy has no stored
// override and is a worker by role; mo is stored as `main`.
const team = {
  ada: { group: "coder", alsoAllow: ["oc_cron"], deny: ["web_search"], updatedAt: 1000 },
  bob: { group: "worker", alsoAllow: [], deny: [] },
  mo: { group: "main", alsoAllow: [], deny: [] },
};

describe("a dynamic tool aimed at the former `coder` group", () => {
  it("reaches the agents that were `coder`, and no worker", () => {
    writeState(team);
    writeTool("for_coders", { groups: ["coder"] });

    boot();

    expect(dynamicToolsOf("ada")).toEqual(["for_coders"]);
    expect(dynamicToolsOf("bob")).toEqual([]);
    expect(dynamicToolsOf("cy")).toEqual([]);
    expect(dynamicToolsOf("mo", { isDefault: true })).toEqual([]);
    // On disk it names the agent, and the group that has gone is out of it.
    expect(readTool("for_coders").availableToAgents).toEqual(["ada"]);
    expect(readTool("for_coders").availableToGroups).toEqual([]);
  });

  it("keeps the agents it already named, and everything else in the definition", () => {
    writeState(team);
    writeTool("for_coders_and_mo", { agents: ["mo"], groups: ["coder", "main"] }, { label: "Kept" });
    const before = readTool("for_coders_and_mo");

    boot();

    expect(readTool("for_coders_and_mo")).toEqual({
      ...before,
      availableToAgents: ["mo", "ada"],
      availableToGroups: ["main"],
    });
    expect(dynamicToolsOf("ada")).toEqual(["for_coders_and_mo"]);
    expect(dynamicToolsOf("bob")).toEqual([]);
  });

  it("is carried while it is still pending its test, so passing the test hands it to the same agents", () => {
    writeState(team);
    writeTool("for_coders", { groups: ["coder"] }, { verification: { status: "pending" } });

    boot();
    expect(dynamicToolsOf("ada")).toEqual([]);

    const carried = readTool("for_coders");
    writeTool(
      "for_coders",
      { agents: carried.availableToAgents, groups: carried.availableToGroups },
      { verification: { status: "verified", testedAt: "2026-11-12T00:00:00Z", mode: "live", by: "main" } },
    );
    boot();
    expect(dynamicToolsOf("ada")).toEqual(["for_coders"]);
    expect(dynamicToolsOf("bob")).toEqual([]);
  });

  it("is never aimed by id at a jailed agent, whose stored group was not in effect", () => {
    // A jail is pinned to the support group, so `coder` gave jay nothing; a
    // tool that names jay by id is inside the jail's ceiling.
    writeAgents([{ id: "ada" }, { id: "jay", sandbox: { mode: "all" } }]);
    writeState({ ...team, jay: { group: "coder", alsoAllow: [], deny: [] } });
    writeTool("sandbox_for_coders", { groups: ["coder"] });

    boot();

    expect(readTool("sandbox_for_coders").availableToAgents).toEqual(["ada"]);
    expect(dynamicToolsOf("jay", { jailed: true })).toEqual([]);
    expect(dynamicToolsOf("ada")).toEqual(["sandbox_for_coders"]);
  });

  it("is left as written when no agent can take it by id, and reaches nobody, as before", () => {
    writeAgents([{ id: "bob" }, { id: "jay", sandbox: { mode: "all" } }]);
    writeState({ bob: team.bob, jay: { group: "coder", alsoAllow: [], deny: [] } });
    writeTool("sandbox_for_coders", { groups: ["coder"] });
    const before = toolBytes("sandbox_for_coders");

    boot();

    // Still a valid definition (one target), and the name matches no group.
    expect(toolBytes("sandbox_for_coders")).toBe(before);
    expect(dynamicToolsOf("jay", { jailed: true })).toEqual([]);
    expect(dynamicToolsOf("bob")).toEqual([]);
    expect(readState().toolConfigVersion).toBe(TOOL_CONFIG_VERSION);
  });
});

describe("a dynamic tool aimed at `worker`", () => {
  it("does not newly reach an agent that was `coder`, and still reaches every worker", () => {
    writeState(team);
    writeTool("for_workers", { groups: ["worker"] });
    const before = toolBytes("for_workers");

    boot();

    expect(dynamicToolsOf("ada")).toEqual([]);
    expect(dynamicToolsOf("bob")).toEqual(["for_workers"]);
    expect(dynamicToolsOf("cy")).toEqual(["for_workers"]);
    // The tool is as its author wrote it; the agent's stored deny holds it off,
    // beside the operator's own entries.
    expect(toolBytes("for_workers")).toBe(before);
    expect(readState().toolConfig.ada).toEqual({
      group: "worker",
      alsoAllow: ["oc_cron"],
      deny: ["for_workers", "web_search"],
      updatedAt: 1000,
    });
    expect(getAgentToolConfig("ada")?.deny).toEqual(["for_workers", "web_search"]);
  });

  it("is not denied to an agent that already had it", () => {
    // By id, through the tool also naming `coder`, or through the agent's own
    // stored allow list: a deny would take each of these away.
    writeState({ ...team, ada: { ...team.ada, alsoAllow: ["allowed_by_the_operator", "oc_cron"] } });
    writeTool("aimed_at_ada_too", { agents: ["ada"], groups: ["worker"] });
    writeTool("aimed_at_both_groups", { groups: ["coder", "worker"] });
    writeTool("allowed_by_the_operator", { groups: ["worker"] });

    boot();

    const all = ["aimed_at_ada_too", "aimed_at_both_groups", "allowed_by_the_operator"];
    expect(dynamicToolsOf("ada")).toEqual(all);
    expect(dynamicToolsOf("bob")).toEqual(all);
    expect(readState().toolConfig.ada.deny).toEqual(["web_search"]);
  });

  it("is denied while it is still pending its test, so passing the test does not hand it over", () => {
    writeState(team);
    writeTool("for_workers", { groups: ["worker"] }, { verification: { status: "pending" } });

    boot();

    expect(readState().toolConfig.ada.deny).toEqual(["for_workers", "web_search"]);
  });

  it("is not denied once it is retired: its name reaches nobody", () => {
    writeState(team);
    writeTool("gone_for_workers", { groups: ["worker"] }, { retiredAt: "2026-08-01T00:00:00Z" });
    writeTool("gone_for_coders", { groups: ["coder"] }, { retiredAt: "2026-08-01T00:00:00Z" });
    const before = toolBytes("gone_for_coders");

    boot();

    expect(readState().toolConfig.ada.deny).toEqual(["web_search"]);
    expect(toolBytes("gone_for_coders")).toBe(before);
  });
});

describe("an instance the group's end does not concern", () => {
  it("has no definition rewritten and no deny added when no agent was `coder`", () => {
    const stored = { bob: team.bob, mo: team.mo };
    writeState(stored);
    writeTool("for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    const before = [toolBytes("for_coders"), toolBytes("for_workers")];

    boot();

    expect([toolBytes("for_coders"), toolBytes("for_workers")]).toEqual(before);
    expect(readState()).toEqual({ toolConfigVersion: TOOL_CONFIG_VERSION, toolConfig: stored });
    expect(dynamicToolsOf("bob")).toEqual(["for_workers"]);
    expect(dynamicToolsOf("cy")).toEqual(["for_workers"]);
  });

  it("has only the group's name rewritten when it has no dynamic tool aimed at either group", () => {
    writeState(team);
    writeTool("for_main", { groups: ["main"] });
    writeTool("for_bob", { agents: ["bob"] });
    const before = [toolBytes("for_main"), toolBytes("for_bob")];

    boot();

    expect([toolBytes("for_main"), toolBytes("for_bob")]).toEqual(before);
    expect(readState()).toEqual({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { ...team, ada: { ...team.ada, group: "worker" } },
    });
  });

  it("reads no definition at all when no stored override names a former group", () => {
    writeState({ bob: team.bob });
    fs.rmSync(path.join(stateDir, "dynamic-tools"), { recursive: true });

    loadToolConfigCache();

    expect(fs.existsSync(path.join(stateDir, "dynamic-tools"))).toBe(false);
  });
});

describe("the migration that carries the reach", () => {
  it("runs once: a tool aimed at `worker` afterwards reaches the agents that were `coder`", () => {
    writeState(team);
    writeTool("for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    boot();
    const state = fs.readFileSync(statePath(), "utf-8");
    const definitions = [toolBytes("for_coders"), toolBytes("for_workers")];

    // Authored after the roll: ada is a worker now, and this is meant for her.
    writeTool("later_for_workers", { groups: ["worker"] });
    boot();

    expect(fs.readFileSync(statePath(), "utf-8")).toBe(state);
    expect([toolBytes("for_coders"), toolBytes("for_workers")]).toEqual(definitions);
    expect(dynamicToolsOf("ada")).toEqual(["for_coders", "later_for_workers"]);
    expect(dynamicToolsOf("bob")).toEqual(["for_workers", "later_for_workers"]);
  });

  it("leaves the stored map for the next boot when a definition cannot be written, and that boot finishes it", () => {
    writeState(team);
    writeTool("for_both_groups", { groups: ["coder", "worker"] });
    writeTool("stuck_for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    const state = fs.readFileSync(statePath(), "utf-8");
    storageFault.unwritable.add("stuck_for_coders");

    boot();

    // Stamped, the file would say `worker` and nothing would know who to aim
    // the stuck tool at. It is as it was; this process has the migrated map.
    expect(fs.readFileSync(statePath(), "utf-8")).toBe(state);
    expect(readTool("for_both_groups")).toMatchObject({ availableToAgents: ["ada"], availableToGroups: ["worker"] });
    expect(readTool("stuck_for_coders").availableToGroups).toEqual(["coder"]);
    expect(getAgentToolConfig("ada")).toMatchObject({ group: "worker", deny: ["for_workers", "web_search"] });
    expect(dynamicToolsOf("ada")).toEqual(["for_both_groups"]);

    storageFault.unwritable.clear();
    boot();

    // The second pass meets a tool the first one already moved: it changes
    // nothing there, and does not deny ada what the first pass gave her by id.
    expect(readState()).toEqual({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { ...team, ada: { ...team.ada, group: "worker", deny: ["for_workers", "web_search"] } },
    });
    expect(readTool("for_both_groups")).toMatchObject({ availableToAgents: ["ada"], availableToGroups: ["worker"] });
    expect(readTool("stuck_for_coders")).toMatchObject({ availableToAgents: ["ada"], availableToGroups: [] });
    expect(dynamicToolsOf("ada")).toEqual(["for_both_groups", "stuck_for_coders"]);
    expect(dynamicToolsOf("bob")).toEqual(["for_both_groups", "for_workers"]);
  });

  it("waits for the next boot when the agent registry cannot say who is jailed", () => {
    // A config that exists and does not parse: naming an agent by id now could
    // put a tool inside a jail.
    writeState(team);
    writeTool("for_coders", { groups: ["coder"] });
    const state = fs.readFileSync(statePath(), "utf-8");
    const definition = toolBytes("for_coders");
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH as string, "{ not json", "utf-8");
    invalidateAgentLocalResourcePrincipalCache();

    boot();

    expect(fs.readFileSync(statePath(), "utf-8")).toBe(state);
    expect(toolBytes("for_coders")).toBe(definition);

    writeAgents([{ id: "ada" }, { id: "bob" }]);
    boot();

    expect(readState().toolConfigVersion).toBe(TOOL_CONFIG_VERSION);
    expect(readTool("for_coders").availableToAgents).toEqual(["ada"]);
  });

  it("writes back the document its update was handed, so what the file's other sections store stays", () => {
    // plugin-state.json is shared: the migration is one update through the
    // file's owner, and the document it writes back is the one it was handed.
    writeState(team);
    const shared = { ...readState(), ownerAgent: { ada: "mo" }, agentTitle: { ada: "Coder" } };
    fs.writeFileSync(statePath(), JSON.stringify(shared, null, 2) + "\n", "utf-8");
    writeTool("for_workers", { groups: ["worker"] });

    boot();

    expect(readState()).toEqual({
      ...shared,
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { ...team, ada: { ...team.ada, group: "worker", deny: ["for_workers", "web_search"] } },
    });
  });

  it("holds in memory when plugin-state.json cannot be written, and the next boot stores it", () => {
    writeState(team);
    writeTool("for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    const state = fs.readFileSync(statePath(), "utf-8");
    const realRename = nodeFs.renameSync.bind(nodeFs);
    const rename = vi.spyOn(nodeFs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === statePath()) {
        throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
      }
      realRename(from, to);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    boot();

    // The definition is re-aimed and the file is as it was. This process has
    // the migrated map, the deny included, so ada is not handed the worker tool.
    expect(fs.readFileSync(statePath(), "utf-8")).toBe(state);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("injected rename failure"));
    expect(readTool("for_coders")).toMatchObject({ availableToAgents: ["ada"], availableToGroups: [] });
    expect(getAgentToolConfig("ada")).toMatchObject({ group: "worker", deny: ["for_workers", "web_search"] });
    expect(dynamicToolsOf("ada")).toEqual(["for_coders"]);
    expect(dynamicToolsOf("bob")).toEqual(["for_workers"]);

    rename.mockRestore();
    const definition = toolBytes("for_coders");
    boot();

    expect(toolBytes("for_coders")).toBe(definition);
    expect(readState()).toEqual({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { ...team, ada: { ...team.ada, group: "worker", deny: ["for_workers", "web_search"] } },
    });
    expect(dynamicToolsOf("ada")).toEqual(["for_coders"]);
  });

  it("is finished by the next boot when another agent's tools are saved before it is stored", async () => {
    // The stored `coder` is the only record of who was in the group. A save
    // that wrote the map back as this build reads it would say `worker`, the
    // next boot would find no member and stamp the version, and ada would have
    // the worker tool and never the coder one.
    writeState(team);
    writeTool("stuck_for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    storageFault.unwritable.add("stuck_for_coders");
    boot();

    // A save from the Tools tab, or a coding agent created, before the restart.
    const saved = await setAgentToolConfig("bob", { group: "worker", deny: ["exec"] });

    // Bob's entry changed and nothing else: not ada's, and not the version.
    expect(readState()).toEqual({ toolConfigVersion: BEFORE_THE_GROUP_WENT, toolConfig: { ...team, bob: saved } });
    // Until the restart this process still holds ada off the worker tool.
    expect(getAgentToolConfig("ada")).toMatchObject({ group: "worker", deny: ["for_workers", "web_search"] });
    expect(dynamicToolsOf("ada")).toEqual([]);
    expect(dynamicToolsOf("bob")).toEqual(["for_workers"]);

    storageFault.unwritable.clear();
    boot();

    expect(readState()).toEqual({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { ...team, ada: { ...team.ada, group: "worker", deny: ["for_workers", "web_search"] }, bob: saved },
    });
    expect(readTool("stuck_for_coders")).toMatchObject({ availableToAgents: ["ada"], availableToGroups: [] });
    expect(dynamicToolsOf("ada")).toEqual(["stuck_for_coders"]);
    expect(dynamicToolsOf("bob")).toEqual(["for_workers"]);
  });

  it("still aims the tool at an agent that was `coder` when its own tools are saved before it is stored", async () => {
    writeState(team);
    writeTool("stuck_for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    storageFault.unwritable.add("stuck_for_coders");
    boot();

    // The Tools tab shows what this process holds, the carried deny included,
    // and the operator adds a deny of their own.
    const shown = getAgentToolConfig("ada");
    await setAgentToolConfig("ada", {
      group: "worker",
      alsoAllow: shown?.alsoAllow,
      deny: [...(shown?.deny ?? []), "exec"],
    });

    // The entry has the new lists and is still under the former name, for the
    // next boot to read.
    const denied = ["exec", "for_workers", "web_search"];
    expect(readState().toolConfigVersion).toBe(BEFORE_THE_GROUP_WENT);
    expect(readState().toolConfig.ada).toMatchObject({ group: "coder", alsoAllow: ["oc_cron"], deny: denied });
    expect(getAgentToolConfig("ada")).toMatchObject({ group: "worker", deny: denied });

    storageFault.unwritable.clear();
    boot();

    expect(readState().toolConfigVersion).toBe(TOOL_CONFIG_VERSION);
    expect(readState().toolConfig.ada).toMatchObject({ group: "worker", alsoAllow: ["oc_cron"], deny: denied });
    expect(dynamicToolsOf("ada")).toEqual(["stuck_for_coders"]);
  });

  it("holds through a clear and an agent's delete while plugin-state.json could not be written, and the next boot stores it", async () => {
    writeState(team);
    writeTool("for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    const realRename = nodeFs.renameSync.bind(nodeFs);
    const rename = vi.spyOn(nodeFs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === statePath()) {
        throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
      }
      realRename(from, to);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    boot();
    rename.mockRestore();

    // Bob's override is cleared, and mo is deleted: the delete takes mo's entry
    // out of the document and hands the document over (agent-record/remove.ts).
    await deleteAgentToolConfig("bob");
    adoptToolConfigFrom(
      await updatePluginStateFile((state) => {
        delete (state.toolConfig as Record<string, unknown>).mo;
        return state;
      }),
    );

    expect(readState()).toEqual({ toolConfigVersion: BEFORE_THE_GROUP_WENT, toolConfig: { ada: team.ada } });
    expect(getAgentToolConfig("bob")).toBeNull();
    expect(getAgentToolConfig("mo")).toBeNull();
    expect(getAgentToolConfig("ada")).toMatchObject({ group: "worker", deny: ["for_workers", "web_search"] });
    expect(dynamicToolsOf("ada")).toEqual(["for_coders"]);

    boot();

    expect(readState()).toEqual({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { ada: { ...team.ada, group: "worker", deny: ["for_workers", "web_search"] } },
    });
    expect(dynamicToolsOf("ada")).toEqual(["for_coders"]);
    expect(dynamicToolsOf("bob")).toEqual(["for_workers"]);
  });

  it("writes nothing over a plugin-state.json it cannot parse and re-aims no tool, until the file is repaired", () => {
    // Cut short, as a crash in an older build's in-place write left it. Who was
    // `coder` cannot be read, so no tool can be aimed at them.
    writeState(team);
    const broken = fs.readFileSync(statePath(), "utf-8").slice(0, -20);
    fs.writeFileSync(statePath(), broken, "utf-8");
    writeTool("for_coders", { groups: ["coder"] });
    writeTool("for_workers", { groups: ["worker"] });
    const definitions = [toolBytes("for_coders"), toolBytes("for_workers")];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    boot();

    expect(fs.readFileSync(statePath(), "utf-8")).toBe(broken);
    expect([toolBytes("for_coders"), toolBytes("for_workers")]).toEqual(definitions);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot be parsed, so it was not written"));
    // No stored override is in effect, as for every section of an unreadable
    // file: nobody is in the former group, so its tool reaches nobody.
    expect(getAgentToolConfig("ada")).toBeNull();
    expect(dynamicToolsOf("ada")).not.toContain("for_coders");
    expect(dynamicToolsOf("bob")).not.toContain("for_coders");

    writeState(team);
    boot();

    expect(readState()).toEqual({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { ...team, ada: { ...team.ada, group: "worker", deny: ["for_workers", "web_search"] } },
    });
    expect(readTool("for_coders")).toMatchObject({ availableToAgents: ["ada"], availableToGroups: [] });
    expect(dynamicToolsOf("ada")).toEqual(["for_coders"]);
    expect(dynamicToolsOf("bob")).toEqual(["for_workers"]);
  });
});
