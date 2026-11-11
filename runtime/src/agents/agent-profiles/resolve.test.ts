import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { clearAgentProfileCache } from "../agent-registry.js";
import { loadToolConfigCache } from "../tools/registry/agent-tool-config.js";
import { inferAgentProfile, invalidateAgentProfileFactsCache } from "./guess.js";
import { resolveAgentProfileId } from "./resolve.js";
import { recordChosenAgentProfile, writeGuessedAgentProfiles } from "./store.js";

/**
 * Which profile an agent has: the chosen one first, the inferred one when
 * nobody chose, and the reserved system agents' fixed by their id. A guessed
 * row is a record of the inference and decides nothing.
 */

const base = { agentId: "scout", sandboxed: false, isDefault: false };

describe("inferAgentProfile, in the tool policy's order", () => {
  it("fixes the reserved system agents by id, whatever else is true", () => {
    expect(inferAgentProfile({ ...base, agentId: "engram", sandboxed: true, isDefault: true })).toBe("engram");
    expect(inferAgentProfile({ ...base, agentId: "passthrough", storedToolGroup: "main" })).toBe("passthrough");
  });

  it("puts a jailed agent on public before anything stored or default", () => {
    expect(inferAgentProfile({ ...base, sandboxed: true, isDefault: true, storedToolGroup: "main" })).toBe("public");
  });

  it("lets a stored tool group win over the default flag and the tool base", () => {
    expect(inferAgentProfile({ ...base, isDefault: true, storedToolGroup: "coordinator" })).toBe("coordinator");
    expect(inferAgentProfile({ ...base, storedToolGroup: "coder" })).toBe("worker");
    expect(inferAgentProfile({ ...base, storedToolGroup: "support" })).toBe("public");
    expect(inferAgentProfile({ ...base, toolPolicyProfile: "messaging", storedToolGroup: "worker" })).toBe("worker");
  });

  it("then the default agent, then the coordinator's tool base, then worker", () => {
    expect(inferAgentProfile({ ...base, isDefault: true })).toBe("main");
    expect(inferAgentProfile({ ...base, toolPolicyProfile: "messaging" })).toBe("coordinator");
    expect(inferAgentProfile({ ...base, toolPolicyProfile: "coding" })).toBe("worker");
    expect(inferAgentProfile(base)).toBe("worker");
  });
});

describe("resolveAgentProfileId", () => {
  let stateDir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-profile-resolve-"));
    for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AGENT_FILES", "PLAYER_ONE_CONFIG_PATH"]) {
      saved[key] = process.env[key];
    }
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    // A registered, unjailed agent with no stored tool group: an unregistered
    // id would read as jailed, since the registry cannot vouch for it.
    fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [] } })}\n`);
    fs.mkdirSync(path.join(stateDir, "agents", "scout"), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "agents", "scout", "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: { id: "scout", tools: { profile: "coding" } } })}\n`,
    );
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

  it("takes the profile somebody chose over what the agent would be inferred as", async () => {
    // Nothing about "scout" says coordinator: no stored group, a coding tool base.
    expect(resolveAgentProfileId("scout")).toBe("worker");
    await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });
    expect(resolveAgentProfileId("scout")).toBe("coordinator");
  });

  it("does not take a guessed row for an answer: the inference decides, as before profiles were stored", async () => {
    await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "coordinator" }] });
    expect(resolveAgentProfileId("scout")).toBe("worker");
  });

  it("infers when the chosen row names a profile this image does not know", () => {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO agent_profiles (agent_id, profile, worker_kind, provenance, created_at, updated_at)
         VALUES ('scout', 'a-profile-a-later-image-added', NULL, 'chosen', 'x', 'x')`,
      )
      .run();
    expect(resolveAgentProfileId("scout")).toBe("worker");
  });

  it("never reads a row for the reserved system agents", async () => {
    await recordChosenAgentProfile({ agentId: "engram", profile: "main" });
    expect(resolveAgentProfileId("engram")).toBe("engram");
  });
});
