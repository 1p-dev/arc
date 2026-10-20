/**
 * `sandbox_workspace_list` answers only the agent's owner, like its siblings,
 * and never a jailed caller (review of the jail floor trim, 2026-10-20). It
 * used to list any agent's shares, their slugs and whether their directories
 * exist, to whoever called it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../../policy/local-resource-principal.js";

vi.mock("../../../workspaces/manager.js", () => ({
  workspaceGet: async () => ({ id: "ws-docs-uuid", slug: "docs", localPath: os.tmpdir() }),
}));
vi.mock("../../../workspaces/sandbox.js", () => ({
  getShare: () => null,
  insertShare: vi.fn(),
  deleteShare: vi.fn(),
  listSharesForAgent: (agentId: string) => (agentId === "jailed" ? [{ agentId, workspaceId: "ws-docs-uuid" }] : []),
}));

const { createSandboxWorkspaceListTool } = await import("./workspace-share.js");

let directory = "";
const saved = {
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-share-list-"));
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = directory;
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    `${JSON.stringify({
      agents: {
        list: [{ id: "main", default: true }, { id: "scout" }, { id: "jailed", sandbox: { mode: "all" } }],
      },
    })}\n`,
  );
  invalidateAgentLocalResourcePrincipalCache();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function list(caller: string, agentId: string): Promise<Record<string, unknown>> {
  const out = await createSandboxWorkspaceListTool(caller).execute("call", { agentId });
  return JSON.parse((out.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe("sandbox_workspace_list", () => {
  it("lists for the agent's owner", async () => {
    expect(await list("main", "jailed")).toMatchObject({ agentId: "jailed", count: 1 });
  });

  it("refuses the jailed agent itself, and any other agent that is not the owner", async () => {
    expect(await list("jailed", "jailed")).toMatchObject({ error: "not_owner" });
    expect(await list("scout", "jailed")).toMatchObject({ error: "not_owner" });
  });
});
