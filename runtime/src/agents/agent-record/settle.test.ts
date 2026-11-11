/**
 * What is stored about a newly registered agent is settled in one call: what
 * an earlier agent of its id left is cleared, and it has its profile row at
 * once. Before it, six of the seven registration paths removed the row and
 * nothing else, so a registration taken away by hand left a tool override the
 * next agent of the id was given at the next boot, and no agent but
 * `agent_create`'s had a row before a restart.
 *
 * `settleNewAgentRecord` is driven directly here, on a real 1p.db, a real
 * plugin-state.json and a real config. Each caller's own test drives it
 * through that caller: platform-tests/unit/agent-profile-rows.test.ts and
 * agent-created-with-profile.test.ts (`agent_create`),
 * commands/agents.add.test.ts (the CLI),
 * gateway/server-methods/agents.create-workspace-row.test.ts (the RPC) and
 * a2a/pairing/remove-imported.test.ts (an import).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, clearConfigSnapshotCache } from "../../config/io.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { invalidateAgentProfileFactsCache } from "../agent-profiles/guess.js";
import { readAgentProfileRow, recordChosenAgentProfile, recordGuessedAgentProfile } from "../agent-profiles/store.js";
import { DEPRECATED_FORCE_LOADED_SKILLS, getDefaultConfig, writePromptConfig } from "../prompt-config/config.js";
import { getAgentTitle, loadAgentTitleCache } from "../registry/title.js";
import { getAgentOwner, loadAgentOwnershipCache } from "../sandbox/ownership.js";
import { getAgentToolConfig, loadToolConfigCache, setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { PLUGIN_STATE_BASENAME, pluginStateFilePath } from "./plugin-state-file.js";
import { settleNewAgentRecord } from "./settle.js";
import { pluginStateSectionsNaming, seedPluginStateRecord } from "./stored-record.test-helpers.js";

const ALL_FIVE_SECTIONS = ["toolConfig", "ownerAgent", "agentTitle", "preloadSkills", "agentUsage"];
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"] as const;

let stateDir = "";
const savedEnv = new Map<string, string | undefined>();

/** The registrations the inference and the workspace lookup read, as the config on disk. */
function register(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: agents } }, null, 2)}\n`);
  clearConfigCache();
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();
}

/** What an earlier agent of the id left: an entry in all five sections, its group the coordinator's, and a chosen row. */
async function leavePredecessor(agentId: string): Promise<void> {
  await seedPluginStateRecord(agentId);
  await setAgentToolConfig(agentId, { group: "coordinator", deny: ["exec"] });
  await recordChosenAgentProfile({ agentId, profile: "coordinator" });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-record-settle-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  closePlayerOneDb();
  loadToolConfigCache();
  loadAgentOwnershipCache();
  loadAgentTitleCache();
  register([
    { id: "main", default: true },
    { id: "scout", tools: { profile: "coding" } },
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  closePlayerOneDb();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
  clearConfigCache();
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();
  loadToolConfigCache();
  loadAgentOwnershipCache();
  loadAgentTitleCache();
});

describe("a newly registered agent nobody chose a profile for", () => {
  it("starts with nothing an earlier agent of its id left, and another agent's entries are as they were", async () => {
    await leavePredecessor("scout");
    await seedPluginStateRecord("nova");
    // THE CONTROL: the predecessor is in every section, and it decides the profile.
    expect(pluginStateSectionsNaming("scout")).toEqual(ALL_FIVE_SECTIONS);
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "coordinator", provenance: "chosen" });

    expect(await settleNewAgentRecord("scout")).toEqual({ notes: [] });

    expect(pluginStateSectionsNaming("scout")).toEqual([]);
    // The caches too: they are what a turn and the next sweep read.
    expect(getAgentToolConfig("scout")).toBeNull();
    expect(getAgentOwner("scout")).toBeNull();
    expect(getAgentTitle("scout")).toBeNull();
    expect(pluginStateSectionsNaming("nova")).toEqual(ALL_FIVE_SECTIONS);
    expect(getAgentToolConfig("nova")).toMatchObject({ group: "worker", deny: ["exec"] });
  });

  it("has its guessed row at once, worked out after the predecessor's tool group is gone", async () => {
    await leavePredecessor("scout");

    await settleNewAgentRecord("scout");

    // Not the coordinator its predecessor's stored group would make it, and
    // not the row chosen for that agent.
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "worker", provenance: "guessed" });
    // An agent with nothing stored under its id gets its row the same way.
    await settleNewAgentRecord("main");
    expect(readAgentProfileRow("main")).toEqual({ agentId: "main", profile: "main", provenance: "guessed" });
  });

  it("keeps the sections its creation wrote for it, and loses the rest", async () => {
    await leavePredecessor("scout");

    await settleNewAgentRecord("scout", { storedAtCreation: ["owner", "preloadSkills"] });

    expect(pluginStateSectionsNaming("scout")).toEqual(["ownerAgent", "preloadSkills"]);
    expect(getAgentOwner("scout")).toBe("main");
    expect(getAgentTitle("scout")).toBeNull();

    await leavePredecessor("scout");
    await settleNewAgentRecord("scout", { storedAtCreation: ["owner", "preloadSkills", "title"] });
    expect(pluginStateSectionsNaming("scout")).toEqual(["ownerAgent", "agentTitle", "preloadSkills"]);
  });

  it("clears in one write of the file, and writes nothing for an id no section names", async () => {
    await leavePredecessor("scout");
    const rename = vi.spyOn(fs, "renameSync");
    const writes = () => rename.mock.calls.filter(([, to]) => String(to).endsWith(PLUGIN_STATE_BASENAME)).length;

    await settleNewAgentRecord("scout");
    expect(writes()).toBe(1);

    await settleNewAgentRecord("main");
    expect(writes()).toBe(1);
  });
});

describe("a newly registered agent whose creator chose a profile", () => {
  it("has the profile's tool override in place of a predecessor's, and its chosen row", async () => {
    await leavePredecessor("scout");

    const settled = await settleNewAgentRecord("scout", {
      chosen: { profile: "worker", toolOverride: { group: "worker", deny: ["audio_say"] } },
      storedAtCreation: ["owner", "preloadSkills"],
    });

    expect(settled).toEqual({ notes: [] });
    expect(getAgentToolConfig("scout")).toMatchObject({ group: "worker", alsoAllow: [], deny: ["audio_say"] });
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "worker", provenance: "chosen" });
    expect(pluginStateSectionsNaming("scout")).toEqual(["toolConfig", "ownerAgent", "preloadSkills"]);
  });

  it("never fails a registration that is already made: what could not be stored is said to the creator", async () => {
    // A file that cannot be parsed refuses every write (plugin-state-file.ts).
    fs.writeFileSync(pluginStateFilePath(), "{ not json");
    const overrideLost = await settleNewAgentRecord("scout", {
      chosen: { profile: "worker", toolOverride: { group: "worker", deny: ["exec"] } },
    });
    expect(overrideLost.notes).toHaveLength(1);
    expect(overrideLost.notes[0]).toContain("tool override could not be stored");
    // The row is still recorded, and the file is left for whoever repairs it.
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "worker", provenance: "chosen" });
    expect(fs.readFileSync(pluginStateFilePath(), "utf8")).toBe("{ not json");
    // Without a profile there is nothing to tell a creator: the guess is still written.
    expect(await settleNewAgentRecord("main")).toEqual({ notes: [] });
    expect(readAgentProfileRow("main")).toMatchObject({ profile: "main", provenance: "guessed" });

    fs.rmSync(pluginStateFilePath());
    getPlayerOneDb().exec("DROP TABLE agent_profiles");
    expect(await settleNewAgentRecord("scout")).toEqual({ notes: [] });
    const rowLost = await settleNewAgentRecord("scout", {
      chosen: { profile: "worker", toolOverride: { group: "worker", deny: ["exec"] } },
    });
    expect(rowLost.notes).toHaveLength(1);
    expect(rowLost.notes[0]).toContain("profile could not be recorded");
    // The override was stored all the same.
    expect(getAgentToolConfig("scout")).toMatchObject({ group: "worker", deny: ["exec"] });
    // An exact profile's sentence promises no recovery: nothing writes the row
    // later, and the next boot's fill gives the agent a guessed one.
    const codingRowLost = await settleNewAgentRecord("scout", { chosen: { profile: "coding" } });
    expect(codingRowLost.notes).toHaveLength(1);
    expect(codingRowLost.notes[0]).toContain("nothing records it later");
  });
});

describe("a built-in agent the boot registers again", () => {
  it("keeps everything stored under its id, a chosen row included", async () => {
    await leavePredecessor("scout");

    expect(await settleNewAgentRecord("scout", { keepsStoredRecord: true })).toEqual({ notes: [] });

    expect(pluginStateSectionsNaming("scout")).toEqual(ALL_FIVE_SECTIONS);
    expect(getAgentToolConfig("scout")).toMatchObject({ group: "coordinator", deny: ["exec"] });
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "coordinator", provenance: "chosen" });
  });

  it("gets its guessed row when it has none, and a guessed row that went stale is put right", async () => {
    await settleNewAgentRecord("main", { keepsStoredRecord: true });
    expect(readAgentProfileRow("main")).toEqual({ agentId: "main", profile: "main", provenance: "guessed" });

    await recordGuessedAgentProfile({ agentId: "main", profile: "worker" });
    await settleNewAgentRecord("main", { keepsStoredRecord: true });
    expect(readAgentProfileRow("main")).toEqual({ agentId: "main", profile: "main", provenance: "guessed" });
  });
});

describe("the prompt-config.json a newly registered agent finds in its workspace", () => {
  const retired = DEPRECATED_FORCE_LOADED_SKILLS[0];

  function storedSkills(workspace: string): { forceLoaded: string[]; hinted: string[] } {
    return JSON.parse(fs.readFileSync(path.join(workspace, "prompt-config.json"), "utf8")).skills;
  }

  async function keptWorkspace(name: string): Promise<string> {
    const workspace = path.join(stateDir, name);
    fs.mkdirSync(workspace, { recursive: true });
    const config = getDefaultConfig("worker");
    config.skills = { forceLoaded: [retired, "a-skill-of-its-own"], hinted: [] };
    await writePromptConfig(workspace, config);
    return workspace;
  }

  it("is put through the boot's pass once, so a name that went is not inherited from an earlier agent's file", async () => {
    const workspace = await keptWorkspace("workspace-scout");
    register([
      { id: "main", default: true },
      { id: "scout", workspace, tools: { profile: "coding" } },
    ]);
    // THE CONTROL: the file an earlier agent left still names the retired skill.
    expect(storedSkills(workspace).forceLoaded).toContain(retired);

    await settleNewAgentRecord("scout");

    expect(storedSkills(workspace).forceLoaded).toEqual(["a-skill-of-its-own"]);
  });

  it("is left alone for a registration that names no workspace: no path is guessed", async () => {
    const workspace = await keptWorkspace("workspace-elsewhere");
    register([
      { id: "main", default: true },
      { id: "scout", tools: { profile: "coding" } },
    ]);

    await settleNewAgentRecord("scout");

    expect(storedSkills(workspace).forceLoaded).toContain(retired);
  });
});
