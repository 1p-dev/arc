import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  profilesForRegisteredAgents,
  getAllAgentProfiles,
  getAgentProfile,
  type AgentProfile,
} from "../../plugin/src/agent-registry.js";
import { clearAgentProfileCache } from "../../easyclaw/src/agents/agent-registry.js";
import { getStateDir, setStateDir } from "../../plugin/src/openclaw-paths.js";

function profile(agentId: string): AgentProfile {
  return {
    agentId,
    name: agentId,
    domain: "test",
    role: "worker",
    capabilities: [],
    strengths: "test",
    antiPatterns: [],
  };
}

let directory = "";
let previousConfigPath: string | undefined;
let previousAgentFiles: string | undefined;
let previousStateDir: string | undefined;
let previousResolvedStateDir = "";

function writeRegistered(ids: string[]): void {
  const agentsRoot = path.join(directory, "agents");
  fs.rmSync(agentsRoot, { recursive: true, force: true });
  for (const id of ids) {
    const agentDir = path.join(agentsRoot, id);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: { id } })}\n`,
    );
  }
  fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH!, "{}\n");
}

/** Drop a profile.json on disk for an agent, registered or not. Profiles are
 *  the metadata layer -- they must never admit an agent on their own. */
function writeProfileFile(agentId: string): void {
  const agentDir = path.join(directory, "agents", agentId);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "profile.json"),
    `${JSON.stringify(profile(agentId))}\n`,
  );
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-registry-authority-"));
  previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  previousAgentFiles = process.env.OPENCLAW_AGENT_FILES;
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  previousResolvedStateDir = getStateDir();
  process.env.OPENCLAW_STATE_DIR = directory;
  setStateDir(directory);
  process.env.OPENCLAW_CONFIG_PATH = path.join(directory, "openclaw.json");
  process.env.OPENCLAW_AGENT_FILES = "only";
  clearAgentProfileCache();
});

afterEach(() => {
  if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
  else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
  if (previousAgentFiles === undefined) delete process.env.OPENCLAW_AGENT_FILES;
  else process.env.OPENCLAW_AGENT_FILES = previousAgentFiles;
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  setStateDir(previousResolvedStateDir);
  clearAgentProfileCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("agent profile registration authority", () => {
  it("does not let stale profile metadata manufacture an agent", () => {
    expect(
      profilesForRegisteredAgents(
        [profile("main"), profile("registered"), profile("ghost")],
        ["main", "registered"],
      ).map((entry) => entry.agentId),
    ).toEqual(["main", "registered"]);
  });

  it("filters builtin profile metadata through registered ids", () => {
    writeRegistered(["main"]);

    expect(getAllAgentProfiles().map((entry) => entry.agentId)).toEqual([
      "main",
      "passthrough",
      "engram",
    ]);
  });

  it("does not let a profile file on disk establish existence", () => {
    writeRegistered(["main"]);
    writeProfileFile("ghost");

    expect(getAgentProfile("ghost")).toBeUndefined();
    expect(getAllAgentProfiles().some((entry) => entry.agentId === "ghost")).toBe(false);
  });

  it("fails closed before the registration authority can be read", () => {
    fs.rmSync(process.env.OPENCLAW_CONFIG_PATH!, { force: true });

    expect(getAgentProfile("main")).toBeUndefined();
    expect(getAllAgentProfiles().map((entry) => entry.agentId)).toEqual(["passthrough", "engram"]);
  });

  it("does not reuse a stale registration roster after the authority becomes unreadable", () => {
    writeRegistered(["main", "scout"]);
    writeProfileFile("scout");
    expect(getAgentProfile("scout")?.agentId).toBe("scout");

    fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH!, "{not-json\n");

    expect(getAgentProfile("scout")).toBeUndefined();
    expect(getAllAgentProfiles().map((entry) => entry.agentId)).toEqual(["passthrough", "engram"]);
  });
});
