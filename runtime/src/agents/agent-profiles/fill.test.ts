import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { clearAgentProfileCache } from "../agent-registry.js";
import { loadToolConfigCache } from "../tools/registry/agent-tool-config.js";
import { fillGuessedAgentProfiles } from "./fill.js";
import { guessAgentProfile, invalidateAgentProfileFactsCache } from "./guess.js";
import { resolveAgentProfileId } from "./resolve.js";
import { listStoredAgentProfileRows, recordChosenAgentProfile, type StoredAgentProfileRow } from "./store.js";

/**
 * The boot's fill of agent_profiles over real registrations
 * (`<state>/agents/<id>/agent.json`): every registered agent nobody chose a
 * profile for gets a guessed row, a stale guess is refreshed, and a chosen row
 * is never written, refreshed or removed.
 */

// One agent whose guess throws, to hold the others to being filled anyway.
vi.mock("../prompt-config/roles.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../prompt-config/roles.js")>();
  return {
    ...real,
    resolveSkillsRoleHint: (...args: Parameters<typeof real.resolveSkillsRoleHint>) => {
      if (args[0] === "broken") {
        throw new Error("this agent's card cannot be read");
      }
      return real.resolveSkillsRoleHint(...args);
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
    register({ id: "nova", sandbox: { mode: "all" }, tools: { allow: ["read"] } });
    register({ id: "grouped", tools: { profile: "coding" } });
    storeToolGroup("grouped", "coordinator");
    register({ id: "engram" });

    const result = await fillGuessedAgentProfiles();

    expect(result).toEqual({ changed: 8, failed: [], registryUnreadable: false });
    expect(rows()).toEqual({
      main: guessed("main"),
      scout: guessed("worker", "general"),
      // A coordinator by its tool base, with no card and nothing stored.
      lead: guessed("coordinator"),
      // A kind by the agent's id, and one by its card's words.
      designer: guessed("worker", "designer"),
      stella: guessed("worker", "designer"),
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
    expect(rows()).toMatchObject({ boss: guessed("main"), main: guessed("worker") });
  });

  it("takes the jail as the prompt does: on an instance whose default is a jail, every agent that does not opt out is public", async () => {
    // `agents.defaults.sandbox` jails each agent with no sandbox block of its
    // own, the default agent included, and the guess reads the jail through
    // `isAgentJailed`, which counts it. The boot's tool sweep reads the agent's
    // own block only (registry/provision.ts), so on such an instance it still
    // gives these agents the main or worker tool group: the two disagree, and
    // the guess is the narrower. Nothing reads a guessed row for an answer yet;
    // a reader that takes authority from this profile has to settle which.
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      `${JSON.stringify({ agents: { defaults: { sandbox: { mode: "all" } }, list: [] } })}\n`,
    );
    register({ id: "trusted", sandbox: { mode: "off" }, tools: { profile: "coding" } });
    invalidateAgentProfileFactsCache();

    await fillGuessedAgentProfiles();

    expect(rows()).toEqual({
      main: guessed("public"),
      scout: guessed("public"),
      trusted: guessed("worker", "general"),
    });
    expect(resolveAgentProfileId("main")).toBe("public");
    expect(resolveAgentProfileId("trusted")).toBe("worker");
  });

  it("writes nothing the second time, and nothing for an agent whose row already says the same", async () => {
    expect((await fillGuessedAgentProfiles()).changed).toBe(2);
    getPlayerOneDb().exec("UPDATE agent_profiles SET updated_at = 'first-fill'");
    expect(await fillGuessedAgentProfiles()).toEqual({ changed: 0, failed: [], registryUnreadable: false });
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

  it("refreshes a guessed row whose guess has changed", async () => {
    // What an older image, or this one before the registration changed, left.
    plant("scout", "coordinator", null, "guessed");
    plant("main", "a-profile-a-later-image-guessed", null, "guessed");
    expect((await fillGuessedAgentProfiles()).changed).toBe(2);
    expect(rows()).toEqual({ main: guessed("main"), scout: guessed("worker", "general") });

    register({ id: "scout", tools: { profile: "messaging" } });
    invalidateAgentProfileFactsCache();
    expect((await fillGuessedAgentProfiles()).changed).toBe(1);
    expect(rows().scout).toEqual(guessed("coordinator"));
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
    expect(await fillGuessedAgentProfiles()).toEqual({ changed: 0, failed: [], registryUnreadable: true });
    expect(rows()).toEqual(before);
  });
});
