/**
 * What is stored about a newly registered agent is settled in one call: what
 * an earlier agent of its id left is cleared, and it has its profile row at
 * once. Before it, six of the seven registration paths removed the row and
 * nothing else, so a registration taken away by hand left a tool override the
 * next agent of the id was given at the next boot, and no agent but
 * `agent_create`'s had a row before a restart.
 *
 * `settleNewAgentRecord` is driven directly here, on a real 1p.db, a real
 * in-memory orchestration store (the contact cards are in it), a real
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
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import { clearConfigCache, clearConfigSnapshotCache } from "../../config/io.js";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../agent-harness/store.js";
import { fillGuessedAgentProfiles } from "../agent-profiles/fill.js";
import { invalidateAgentProfileFactsCache } from "../agent-profiles/guess.js";
import { readAgentProfileRow, recordChosenAgentProfile, recordGuessedAgentProfile } from "../agent-profiles/store.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  getDefaultConfig,
  PROMPT_CONFIG_FILENAME,
  writePromptConfig,
} from "../prompt-config/config.js";
import { getAgentTitle, loadAgentTitleCache } from "../registry/title.js";
import { readAgentPool, writeAgentPool } from "../routing/pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "../routing/store.js";
import { getAgentOwner, loadAgentOwnershipCache } from "../sandbox/ownership.js";
import { getAgentToolConfig, loadToolConfigCache, setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { PLUGIN_STATE_BASENAME, pluginStateFilePath } from "./plugin-state-file.js";
import { settleNewAgentRecord } from "./settle.js";
import { pluginStateSectionsNaming, seedPluginStateRecord } from "./stored-record.test-helpers.js";

// A prompt-config.json that cannot be written, for the removal of the
// job-inspection skill only: the real file and the real removal otherwise.
const promptConfigWrites = vi.hoisted(() => ({ fail: false }));
vi.mock("../prompt-config/config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../prompt-config/config.js")>();
  return {
    ...real,
    removeForceLoadedSkillsFromConfig: async (
      ...args: Parameters<typeof real.removeForceLoadedSkillsFromConfig>
    ): ReturnType<typeof real.removeForceLoadedSkillsFromConfig> => {
      if (promptConfigWrites.fail) {
        throw new Error("EROFS: read-only file system");
      }
      return real.removeForceLoadedSkillsFromConfig(...args);
    },
  };
});

const ALL_FIVE_SECTIONS = ["toolConfig", "ownerAgent", "agentTitle", "preloadSkills", "agentUsage"];
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;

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
  // The config home too, so the workspace a creation would give an agent is
  // under this test's directory.
  process.env.PLAYER_ONE_HOME = path.join(stateDir, "home");
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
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
  promptConfigWrites.fail = false;
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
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

describe("the contact card an earlier agent of the id left", () => {
  it("is taken away, so the card made afterwards has the new agent's name and none of the earlier one's emoji", async () => {
    ensureAgentCard({ agentId: "scout", name: "Old Scout", emoji: "👻" });
    ensureAgentCard({ agentId: "nova", name: "Nova" });
    // THE CONTROL: a card that is there is kept by the next ensure, which is
    // how an earlier agent's name and emoji reached a new agent of its id.
    expect(ensureAgentCard({ agentId: "scout", name: "Scout" }).displayName).toBe("Old Scout");
    expect(readAgentCardName("scout")).toMatchObject({ name: "Old Scout", emoji: "👻" });

    await settleNewAgentRecord("scout");

    expect(readAgentCardName("scout")).toBeUndefined();
    expect(readAgentCardName("nova")).toMatchObject({ name: "Nova" });
    // What the RPC, the CLI and an import do next.
    ensureAgentCard({ agentId: "scout", name: "Scout" });
    expect(readAgentCardName("scout")).toEqual({ contactId: expect.any(String), name: "Scout" });
  });

  it("stays when the caller wrote it before the settling: the card is the new agent's", async () => {
    ensureAgentCard({ agentId: "scout", name: "Scout", emoji: "🔭" });
    const written = readAgentCardName("scout");
    expect(written).toMatchObject({ name: "Scout", emoji: "🔭" });

    await settleNewAgentRecord("scout", { contactCardWrittenAtCreation: true });

    expect(readAgentCardName("scout")).toEqual(written);
  });
});

describe("the account pool set for an earlier agent of the id", () => {
  it("is cleared for a new agent, chosen profile or none, and another agent's stays", async () => {
    writeAgentPool("scout", "studio");
    writeAgentPool("nova", "studio");

    expect(await settleNewAgentRecord("scout")).toEqual({ notes: [] });
    expect(readAgentPool("scout")).toBeUndefined();

    writeAgentPool("scout", "studio");
    await settleNewAgentRecord("scout", { chosen: { profile: "worker" } });
    expect(readAgentPool("scout")).toBeUndefined();
    expect(readAgentPool("nova")).toBe("studio");
  });

  it("stays with a built-in agent the boot registers again", async () => {
    writeAgentPool("scout", "studio");
    await settleNewAgentRecord("scout", { keepsStoredRecord: true });
    expect(readAgentPool("scout")).toBe("studio");
  });

  it("that could not be cleared is said to the creator, with where to look", async () => {
    openRoutingStoreHandle()!.db.exec("DROP TABLE agent_pools");
    const settled = await settleNewAgentRecord("scout");
    expect(settled.notes).toEqual([expect.stringMatching(/account pool.*could not be cleared.*Models settings/)]);
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "worker" });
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

  it("has no tool override of an earlier agent when its own could not be stored", async () => {
    await leavePredecessor("scout");
    // THE CONTROL: the earlier agent's override is stored under the id.
    expect(getAgentToolConfig("scout")).toMatchObject({ group: "coordinator", deny: ["exec"] });

    const settled = await settleNewAgentRecord("scout", {
      // A group no build knows: the override's own writer refuses it, after the clear worked.
      chosen: { profile: "worker", toolOverride: { group: "no-such-group" as never, deny: ["audio_say"] } },
    });

    expect(settled.notes).toHaveLength(1);
    expect(settled.notes[0]).toContain("tool override could not be stored");
    expect(settled.notes[0]).toContain("come back at the next restart");
    expect(settled.notes[0]).not.toContain("an earlier agent");
    // Nothing is stored, so the sentence is true: not the earlier agent's group and denied tools.
    expect(getAgentToolConfig("scout")).toBeNull();
    expect(pluginStateSectionsNaming("scout")).toEqual([]);
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "worker", provenance: "chosen" });
  });

  it("never fails a registration that is already made: what could not be stored is said to the creator", async () => {
    // A file that cannot be parsed refuses every write (plugin-state-file.ts).
    fs.writeFileSync(pluginStateFilePath(), "{ not json");
    const overrideLost = await settleNewAgentRecord("scout", {
      chosen: { profile: "worker", toolOverride: { group: "worker", deny: ["exec"] } },
    });
    expect(overrideLost.notes).toHaveLength(1);
    expect(overrideLost.notes[0]).toContain("tool override could not be stored");
    // The clear was refused too, so the sentence does not promise that nothing is stored.
    expect(overrideLost.notes[0]).toContain("could not be cleared either");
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

// Plan `harness-agents`, part 2: the harness row is settled with the agent,
// and a new agent of a reused id is no harness agent until it is made one.
describe("a harness agent's row", () => {
  it("is written with its chosen harness profile when the agent is made one", async () => {
    const settled = await settleNewAgentRecord("scout", {
      chosen: { profile: "harness", toolOverride: { group: "worker", deny: ["exec"] } },
      harness: { ...defaultAgentHarnessRow("ignored", "codex"), model: "gpt-5.5" },
    });
    expect(settled).toEqual({ notes: [] });
    expect(getAgentHarness("scout")).toMatchObject({ agentId: "scout", harness: "codex", model: "gpt-5.5" });
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "harness", provenance: "chosen" });
  });

  it("an earlier agent of the id left is removed when a new ordinary agent is registered", async () => {
    await setAgentHarness(defaultAgentHarnessRow("scout", "claude"));
    await settleNewAgentRecord("scout");
    expect(getAgentHarness("scout")).toBeUndefined();
  });

  it("stays with a built-in agent the boot registers again", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("scout", "claude"), routingProfile: "gpt-coding" });
    await settleNewAgentRecord("scout", { keepsStoredRecord: true });
    expect(getAgentHarness("scout")).toMatchObject({ harness: "claude", routingProfile: "gpt-coding" });
  });

  it("that could not be written is said to the creator, with what to do", async () => {
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    const settled = await settleNewAgentRecord("scout", {
      chosen: { profile: "harness", toolOverride: { group: "worker", deny: ["exec"] } },
      harness: defaultAgentHarnessRow("scout", "claude"),
    });
    expect(settled.notes).toEqual([expect.stringMatching(/harness \(claude\) could not be recorded.*make it again/)]);
  });
});

describe("a built-in agent the boot registers again", () => {
  it("keeps everything stored under its id, a chosen row included", async () => {
    await leavePredecessor("scout");
    ensureAgentCard({ agentId: "scout", name: "Scout", emoji: "🔭" });

    expect(await settleNewAgentRecord("scout", { keepsStoredRecord: true })).toEqual({ notes: [] });

    // Its contact card too: the operator's name for it.
    expect(readAgentCardName("scout")).toMatchObject({ name: "Scout", emoji: "🔭" });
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

  async function keptWorkspace(workspace: string): Promise<string> {
    fs.mkdirSync(workspace, { recursive: true });
    const config = getDefaultConfig("worker");
    config.skills = { forceLoaded: [retired, "a-skill-of-its-own"], hinted: [] };
    await writePromptConfig(workspace, config);
    return workspace;
  }

  it("is put through the boot's pass once, so a name that went is not inherited from an earlier agent's file", async () => {
    const workspace = await keptWorkspace(path.join(stateDir, "kept-by-scout"));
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
    const main = { id: "main", default: true };
    const scout = { id: "scout", tools: { profile: "coding" } };
    register([main, scout]);
    // The two paths a guess would take, each with a file the pass would
    // change: where a creation puts a new agent's workspace, and where the
    // config resolves one for a registration that names none.
    const guessable = [playerOneWorkspaceDir("scout"), resolveAgentWorkspaceDir(loadConfig(), "scout")];
    expect(new Set(guessable).size).toBe(2);
    for (const workspace of guessable) {
      expect(workspace.startsWith(stateDir), workspace).toBe(true);
      await keptWorkspace(workspace);
    }

    await settleNewAgentRecord("scout");

    for (const workspace of guessable) {
      expect(storedSkills(workspace).forceLoaded, workspace).toContain(retired);
    }
    // THE CONTROL: each file is one the pass changes as soon as the
    // registration names its folder, so only the rule left it alone above.
    for (const workspace of guessable) {
      register([main, { ...scout, workspace }]);
      await settleNewAgentRecord("scout");
      expect(storedSkills(workspace).forceLoaded, workspace).toEqual(["a-skill-of-its-own"]);
    }
  });
});

/**
 * Creation once gave a worker the job-inspection skill for words on its card,
 * and the boot's fill takes it out once an agent, keyed on the agent having no
 * row. The settling writes the row at registration, so an agent imported or
 * restored with an older prompt-config.json would keep it (operator,
 * 2026-11-11): the settling makes the same removal before it writes the row.
 */
