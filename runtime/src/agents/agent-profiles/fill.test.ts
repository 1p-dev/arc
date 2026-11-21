import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../config/config.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import { clearAgentProfileCache } from "../agent-registry.js";
import { resolveAgentWorkspaceDir } from "../agent-scope.js";
import { getDefaultConfig, PROMPT_CONFIG_FILENAME } from "../prompt-config/config.js";
import { loadToolConfigCache } from "../tools/registry/agent-tool-config.js";
import { fillGuessedAgentProfiles, wasGuessedDebuggerFromWords } from "./fill.js";
import { guessAgentProfile, invalidateAgentProfileFactsCache } from "./guess.js";
import { resolveAgentProfileId } from "./resolve.js";
import { listStoredAgentProfileRows, recordChosenAgentProfile, type StoredAgentProfileRow } from "./store.js";

/**
 * The boot's fill of agent_profiles over real registrations
 * (`<state>/agents/<id>/agent.json`): every registered agent with no row that
 * gives a profile gets a guessed row, a guessed row that gives one is left as
 * it is and named when the facts now say another profile, and a chosen row is
 * never written or removed.
 */

// One agent whose guess throws, to hold the others to being filled anyway.
vi.mock("./worker-kinds.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./worker-kinds.js")>();
  return {
    ...real,
    declaredWorkerKind: (...args: Parameters<typeof real.declaredWorkerKind>) => {
      if (args[0] === "broken") {
        throw new Error("this agent's card cannot be read");
      }
      return real.declaredWorkerKind(...args);
    },
  };
});

let stateDir: string;
const saved: Record<string, string | undefined> = {};

function register(entry: Record<string, unknown> & { id: string }): void {
  const dir = path.join(stateDir, "agents", entry.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.json"), `${JSON.stringify({ schemaVersion: 1, agent: entry })}\n`);
}

function unregister(agentId: string): void {
  fs.rmSync(path.join(stateDir, "agents", agentId), { recursive: true, force: true });
}

function card(agentId: string, fields: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(stateDir, "agents", agentId, "profile.json"),
    typeof fields.raw === "string" ? fields.raw : `${JSON.stringify({ agentId, ...fields })}\n`,
  );
}

function storeToolGroup(agentId: string, group: string): void {
  fs.writeFileSync(
    path.join(stateDir, "plugin-state.json"),
    `${JSON.stringify({ toolConfigVersion: 99, toolConfig: { [agentId]: { group, alsoAllow: [], deny: [] } } })}\n`,
  );
  loadToolConfigCache();
}

function rows(): Record<string, Omit<StoredAgentProfileRow, "agentId">> {
  return Object.fromEntries(listStoredAgentProfileRows().map(({ agentId, ...row }) => [agentId, row]));
}

function plant(agentId: string, profile: string, workerKind: string | null, provenance: string): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO agent_profiles (agent_id, profile, worker_kind, provenance, created_at, updated_at)
       VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(agentId, profile, workerKind, provenance);
}

function updatedAt(agentId: string): string | undefined {
  const row = getPlayerOneDb().prepare("SELECT updated_at FROM agent_profiles WHERE agent_id = ?").get(agentId) as
    | { updated_at: string }
    | undefined;
  return row?.updated_at;
}

