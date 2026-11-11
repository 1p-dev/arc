import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_STATE_BASENAME } from "../agents/agent-record/plugin-state-file.js";
import { getAgentTitle, loadAgentTitleCache } from "../agents/registry/title.js";
import { getAgentOwner, loadAgentOwnershipCache } from "../agents/sandbox/ownership.js";
import { writeAgentEntryFileIfChanged } from "../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import { clearConfigSnapshotCache } from "../config/io.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  createStrandedPluginStateEntriesMigration,
  STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT,
  STRANDED_PLUGIN_STATE_ENTRIES_ID,
  type StrandedPluginStateEntriesDeps,
} from "./2026-11-11-stranded-plugin-state-entries.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time clear of what deleted agents left in plugin-state.json, driven
 * through the common runner as boot drives it. The rule it has to hold: only
 * the owner, title, preload list and usage count of an id that is certainly
 * gone, never a stored tool override, and once.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir: string;
let previousStateDir: string | undefined;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

const REGISTERED: StrandedPluginStateEntriesDeps = {
  registeredAgentIds: () => ["main", "scout"],
  defaultAgentId: () => "main",
};

function boot(deps: StrandedPluginStateEntriesDeps = REGISTERED) {
  return runPlayerOneMigrations({ migrations: [createStrandedPluginStateEntriesMigration(deps)], log });
}

function statePath(): string {
  return path.join(stateDir, PLUGIN_STATE_BASENAME);
}

function writeState(state: unknown): string {
  const text = `${JSON.stringify(state, null, 2)}\n`;
  fs.writeFileSync(statePath(), text);
  return text;
}

function readState(): Record<string, Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(statePath(), "utf8"));
}

function writeAgentFile(agentId: string, text: string): void {
  fs.mkdirSync(path.join(stateDir, "agents", agentId), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "agents", agentId, "agent.json"), text);
}

/** Twenty-five deleted agents with a preload list and an owner each: the fifty entries the dev host held. */
const GONE = Array.from({ length: 25 }, (_unused, index) => `gone-${index + 1}`);