describe("the job-inspection skill in a prompt-config.json a newly registered agent brings", () => {
  const JOB_DEBUGGER = "job-debugger";
  const main = { id: "main", default: true };

  /** A workspace holding a prompt-config.json from an older instance, and the registration naming it. */
  function bring(agentId: string, forceLoaded: string[]): string {
    const workspace = path.join(stateDir, `brought-by-${agentId}`);
    fs.mkdirSync(workspace, { recursive: true });
    const config = { ...getDefaultConfig("worker"), skills: { forceLoaded, hinted: [] } };
    fs.writeFileSync(path.join(workspace, PROMPT_CONFIG_FILENAME), `${JSON.stringify(config, null, 2)}\n`);
    register([main, { id: agentId, workspace, tools: { profile: "coding" } }]);
    return workspace;
  }

  function forceLoaded(workspace: string): string[] {
    return JSON.parse(fs.readFileSync(path.join(workspace, PROMPT_CONFIG_FILENAME), "utf8")).skills.forceLoaded;
  }

  it("leaves a worker's list before its row is written, whatever row an earlier agent of the id left", async () => {
    const workspace = bring("pip", [JOB_DEBUGGER, "a-skill-of-its-own"]);
    // A row the fill would read as "not a debugger guessed from words", and
    // so leave the list alone: it is an earlier agent's, not this one's.
    await recordGuessedAgentProfile({ agentId: "pip", profile: "worker", workerKind: "coder" });

    expect(await settleNewAgentRecord("pip")).toEqual({ notes: [] });

    expect(forceLoaded(workspace)).toEqual(["a-skill-of-its-own"]);
    expect(readAgentProfileRow("pip")).toMatchObject({ profile: "worker", provenance: "guessed" });
  });

  it("stays with the Debugger, a debugger by its id, whether /debug made it or an archive brought it", async () => {
    const workspace = bring("debugger", [JOB_DEBUGGER, "a-skill-of-its-own"]);
    const asDebugger = { agentId: "debugger", profile: "worker", workerKind: "debugger", provenance: "guessed" };

    await settleNewAgentRecord("debugger", { keepsStoredRecord: true });
    expect(forceLoaded(workspace)).toEqual([JOB_DEBUGGER, "a-skill-of-its-own"]);
    expect(readAgentProfileRow("debugger")).toEqual(asDebugger);

    await settleNewAgentRecord("debugger");
    expect(forceLoaded(workspace)).toEqual([JOB_DEBUGGER, "a-skill-of-its-own"]);
    expect(readAgentProfileRow("debugger")).toEqual(asDebugger);
  });

  it("follows a built-in agent's own row, as the fill does: a chosen row or one of another kind keeps it", async () => {
    const workspace = bring("general", [JOB_DEBUGGER]);
    const clearRows = () => getPlayerOneDb().exec("DELETE FROM agent_profiles");

    await recordChosenAgentProfile({ agentId: "general", profile: "worker" });
    await settleNewAgentRecord("general", { keepsStoredRecord: true });
    expect(forceLoaded(workspace)).toEqual([JOB_DEBUGGER]);

    clearRows();
    await recordGuessedAgentProfile({ agentId: "general", profile: "worker", workerKind: "general" });
    await settleNewAgentRecord("general", { keepsStoredRecord: true });
    expect(forceLoaded(workspace)).toEqual([JOB_DEBUGGER]);

    // With no row of its own, the fill would take the skill out, and so does this.
    clearRows();
    await settleNewAgentRecord("general", { keepsStoredRecord: true });
    expect(forceLoaded(workspace)).toEqual([]);
    expect(readAgentProfileRow("general")).toMatchObject({ workerKind: "general", provenance: "guessed" });
  });

  it("leaves no row when the removal fails, an earlier agent's included, so the next boot's fill makes both", async () => {
    const workspace = bring("pip", [JOB_DEBUGGER, "a-skill-of-its-own"]);
    await recordChosenAgentProfile({ agentId: "pip", profile: "coordinator" });
    promptConfigWrites.fail = true;

    expect(await settleNewAgentRecord("pip")).toEqual({ notes: [] });

    expect(forceLoaded(workspace)).toEqual([JOB_DEBUGGER, "a-skill-of-its-own"]);
    expect(readAgentProfileRow("pip")).toBeUndefined();

    promptConfigWrites.fail = false;
    expect((await fillGuessedAgentProfiles()).debuggerSkillsRemoved).toEqual(["pip"]);
    expect(forceLoaded(workspace)).toEqual(["a-skill-of-its-own"]);
    expect(readAgentProfileRow("pip")).toMatchObject({ profile: "worker", provenance: "guessed" });
  });
});
