import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { loadToolConfigCache, setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { invalidateAgentProfileFactsCache } from "./guess.js";
import { resolveAgentProfileId } from "./resolve.js";
import { readAgentProfileRow, recordChosenAgentProfile } from "./store.js";
import { recordProfileOfChosenToolGroup, recordProfileWithoutToolOverride } from "./tool-group-change.js";

/**
 * The profile row follows the operator's choice of tool group, and nothing
 * else about a tools save. The Tools tab's own RPC is driven in
 * platform-tests/unit/agent-tools-profile-row.test.ts; here are the agents the
 * rule passes by, on a real 1p.db and real registrations.
 */

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"] as const;

let stateDir = "";
const saved = new Map<string, string | undefined>();

function register(agent: Record<string, unknown>): void {
  const dir = path.join(stateDir, "agents", String(agent.id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.json"), `${JSON.stringify({ schemaVersion: 1, agent })}\n`);
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-group-change-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [] } })}\n`);
  register({ id: "scout", tools: { profile: "coding" } });
  register({ id: "nova", sandbox: { mode: "all" }, tools: { allow: ["read"] } });
  register({ id: "passthrough", tools: { deny: ["*"] } });
  closePlayerOneDb();
  loadToolConfigCache();
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();
});

afterEach(() => {
  closePlayerOneDb();
  for (const [key, value] of saved) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  saved.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
  loadToolConfigCache();
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();
});

describe("the profile row of an agent whose tool group the operator chose", () => {
  it("is the group's profile, chosen, over a row chosen at creation", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "coding" });
    await recordProfileOfChosenToolGroup("scout", "coordinator");
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "coordinator", provenance: "chosen" });

    await recordProfileOfChosenToolGroup("scout", "support");
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "public", provenance: "chosen" });
  });

  it("is written for an agent its own block jails, which is public while jailed and the chosen profile once the jail is lifted", async () => {
    await recordProfileOfChosenToolGroup("nova", "support");
    expect(readAgentProfileRow("nova")).toMatchObject({ profile: "public", provenance: "chosen" });
    await recordProfileOfChosenToolGroup("nova", "worker");
    expect(readAgentProfileRow("nova")).toMatchObject({ profile: "worker", provenance: "chosen" });
    // The jail is read first, so the row decides nothing while it stands.
    expect(resolveAgentProfileId("nova")).toBe("public");
  });

  it("is written for an agent the instance's default alone jails, and is public while the default stands", async () => {
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      `${JSON.stringify({ agents: { defaults: { sandbox: { mode: "all" } }, list: [] } })}\n`,
    );
    clearConfigSnapshotCache();
    invalidateAgentProfileFactsCache();
    await recordProfileOfChosenToolGroup("scout", "coordinator");
    expect(readAgentProfileRow("scout")).toEqual({ agentId: "scout", profile: "coordinator", provenance: "chosen" });
    expect(resolveAgentProfileId("scout")).toBe("public");
    // Cleared, it is guessed as it is without the default, not as the jail.
    await recordProfileWithoutToolOverride("scout");
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "worker", provenance: "guessed" });
  });

  it("is not written for a reserved system agent, whose profile is its id's", async () => {
    await recordProfileOfChosenToolGroup("passthrough", "worker");
    expect(readAgentProfileRow("passthrough")).toBeUndefined();
  });
});

describe("the profile row of an agent whose tool override the operator cleared", () => {
  it("is what the agent is worked out to be without one, guessed, over the chosen row", async () => {
    await setAgentToolConfig("scout", { group: "coordinator" });
    await recordProfileOfChosenToolGroup("scout", "coordinator");
    // The override is still stored: the inference follows it.
    await recordProfileWithoutToolOverride("scout");
    expect(readAgentProfileRow("scout")).toMatchObject({ profile: "coordinator", provenance: "guessed" });

    await recordChosenAgentProfile({ agentId: "nova", profile: "worker" });
    await recordProfileWithoutToolOverride("nova");
    expect(readAgentProfileRow("nova")).toEqual({ agentId: "nova", profile: "public", provenance: "guessed" });
  });
});

describe("a row that cannot be written", () => {
  it("never fails the tools save it follows", async () => {
    getPlayerOneDb().exec("DROP TABLE agent_profiles");
    await expect(recordProfileOfChosenToolGroup("scout", "coordinator")).resolves.toBeUndefined();
    await expect(recordProfileWithoutToolOverride("scout")).resolves.toBeUndefined();
  });
});