/** An instance that has deleted agents, with every kind of entry that must stay. */
function seedInstance() {
  writeAgentFile("scout", JSON.stringify({ schemaVersion: 1, agent: { id: "scout" } }));
  // Its registration failed its schema, so this boot's list does not have it.
  writeAgentFile("broken", "{ not json");
  const override = { group: "worker", alsoAllow: [], deny: ["exec"] };
  const state = {
    toolConfigVersion: 18,
    toolConfig: { scout: override, "gone-1": override, broken: override, "left-long-ago": override },
    ownerAgent: {
      scout: "main",
      broken: "main",
      ...Object.fromEntries(GONE.map((id) => [id, "main"])),
    },
    agentTitle: { scout: "Researcher", broken: "Writer", "gone-1": "Coder" },
    preloadSkills: {
      main: ["a"],
      scout: ["b"],
      broken: ["c"],
      general: ["github"],
      ...Object.fromEntries(GONE.map((id) => [id, ["skill"]])),
    },
    agentUsage: {
      main: { count: 9, lastUsedAt: 2 },
      "gone-2": { count: 1, lastUsedAt: 1 },
      Scout: { count: 4, lastUsedAt: 3 },
    },
    siteSettings: { siteName: "Acme" },
  };
  writeState(state);
  return state;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "stranded-plugin-state-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the one-time clear of stranded plugin-state entries", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(STRANDED_PLUGIN_STATE_ENTRIES_ID);
  });

  it("removes the entries of ids that are not registered and have no agent.json, and says how many", () => {
    const before = seedInstance();
    loadAgentOwnershipCache();
    loadAgentTitleCache();
    expect(getAgentOwner("gone-7")).toBe("main");

    const summary = boot();

    expect(summary.results).toEqual([
      expect.objectContaining({ id: STRANDED_PLUGIN_STATE_ENTRIES_ID, outcome: "ran", verified: true }),
    ]);
    const after = readState();
    // Registered agents, in the registration's spelling or another: untouched.
    expect(after.ownerAgent).toEqual({ scout: "main", broken: "main" });
    expect(after.agentTitle).toEqual({ scout: "Researcher", broken: "Writer" });
    // `general` is a built-in agent, which core provisioning registers when it is missing.
    expect(after.preloadSkills).toEqual({ main: ["a"], scout: ["b"], broken: ["c"], general: ["github"] });
    expect(after.agentUsage).toEqual({ main: { count: 9, lastUsedAt: 2 }, Scout: { count: 4, lastUsedAt: 3 } });
    // Every stored tool override stays, whoever it names: only a real delete removes one.
    expect(after.toolConfig).toEqual(before.toolConfig);
    expect(after.toolConfigVersion).toBe(18);
    expect(after.siteSettings).toEqual({ siteName: "Acme" });
    // The sections answer from the file as it now is.
    expect(getAgentOwner("gone-7")).toBeNull();
    expect(getAgentTitle("gone-1")).toBeNull();
    expect(getAgentOwner("scout")).toBe("main");

    expect(lines.filter((line) => line.includes(STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT))).toEqual([
      expect.stringContaining(
        `evt=${STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT} entries=52 agents=25 ownerAgent=25 agentTitle=1 preloadSkills=25 agentUsage=1`,
      ),
    ]);
  });

  it("reads who is registered as boot does, from the config and the agents' own files: the registered migration, nothing handed to it", () => {
    // Every other case hands the migration its registrations. This one runs
    // the entry the runner has, so the readers a real boot uses decide who is
    // kept: `listRegisteredAgentIds` and the config's default agent.
    const registered = PLAYER_ONE_MIGRATIONS.filter((entry) => entry.id === STRANDED_PLUGIN_STATE_ENTRIES_ID);
    expect(registered).toHaveLength(1);
    const configPath = path.join(stateDir, "1p.json");
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("PLAYER_ONE_AGENT_FILES", "only");
    vi.stubEnv("PLAYER_ONE_DISABLE_CONFIG_CACHE", "1");
    const forgetConfig = () => {
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      clearConfigSnapshotCache();
    };
    try {
      // As an instance stores them: no list in the config, a file for each agent.
      expect(writeAgentEntryFileIfChanged({ id: "ready", default: true })).toBe(true);
      expect(writeAgentEntryFileIfChanged({ id: "scout" })).toBe(true);
      const override = { group: "worker", alsoAllow: [], deny: ["exec"] };
      const seeded = writeState({
        toolConfigVersion: 18,
        toolConfig: { scout: override, "gone-1": override },
        ownerAgent: { ready: "ready", scout: "ready", "gone-1": "ready", "gone-2": "ready" },
        agentTitle: { Scout: "Researcher", "gone-1": "Coder" },
        preloadSkills: { scout: ["b"], general: ["github"], "gone-2": ["skill"] },
        agentUsage: { ready: { count: 9, lastUsedAt: 2 }, "gone-1": { count: 1, lastUsedAt: 1 } },
      });

      // A config that cannot be read: nobody can be called gone, so it waits.
      fs.writeFileSync(configPath, "{ not json");
      forgetConfig();
      expect(runPlayerOneMigrations({ migrations: registered, log }).results).toEqual([
        expect.objectContaining({ outcome: "deferred", deferredBecause: expect.stringMatching(/could not be read/) }),
      ]);
      expect(fs.readFileSync(statePath(), "utf8")).toBe(seeded);

      fs.writeFileSync(configPath, "{}\n");
      forgetConfig();
      expect(runPlayerOneMigrations({ migrations: registered, log }).results).toEqual([
        expect.objectContaining({ id: STRANDED_PLUGIN_STATE_ENTRIES_ID, outcome: "ran", verified: true }),
      ]);

      const after = readState();
      expect(after.ownerAgent).toEqual({ ready: "ready", scout: "ready" });
      expect(after.agentTitle).toEqual({ Scout: "Researcher" });
      expect(after.preloadSkills).toEqual({ scout: ["b"], general: ["github"] });
      expect(after.agentUsage).toEqual({ ready: { count: 9, lastUsedAt: 2 } });
      expect(after.toolConfig).toEqual({ scout: override, "gone-1": override });
      expect(lines.filter((line) => line.includes(STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT))).toEqual([
        expect.stringContaining("entries=5 agents=2 ownerAgent=2 agentTitle=1 preloadSkills=1 agentUsage=1"),
      ]);
    } finally {
      vi.unstubAllEnvs();
      forgetConfig();
    }
  });

  it("runs once: a second boot reads nothing and writes nothing, also when entries have been stranded again", () => {
    seedInstance();
    expect(boot().results[0]?.outcome).toBe("ran");
    // An older image, rolled back to, deletes an agent its own way.
    const state = readState();
    state.ownerAgent["gone-again"] = "main";
    const stranded = writeState(state);
    lines = [];
    const rename = vi.spyOn(fs, "renameSync");

    expect(boot().results[0]?.outcome).toBe("already-marked");

    expect(fs.readFileSync(statePath(), "utf8")).toBe(stranded);
    expect(rename).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.includes(STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT))).toEqual([]);
  });

  it("changes nothing when it is run a second time by itself", () => {
    seedInstance();
    const migration = createStrandedPluginStateEntriesMigration(REGISTERED);
    const context = { db: undefined as never, log };
    expect(migration.verify(context)).toBe(false);
    migration.run(context);
    const once = fs.readFileSync(statePath(), "utf8");

    migration.run(context);

    expect(fs.readFileSync(statePath(), "utf8")).toBe(once);
    expect(migration.verify(context)).toBe(true);
    expect(lines.at(-1)).toContain("entries=0 agents=0");
  });

  it.each([
    ["cannot be read", { ...REGISTERED, registeredAgentIds: () => null }, /could not be read/],
    ["read as no agent at all", { ...REGISTERED, registeredAgentIds: () => [] }, /no agent at all/],
  ])("waits while the registrations %s: nothing is removed and no marker is written", (_name, deps, reason) => {
    seedInstance();
    const before = fs.readFileSync(statePath(), "utf8");

    const waiting = boot(deps);

    expect(waiting.results).toEqual([
      expect.objectContaining({ outcome: "deferred", deferredBecause: expect.stringMatching(reason) }),
    ]);
    expect(fs.readFileSync(statePath(), "utf8")).toBe(before);
    // The next boot, with the registrations back, does the work.
    expect(boot().results[0]?.outcome).toBe("ran");
    expect(readState().ownerAgent).toEqual({ scout: "main", broken: "main" });
  });

  it("waits while plugin-state.json cannot be parsed, and does not write over it or call it done", () => {
    const broken = '{"ownerAgent":{"gone-1":"main"';
    fs.writeFileSync(statePath(), broken);

    expect(boot().results).toEqual([
      expect.objectContaining({ outcome: "deferred", deferredBecause: expect.stringMatching(/cannot be parsed/) }),
    ]);

    expect(fs.readFileSync(statePath(), "utf8")).toBe(broken);
  });

  it("is done at once on an instance with no entries, whatever the registrations read as", () => {
    writeState({ toolConfigVersion: 18, toolConfig: { "left-long-ago": { group: "worker" } } });
    const before = fs.readFileSync(statePath(), "utf8");

    const fresh = boot({ ...REGISTERED, registeredAgentIds: () => null });

    expect(fresh.results).toEqual([expect.objectContaining({ outcome: "adopted" })]);
    expect(fs.readFileSync(statePath(), "utf8")).toBe(before);
    expect(lines.filter((line) => line.includes(STRANDED_PLUGIN_STATE_ENTRIES_CLEARED_EVENT))).toEqual([]);
  });

  it("keeps the default agent's entries when it has no registration of its own", () => {
    writeState({ agentUsage: { ready: { count: 2, lastUsedAt: 1 }, "gone-1": { count: 1, lastUsedAt: 1 } } });

    boot({ registeredAgentIds: () => ["scout"], defaultAgentId: () => "ready" });

    expect(readState().agentUsage).toEqual({ ready: { count: 2, lastUsedAt: 1 } });
  });

  it("treats a key that is a path or an object's own name as an id like any other: looked up, never followed", () => {
    // The file is agent-writable through no tool, but an older build or a hand
    // edit can have left any key. Each is only ever tested for an agent.json.
    fs.writeFileSync(
      statePath(),
      '{"ownerAgent":{"__proto__":"main","constructor":"main","../../outside":"main","scout":"main"}}\n',
    );
    writeAgentFile("scout", "{}");
    const outside = path.join(stateDir, "..", `outside-${path.basename(stateDir)}`);

    expect(boot().results[0]?.outcome).toBe("ran");

    expect(Object.keys(readState().ownerAgent)).toEqual(["scout"]);
    expect(fs.existsSync(outside)).toBe(false);
  });
});
