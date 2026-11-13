/**
 * Sharing a workspace with a sandboxed agent gives it the operator's files, so
 * the owner's `sandbox_workspace_share` asks the operator rather than sharing
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9). Taking a
 * share away needs nobody's permission and is still immediate.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const shares = vi.hoisted(() => ({ insert: vi.fn(), remove: vi.fn(), existing: null as unknown }));

vi.mock("../../../workspaces/manager.js", () => ({
  workspaceGet: async (id: string) =>
    id === "docs" || id === "ws-docs-uuid" ? { id: "ws-docs-uuid", slug: "docs", localPath: os.tmpdir() } : null,
}));
vi.mock("../../../workspaces/sandbox.js", () => ({
  getShare: () => shares.existing,
  insertShare: shares.insert,
  deleteShare: shares.remove,
  listSharesForAgent: () => [],
}));

const { createSandboxWorkspaceShareTool, createSandboxWorkspaceUnshareTool } = await import("./workspace-share.js");
const registry = await import("../../../permission-requests/registry.js");

let directory = "";
const saved = {
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-share-request-"));
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = directory;
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    `${JSON.stringify({
      agents: {
        list: [
          { id: "main", default: true },
          { id: "jailed", sandbox: { mode: "all" } },
        ],
      },
    })}\n`,
  );
  shares.insert.mockClear();
  shares.remove.mockClear();
  shares.existing = null;
  registry.resetPermissionRequestsForTests();
  registry.configurePermissionRequests({
    describeAgent: async (id) =>
      id === "jailed"
        ? { id, name: "Website", sandboxed: true, ownerId: "main" }
        : { id, name: "Nova", sandboxed: false },
    apply: async () => {},
    appendPassive: async () => {},
    deliverTurn: async () => {},
  });
});

afterEach(() => {
  registry.resetPermissionRequestsForTests();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

function reply(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}");
}

describe("sandbox_workspace_share", () => {
  it("asks the operator on the agent's behalf instead of sharing", async () => {
    const tool = createSandboxWorkspaceShareTool("main", {
      sessionKey: "agent:main:main",
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
    });

    const result = reply(await tool.execute("call", { agentId: "jailed", workspaceId: "docs" }));

    expect(result).toMatchObject({ requested: true, created: false });
    expect(shares.insert).not.toHaveBeenCalled();
    expect(registry.listPermissionRequests()).toEqual([
      expect.objectContaining({
        requesterId: "main",
        targetId: "jailed",
        change: { kind: "workspaces", share: ["ws-docs-uuid"], unshare: [] },
        sessionKey: "agent:main:main",
      }),
    ]);
  });

  it("says so when the workspace is already shared, and asks nothing", async () => {
    shares.existing = { agentId: "jailed", workspaceId: "ws-docs-uuid" };
    const tool = createSandboxWorkspaceShareTool("main", { sessionKey: "agent:main:main" });

    const result = reply(await tool.execute("call", { agentId: "jailed", workspaceId: "docs" }));

    expect(result).toMatchObject({ created: false });
    expect(registry.listPermissionRequests()).toEqual([]);
  });
});

describe("sandbox_workspace_unshare", () => {
  it("takes a share away at once", async () => {
    shares.existing = { agentId: "jailed", workspaceId: "ws-docs-uuid" };
    const tool = createSandboxWorkspaceUnshareTool("main");

    await tool.execute("call", { agentId: "jailed", workspaceId: "docs" });

    expect(shares.remove).toHaveBeenCalled();
    expect(registry.listPermissionRequests()).toEqual([]);
  });
});