const guessed = (profile: string, workerKind: string | null = null) => ({ profile, workerKind, provenance: "guessed" });

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-profile-fill-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AGENT_FILES", "PLAYER_ONE_CONFIG_PATH"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [] } })}\n`);
  register({ id: "main", default: true, tools: { profile: "coding" } });
  register({ id: "scout", tools: { profile: "coding" } });
  closePlayerOneDb();
  loadToolConfigCache();
  clearAgentProfileCache();
  invalidateAgentProfileFactsCache();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  closePlayerOneDb();
  clearAgentProfileCache();
  invalidateAgentProfileFactsCache();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the boot's fill of agent_profiles", () => {
  it("writes a guessed row for every registered agent that has none", async () => {
    register({ id: "lead", tools: { profile: "messaging" } });
    register({ id: "designer", tools: { profile: "coding" } });
    register({ id: "stella", tools: { profile: "coding" } });
    card("stella", { domain: "brand design", role: "worker", strengths: "Logos and brand systems." });
    register({ id: "ada", tools: { profile: "coding" } });
    card("ada", { domain: "creative", role: "worker", strengths: "Writes copy and does research." });
    register({ id: "nova", sandbox: { mode: "all" }, tools: { allow: ["read"] } });
    register({ id: "grouped", tools: { profile: "coding" } });
    storeToolGroup("grouped", "coordinator");
    register({ id: "engram" });

    const result = await fillGuessedAgentProfiles();

    expect(result).toEqual({
      changed: 9,
      failed: [],
      registryUnreadable: false,
      debuggerSkillsRemoved: [],
      agents: 9,
      rowsDiffer: [],
    });
    expect(rows()).toEqual({
      main: guessed("main"),
      scout: guessed("worker", "general"),
      // A coordinator by its tool base, with no card and nothing stored.
      lead: guessed("coordinator"),
      // A kind by the agent's id, and one by its card's domain. The words of
      // a card's domain or strengths make none (operator, 2026-11-12).
      designer: guessed("worker", "designer"),
      stella: guessed("worker", "general"),
      ada: guessed("worker", "designer"),
      nova: guessed("public"),
      // The stored tool group wins, as in the tool policy.
      grouped: guessed("coordinator"),
      engram: guessed("engram"),
    });
  });

  it("records what resolution answers: one inference, not two", async () => {
    register({ id: "lead", tools: { profile: "messaging" } });
    register({ id: "nova", sandbox: { mode: "all" }, tools: { allow: ["read"] } });
    await fillGuessedAgentProfiles();
    for (const [agentId, row] of Object.entries(rows())) {
      expect(row.profile, agentId).toBe(resolveAgentProfileId(agentId));
      expect(row, agentId).toMatchObject({
        profile: guessAgentProfile(agentId).profile,
        workerKind: guessAgentProfile(agentId).workerKind ?? null,
      });
    }
  });

  it("guesses main for the default agent whatever its id, and worker for an agent named main that is not it", async () => {
    register({ id: "main", tools: { profile: "coding" } });
    register({ id: "boss", default: true, tools: { profile: "coding" } });
    invalidateAgentProfileFactsCache();
    await fillGuessedAgentProfiles();
    expect(rows()).toMatchObject({ boss: guessed("main"), main: guessed("worker", "general") });
  });

  it("never records the instance's default jail: an agent is recorded as its own block and the sweep make it, and resolves public while the default stands", async () => {
    // `agents.defaults.sandbox` jails each agent with no sandbox block of its
    // own, the default agent included. The boot's tool sweep reads the
    // agent's own block only (registry/provision.ts) and gives these agents
    // the main or worker tool group, and the row records the same. The jail is
    // read live, ahead of any row, so they are public all the same.
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      `${JSON.stringify({ agents: { defaults: { sandbox: { mode: "all" } }, list: [] } })}\n`,
    );
    register({ id: "trusted", sandbox: { mode: "off" }, tools: { profile: "coding" } });
    register({ id: "nova", sandbox: { mode: "all" }, tools: { allow: ["read"] } });
    invalidateAgentProfileFactsCache();

    await fillGuessedAgentProfiles();

    expect(rows()).toEqual({
      main: guessed("main"),
      scout: guessed("worker", "general"),
      trusted: guessed("worker", "general"),
      // Its own block jails it, which is what it is.
      nova: guessed("public"),
    });
    expect(resolveAgentProfileId("main")).toBe("public");
    expect(resolveAgentProfileId("scout")).toBe("public");
    expect(resolveAgentProfileId("nova")).toBe("public");
    expect(resolveAgentProfileId("trusted")).toBe("worker");

    // The default turned off: nothing in the rows was the default's, so the
    // next boot finds nothing to change, and each agent is what its row says.
    fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [] } })}\n`);
    invalidateAgentProfileFactsCache();
    expect((await fillGuessedAgentProfiles()).changed).toBe(0);
    expect(resolveAgentProfileId("main")).toBe("main");
    expect(resolveAgentProfileId("scout")).toBe("worker");
    expect(resolveAgentProfileId("nova")).toBe("public");
  });

  it("writes over a public row an earlier build guessed from the instance's default jail, a row that gives no profile", async () => {
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      `${JSON.stringify({ agents: { defaults: { sandbox: { mode: "all" } }, list: [] } })}\n`,
    );
    invalidateAgentProfileFactsCache();
    plant("main", "public", null, "guessed");
    plant("scout", "public", null, "guessed");

    expect((await fillGuessedAgentProfiles()).changed).toBe(2);
    expect(rows()).toEqual({ main: guessed("main"), scout: guessed("worker", "general") });
  });

  it("writes nothing the second time, and nothing for an agent whose row already says the same", async () => {
    expect((await fillGuessedAgentProfiles()).changed).toBe(2);
    getPlayerOneDb().exec("UPDATE agent_profiles SET updated_at = 'first-fill'");
    expect(await fillGuessedAgentProfiles()).toEqual({
      changed: 0,
      failed: [],
      registryUnreadable: false,
      debuggerSkillsRemoved: [],
      agents: 2,
      rowsDiffer: [],
    });
    expect(updatedAt("main")).toBe("first-fill");
    expect(updatedAt("scout")).toBe("first-fill");
  });

  it("keeps a chosen row, whatever it says and whatever the agent would be guessed as", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });
    plant("main", "a-profile-a-later-image-added", null, "chosen");
    expect((await fillGuessedAgentProfiles()).changed).toBe(0);
    expect(rows()).toEqual({
      scout: { profile: "coordinator", workerKind: null, provenance: "chosen" },
      main: { profile: "a-profile-a-later-image-added", workerKind: null, provenance: "chosen" },
    });
  });

  // Plan `harness-agents`: the harness profile is always chosen, never a guess.
  it("gives a harness agent with no chosen row its chosen harness row, never the worker's guess", async () => {
    await setAgentHarness(defaultAgentHarnessRow("scout", "claude"));
    plant("main", "main", null, "guessed");
    const filled = await fillGuessedAgentProfiles();
    expect(filled.changed).toBe(1);
    expect(rows().scout).toEqual({ profile: "harness", workerKind: null, provenance: "chosen" });
    expect((await fillGuessedAgentProfiles()).changed).toBe(0);
  });

  it("leaves a guessed row that gives a profile as it is, and names the agent while its facts say another", async () => {
    // Written when the agent was registered; its registration edited by hand since.
    plant("scout", "coordinator", null, "guessed");
    // A profile no build knows gives none, so the agent's row is written over it.
    plant("main", "a-profile-a-later-image-guessed", null, "guessed");

    const result = await fillGuessedAgentProfiles();

    expect(result).toMatchObject({ changed: 1, agents: 2 });
    expect(result.rowsDiffer).toEqual([{ agentId: "scout", row: "coordinator", facts: "worker" }]);
    expect(rows()).toEqual({ main: guessed("main"), scout: guessed("coordinator") });
    expect(updatedAt("scout")).toBe("2026-01-01T00:00:00.000Z");
    expect(resolveAgentProfileId("scout")).toBe("coordinator");

    // The facts come round to the row: nothing to name, and nothing written.
    register({ id: "scout", tools: { profile: "messaging" } });
    invalidateAgentProfileFactsCache();
    expect(await fillGuessedAgentProfiles()).toMatchObject({ changed: 0, rowsDiffer: [] });
    expect(rows().scout).toEqual(guessed("coordinator"));
  });

  it("names no agent whose profile its row does not decide: a jailed one, a reserved one, one with a chosen row", async () => {
    register({ id: "nova", sandbox: { mode: "all" }, tools: { allow: ["read"] } });
    register({ id: "engram" });
    invalidateAgentProfileFactsCache();
    plant("nova", "worker", "general", "guessed");
    plant("engram", "main", null, "guessed");
    plant("scout", "coordinator", null, "chosen");

    const result = await fillGuessedAgentProfiles();

    expect(result).toMatchObject({ agents: 4, rowsDiffer: [] });
    expect(rows()).toMatchObject({
      nova: guessed("worker", "general"),
      engram: guessed("main"),
      scout: { profile: "coordinator", provenance: "chosen" },
    });
  });

  it("removes the guessed row of an agent that is no longer registered, and keeps a chosen one", async () => {
    register({ id: "leaver", tools: { profile: "coding" } });
    await fillGuessedAgentProfiles();
    plant("chosen-leaver", "coordinator", null, "chosen");
    expect(Object.keys(rows()).toSorted()).toEqual(["chosen-leaver", "leaver", "main", "scout"]);

    // An older image deletes an agent without knowing the table.
    unregister("leaver");
    invalidateAgentProfileFactsCache();
    expect((await fillGuessedAgentProfiles()).changed).toBe(1);
    expect(Object.keys(rows()).toSorted()).toEqual(["chosen-leaver", "main", "scout"]);
  });

  it("fills the others when one agent's guess throws, and that agent on a later boot", async () => {
    register({ id: "broken", tools: { profile: "coding" } });
    const result = await fillGuessedAgentProfiles();
    expect(result).toEqual({
      changed: 2,
      failed: [{ agentId: "broken", reason: "this agent's card cannot be read" }],
      registryUnreadable: false,
      debuggerSkillsRemoved: [],
      agents: 3,
      rowsDiffer: [],
    });
    expect(Object.keys(rows()).toSorted()).toEqual(["main", "scout"]);
  });

  it("guesses from the id alone when an agent's card does not parse", async () => {
    register({ id: "stella", tools: { profile: "coding" } });
    card("stella", { raw: "{ not json" });
    await fillGuessedAgentProfiles();
    expect(rows().stella).toEqual(guessed("worker", "general"));
  });

  it("does nothing while the registrations cannot be read, so no row is taken for an orphan", async () => {
    await fillGuessedAgentProfiles();
    const before = rows();
    fs.writeFileSync(path.join(stateDir, "1p.json"), "{ not json");
    invalidateAgentProfileFactsCache();
    expect(await fillGuessedAgentProfiles()).toEqual({
      changed: 0,
      failed: [],
      registryUnreadable: true,
      debuggerSkillsRemoved: [],
      agents: 0,
      rowsDiffer: [],
    });
    expect(rows()).toEqual(before);
  });

  it("keeps one row, under the lower-case id, for a registration written in mixed case", async () => {
    // Agent files take only a canonical id, so this is the legacy list of
    // 1p.json, which an instance not yet on agent files still reads.
    process.env.PLAYER_ONE_AGENT_FILES = "off";
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      `${JSON.stringify({ agents: { list: [{ id: "Wren", tools: { profile: "coding" } }] } })}\n`,
    );
    invalidateAgentProfileFactsCache();
    // A row an earlier image kept under the id as written.
    plant("Wren", "worker", null, "guessed");

    await fillGuessedAgentProfiles();
    expect(rows().wren).toMatchObject({ profile: "worker", provenance: "guessed" });
    expect(rows()).not.toHaveProperty("Wren");
    // Settled: the next boot finds the row and neither rewrites nor removes it.
    expect((await fillGuessedAgentProfiles()).changed).toBe(0);
    expect(rows().wren).toMatchObject({ profile: "worker", provenance: "guessed" });
  });
});

/**
 * Creation used to call an agent a debugger for words on its card ("testing",
 * "qa", "bug") and write the debugger's core skill into its prompt-config.json
 * (operator, 2026-11-11). The fill takes it out again, once an agent.
 */
describe("the fill undoes the debugger skills creation gave by the words on a card", () => {
  const JOB_DEBUGGER = "job-debugger";

  /** The agent's workspace as the fill resolves it, refused unless it is inside this test's state dir. */
  function workspaceOf(agentId: string): string {
    const dir = resolveAgentWorkspaceDir(loadConfig(), agentId);
    expect(dir.startsWith(stateDir)).toBe(true);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function saveForceLoaded(agentId: string, forceLoaded: string[]): void {
    const config = { ...getDefaultConfig("worker"), skills: { forceLoaded, hinted: ["a-hint"] } };
    fs.writeFileSync(path.join(workspaceOf(agentId), PROMPT_CONFIG_FILENAME), `${JSON.stringify(config, null, 2)}\n`);
  }

  function savedSkills(agentId: string): { forceLoaded: string[]; hinted: string[] } {
    return JSON.parse(fs.readFileSync(path.join(workspaceOf(agentId), PROMPT_CONFIG_FILENAME), "utf8")).skills;
  }

  it("a worker from before profiles were stored loses the skill with its first row, and nothing else", async () => {
    register({ id: "pip", tools: { profile: "coding" } });
    card("pip", { domain: "general", role: "worker", strengths: "A throwaway agent for testing a tool policy." });
    saveForceLoaded("pip", ["nano-loop", JOB_DEBUGGER, "my-own-skill"]);

    const result = await fillGuessedAgentProfiles();

    expect(result.debuggerSkillsRemoved).toEqual(["pip"]);
    expect(savedSkills("pip")).toEqual({ forceLoaded: ["nano-loop", "my-own-skill"], hinted: ["a-hint"] });
    // The words no longer make it a debugger either.
    expect(rows().pip).toEqual(guessed("worker", "general"));
  });

  it("a worker whose public row an earlier build guessed from the instance's default jail loses it when the row becomes its worker row, and the Debugger keeps it", async () => {
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      `${JSON.stringify({ agents: { defaults: { sandbox: { mode: "all" } }, list: [] } })}\n`,
    );
    register({ id: "pip", tools: { profile: "coding" } });
    register({ id: "debugger", tools: { profile: "coding" } });
    invalidateAgentProfileFactsCache();
    plant("pip", "public", null, "guessed");
    plant("debugger", "public", null, "guessed");
    saveForceLoaded("pip", ["nano-loop", JOB_DEBUGGER, "my-own-skill"]);
    saveForceLoaded("debugger", ["nano-loop", JOB_DEBUGGER]);

    expect((await fillGuessedAgentProfiles()).debuggerSkillsRemoved).toEqual(["pip"]);

    expect(savedSkills("pip").forceLoaded).toEqual(["nano-loop", "my-own-skill"]);
    expect(rows().pip).toEqual(guessed("worker", "general"));
    expect(savedSkills("debugger").forceLoaded).toEqual(["nano-loop", JOB_DEBUGGER]);
    expect(rows().debugger).toEqual(guessed("worker", "debugger"));
  });

  it("happens once: the skill an operator adds afterwards stays", async () => {
    register({ id: "pip", tools: { profile: "coding" } });
    saveForceLoaded("pip", ["nano-loop", JOB_DEBUGGER]);
    await fillGuessedAgentProfiles();
    expect(savedSkills("pip").forceLoaded).toEqual(["nano-loop"]);

    saveForceLoaded("pip", ["nano-loop", JOB_DEBUGGER]);
    expect((await fillGuessedAgentProfiles()).debuggerSkillsRemoved).toEqual([]);
    expect(savedSkills("pip").forceLoaded).toEqual(["nano-loop", JOB_DEBUGGER]);
  });

  it("the built-in Debugger keeps its core skill", async () => {
    register({ id: "debugger", tools: { profile: "coding" } });
    saveForceLoaded("debugger", ["nano-loop", JOB_DEBUGGER]);

    expect((await fillGuessedAgentProfiles()).debuggerSkillsRemoved).toEqual([]);
    expect(savedSkills("debugger").forceLoaded).toEqual(["nano-loop", JOB_DEBUGGER]);
    expect(rows().debugger).toEqual(guessed("worker", "debugger"));
  });

  it("a worker somebody chose a profile for is left alone", async () => {
    register({ id: "pip", tools: { profile: "coding" } });
    await recordChosenAgentProfile({ agentId: "pip", profile: "worker", workerKind: "debugger" });
    saveForceLoaded("pip", ["nano-loop", JOB_DEBUGGER]);

    expect((await fillGuessedAgentProfiles()).debuggerSkillsRemoved).toEqual([]);
    expect(savedSkills("pip").forceLoaded).toEqual(["nano-loop", JOB_DEBUGGER]);
  });

  it("only a worker that is not a debugger now, with no row that gives it a profile, counts", () => {
    const worker = { profile: "worker", workerKind: "general" } as const;
    expect(wasGuessedDebuggerFromWords(undefined, worker)).toBe(true);
    expect(wasGuessedDebuggerFromWords({ profile: "public", provenance: "guessed" }, worker)).toBe(true);
    // A row that gives a profile is the agent's, and the removal was made when it was written.
    expect(wasGuessedDebuggerFromWords({ profile: "worker", provenance: "guessed" }, worker)).toBe(false);
    expect(wasGuessedDebuggerFromWords({ profile: "public", provenance: "chosen" }, worker)).toBe(false);
    // Still a debugger, or not a worker at all: an operator put the skill there.
    expect(wasGuessedDebuggerFromWords(undefined, { profile: "worker", workerKind: "debugger" })).toBe(false);
    expect(wasGuessedDebuggerFromWords(undefined, { profile: "main" })).toBe(false);
    expect(wasGuessedDebuggerFromWords(undefined, { profile: "coordinator" })).toBe(false);
    expect(wasGuessedDebuggerFromWords(undefined, { profile: "public" })).toBe(false);
  });
});
