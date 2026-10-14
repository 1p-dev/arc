import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  listConfiguredAgentWorkspaces,
  resolveAgentWorkspaceDir,
  resolveAgentWorkspaceDirSync,
  resolveDefaultAgentId,
  resolveDefaultAgentWorkspaceDirSync,
} from "../../runtime/src/agents/registry/agent-workspace.js";
import { createSuggestionRecordTool } from "../../runtime/src/agents/tools/suggestion-record.js";

let stateDir: string;
let configPath: string;
const savedEnv: Record<string, string | undefined> = {};

function writeConfig(config: Record<string, unknown>): void {
  fs.writeFileSync(configPath, `${JSON.stringify(config)}\n`, "utf-8");
}

function writeAgentFile(agentId: string, agent: Record<string, unknown>): void {
  const dir = path.join(stateDir, "agents", agentId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "agent.json"),
    `${JSON.stringify({ schemaVersion: 1, agent })}\n`,
    "utf-8",
  );
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-workspace-"));
  configPath = path.join(stateDir, "1p.json");
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  writeConfig({ agents: { defaults: {} } });
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("agent workspace resolution", () => {
  it("uses the runtime workspace before any registration or convention", async () => {
    writeAgentFile("coordinator", {
      id: "coordinator",
      workspace: "/registered/coordinator",
    });

    expect(
      resolveAgentWorkspaceDirSync("coordinator", {
        runtimeWorkspaceDir: "/runtime/coordinator",
      }),
    ).toBe("/runtime/coordinator");
    await expect(
      resolveAgentWorkspaceDir("coordinator", {
        runtimeWorkspaceDir: "/runtime/coordinator",
      }),
    ).resolves.toBe("/runtime/coordinator");
  });

  it("resolves custom and shared paths from file-backed registrations", async () => {
    const custom = path.join(stateDir, "agents", "coordinator", "workspace");
    const shared = path.join(stateDir, "shared", "main");
    writeAgentFile("coordinator", { id: "coordinator", workspace: custom });
    writeAgentFile("main", { id: "main", default: true, workspace: shared });
    writeAgentFile("voice", { id: "voice", workspace: shared });

    expect(resolveAgentWorkspaceDirSync("coordinator")).toBe(custom);
    await expect(resolveAgentWorkspaceDir("voice")).resolves.toBe(shared);
    expect(resolveDefaultAgentWorkspaceDirSync()).toBe(shared);

    const workspaces = await listConfiguredAgentWorkspaces();
    expect(workspaces).toEqual(
      expect.arrayContaining([
        { agentId: "coordinator", workspaceDir: custom },
        { agentId: "main", workspaceDir: shared },
        { agentId: "voice", workspaceDir: shared },
      ]),
    );
  });

  it("uses a supplied composed config without reading a conventional shadow", () => {
    const custom = path.join(stateDir, "custom", "editorial");
    expect(
      resolveAgentWorkspaceDirSync("editorial", {
        config: { agents: { list: [{ id: "editorial", workspace: custom }] } },
      }),
    ).toBe(custom);
  });

  it("matches the gateway's marked-default then first-entry selection", () => {
    expect(
      resolveDefaultAgentId({
        agents: { list: [{ id: "coordinator" }, { id: "main", default: true }] },
      }),
    ).toBe("main");
    expect(resolveDefaultAgentId({ agents: { list: [{ id: "coordinator" }, { id: "main" }] } })).toBe(
      "coordinator",
    );
  });

  it("uses Player One's fallback for a registered agent without an explicit path", async () => {
    const custom = path.join(stateDir, "custom", "coordinator");
    writeAgentFile("coordinator", { id: "coordinator", default: true, workspace: custom });
    writeAgentFile("conventional", { id: "conventional" });

    const workspaces = await listConfiguredAgentWorkspaces();

    expect(workspaces).toEqual(
      expect.arrayContaining([
        { agentId: "coordinator", workspaceDir: custom },
        {
          agentId: "conventional",
          workspaceDir: path.join(stateDir, "workspace-conventional"),
        },
      ]),
    );
  });

  it("uses the composed disk roster when selecting an unregistered-agent fallback", async () => {
    writeAgentFile("coordinator", {
      id: "coordinator",
      default: true,
      workspace: path.join(stateDir, "custom", "coordinator"),
    });

    expect(resolveAgentWorkspaceDirSync("unregistered")).toBe(
      path.join(stateDir, "workspace-unregistered"),
    );
    await expect(resolveAgentWorkspaceDir("unregistered")).resolves.toBe(
      path.join(stateDir, "workspace-unregistered"),
    );
  });

  it("writes sandbox suggestions to the runtime-resolved workspace", async () => {
    const runtimeWorkspace = path.join(stateDir, "custom", "jailbot");
    const tool = createSuggestionRecordTool("jailbot", runtimeWorkspace);

    await tool.execute("call-1", {
      topic: "workspace_path",
      kind: "observation",
      observation: "The custom workspace remains authoritative for this note.",
    });

    expect(fs.readFileSync(path.join(runtimeWorkspace, "SUGGESTIONS.md"), "utf-8")).toContain(
      "The custom workspace remains authoritative for this note.",
    );
  });
});
