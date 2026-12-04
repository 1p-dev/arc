import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { createContextSearchTool } from "../../search/context-search.js";
import { clearAgentProfileCache } from "../agent-registry.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { loadToolConfigCache } from "../tools/registry/agent-tool-config.js";
import { REGISTRY_PROBE_AGENT_ID } from "../tools/registry/probe-context.js";
import { guessAgentProfileId, inferAgentProfile, invalidateAgentProfileFactsCache } from "./guess.js";
import {
  agentProfileForceLoadsSkill,
  resolveAgentProfileId,
  resolveAgentProfileIdFromRow,
  resolveAgentPromptBlocks,
} from "./resolve.js";
import { recordChosenAgentProfile, writeGuessedAgentProfiles } from "./store.js";
import { AGENT_PROFILES } from "./table.js";

/**
 * Which profile an agent has: the reserved system agents' fixed by their id,
 * the jail's when it is jailed, then its row, chosen or guessed, and the
 * inferred one when it has no row that gives a profile. A guessed `public`
 * row gives none.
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
    writeRootConfig({});
    register({ id: "scout", tools: { profile: "coding" } });
    closePlayerOneDb();
    loadToolConfigCache();
    clearAgentProfileCache();
    invalidateAgentProfileFactsCache();
  });

  function writeRootConfig(defaults: Record<string, unknown>): void {
    fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { defaults, list: [] } })}\n`);
    invalidateAgentLocalResourcePrincipalCache();
    invalidateAgentProfileFactsCache();
  }

  function register(agent: Record<string, unknown> & { id: string }): void {
    fs.mkdirSync(path.join(stateDir, "agents", agent.id), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "agents", agent.id, "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent })}\n`,
    );
    invalidateAgentLocalResourcePrincipalCache();
    invalidateAgentProfileFactsCache();
  }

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

  it("reads the jail ahead of a chosen row: a jailed agent is public whatever was chosen, and its choice again once out", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "coding" });
    expect(resolveAgentProfileId("scout")).toBe("coding");

    // Jailed by its own block, then by the instance's default alone.
    register({ id: "scout", sandbox: { mode: "all" }, tools: { profile: "coding" } });
    expect(resolveAgentProfileId("scout")).toBe("public");
    register({ id: "scout", tools: { profile: "coding" } });
    writeRootConfig({ sandbox: { mode: "all" } });
    expect(resolveAgentProfileId("scout")).toBe("public");

    // An opt-out block keeps it out of the default jail.
    register({ id: "scout", sandbox: { mode: "off" }, tools: { profile: "coding" } });
    expect(resolveAgentProfileId("scout")).toBe("coding");
    register({ id: "scout", tools: { profile: "coding" } });
    writeRootConfig({});
    expect(resolveAgentProfileId("scout")).toBe("coding");
  });

  it("answers public for an agent with a chosen coding row while the registrations cannot be read: the jail fails closed ahead of the row", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "coding" });
    expect(resolveAgentProfileId("scout")).toBe("coding");

    // A config that exists and does not parse, with no good read before it.
    fs.writeFileSync(path.join(stateDir, "1p.json"), "{ not json");
    invalidateAgentLocalResourcePrincipalCache();
    invalidateAgentProfileFactsCache();

    expect(resolveAgentProfileId("scout")).toBe("public");
    expect(resolveAgentPromptBlocks("scout")).toEqual(AGENT_PROFILES.public.blocks);
  });

  it("gives a jailed coding agent the public profile's prompt blocks, the ones its skills and tools already have", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "coding" });
    expect(resolveAgentPromptBlocks("scout")).toEqual(AGENT_PROFILES.coding.blocks);
    writeRootConfig({ sandbox: { mode: "all" } });
    expect(resolveAgentPromptBlocks("scout")).toEqual(AGENT_PROFILES.public.blocks);
    expect(AGENT_PROFILES.public.blocks).not.toEqual(AGENT_PROFILES.coding.blocks);
  });

  it("answers the inference without the instance's default for an agent with no row, once out of the jail", () => {
    register({ id: "main", default: true, tools: { profile: "coding" } });
    writeRootConfig({ sandbox: { mode: "all" } });
    expect(resolveAgentProfileId("main")).toBe("public");
    expect(guessAgentProfileId("main")).toBe("main");
    expect(guessAgentProfileId("scout")).toBe("worker");
    writeRootConfig({});
    expect(resolveAgentProfileId("main")).toBe("main");
  });

  it("takes a guessed row for its answer, as it takes a chosen one, over what the facts would give now", async () => {
    // Nothing about "scout" says coordinator: no stored group, a coding tool base.
    expect(guessAgentProfileId("scout")).toBe("worker");
    await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "coordinator" }] });
    expect(resolveAgentProfileId("scout")).toBe("coordinator");
    expect(resolveAgentProfileIdFromRow("scout", { profile: "coordinator", provenance: "guessed" })).toBe(
      "coordinator",
    );
    expect(resolveAgentProfileIdFromRow("scout", undefined)).toBe("worker");
  });

  it("reads a guessed public row on an agent out of the jail as no row, and a chosen one as public", async () => {
    // What a jail since lifted leaves, or an earlier build under the instance's default jail.
    await writeGuessedAgentProfiles({ guesses: [{ agentId: "scout", profile: "public" }] });
    expect(resolveAgentProfileId("scout")).toBe("worker");
    expect(resolveAgentProfileIdFromRow("scout", { profile: "public", provenance: "guessed" })).toBe("worker");

    // Teams refuse an agent of the public profile, sandboxed or not (teams/eligibility.ts).
    await recordChosenAgentProfile({ agentId: "scout", profile: "public" });
    expect(resolveAgentProfileId("scout")).toBe("public");
    expect(resolveAgentProfileIdFromRow("scout", { profile: "public", provenance: "chosen" })).toBe("public");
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

  it("answers as if there were no row when the table cannot be read, and says each failure once", async () => {
    // What a first boot leaves when its migration threw before this table's
    // step: an open 1p.db with no agent_profiles. The read is on every prompt
    // build, inside a hook whose throw costs the turn its whole prompt.
    const records: string[] = [];
    setLoggerOverride({ level: "info", file: path.join(stateDir, "gateway.log") });
    const unregister = registerLogTransport((record) => {
      records.push(JSON.stringify(record));
    });
    const said = () => records.filter((record) => record.includes("profile rows could not be read"));
    try {
      // The control: with the table there, the row is what decides.
      await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });
      expect(resolveAgentProfileId("scout")).toBe("coordinator");

      getPlayerOneDb().exec("DROP TABLE agent_profiles");

      expect(resolveAgentProfileId("scout")).toBe("worker");
      expect(resolveAgentPromptBlocks("scout")).toEqual(AGENT_PROFILES.worker.blocks);
      expect(resolveAgentProfileId("scout")).toBe("worker");
      expect(said()).toHaveLength(1);
      expect(said()[0]).toContain("agent_profiles");

      // A different failure later is not hidden by the first: a table that is
      // there again but cannot answer the read.
      getPlayerOneDb().exec("CREATE TABLE agent_profiles (agent_id TEXT PRIMARY KEY)");
      expect(resolveAgentProfileId("scout")).toBe("worker");
      expect(resolveAgentProfileId("scout")).toBe("worker");
      expect(said()).toHaveLength(2);
      expect(said()[1]).not.toEqual(said()[0]);
    } finally {
      unregister();
      resetLogger();
    }
  });

  it("reports which baseline nano-skills each profile force-loads and gates context_search intro by profile (D-1201 B4)", async () => {
    expect(agentProfileForceLoadsSkill(undefined, "nano-loop")).toBe(false);
    expect(agentProfileForceLoadsSkill(REGISTRY_PROBE_AGENT_ID, "nano-loop")).toBe(false);

    // Worker / coordinator / main carry NANO_BASELINE (nano-loop, nano-saving-memory).
    expect(agentProfileForceLoadsSkill("scout", "nano-loop")).toBe(true);
    expect(agentProfileForceLoadsSkill("scout", "nano-saving-memory")).toBe(true);
    expect(createContextSearchTool("scout").description).not.toContain("Your first call at every boundary:");

    // Coding profile carries NANO_CODING (no nano-loop or nano-saving-memory), so tool text keeps the full opening.
    await recordChosenAgentProfile({ agentId: "scout", profile: "coding" });
    expect(agentProfileForceLoadsSkill("scout", "nano-loop")).toBe(false);
    expect(agentProfileForceLoadsSkill("scout", "nano-saving-memory")).toBe(false);
    expect(agentProfileForceLoadsSkill("scout", "nano-tool-list")).toBe(true);
    expect(createContextSearchTool("scout").description).toContain("Your first call at every boundary:");

    // Harness and jailed (public) profiles do not carry NANO_BASELINE.
    await recordChosenAgentProfile({ agentId: "scout", profile: "harness" });
    expect(agentProfileForceLoadsSkill("scout", "nano-saving-memory")).toBe(false);
    register({ id: "scout", sandbox: { mode: "all" }, tools: { profile: "coding" } });
    expect(agentProfileForceLoadsSkill("scout", "nano-saving-memory")).toBe(false);
  });
});
