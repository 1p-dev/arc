/**
 * An owner configuring its sandboxed agent asks the operator for a workspace
 * share rather than making it (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9): the agent's content it still edits
 * directly.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ workspace: "", insert: vi.fn() }));

vi.mock("../../registry/agent-workspace.js", () => ({ resolveAgentWorkspaceDir: async () => mocks.workspace }));
vi.mock("../ownership.js", () => ({ assertOwnerOrThrow: () => undefined }));
vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: () => true,
}));
vi.mock("../../../workspaces/sandbox.js", () => ({
  deleteShare: vi.fn(),
  getShare: () => null,
  insertShare: mocks.insert,
  listSharesForAgent: () => [],
}));
vi.mock("../../../workspaces/manager.js", () => ({ workspaceGet: async () => null }));

const { createSandboxAgentEditTool } = await import("./agent-edit.js");
const registry = await import("../../../permission-requests/registry.js");

describe("sandbox_agent_edit and shares", () => {
  beforeEach(() => {
    mocks.workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-edit-request-"));
    mocks.insert.mockClear();
    registry.resetPermissionRequestsForTests();
    registry.configurePermissionRequests({
      describeAgent: async (id) =>
        id === "jailbot"
          ? { id, name: "Website", sandboxed: true, ownerId: "main" }
          : { id, name: "Nova", sandboxed: false },
      apply: async () => {},
      appendPassive: async () => {},
      deliverTurn: async () => {},
    });
  });

  afterEach(() => {
    registry.resetPermissionRequestsForTests();
    fs.rmSync(mocks.workspace, { recursive: true, force: true });
  });

  it("asks the operator for the share, and still writes the agent's own content", async () => {
    const tool = createSandboxAgentEditTool("main", undefined, {
      sessionKey: "agent:main:main",
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
    });

    const result = await tool.execute("call", {
      agentId: "jailbot",
      edits: { roleMd: "# Role\n", shareWorkspaces: ["ws-docs"] },
    });
    const summary = JSON.parse((result.content[0] as { text: string }).text) as Record<string, any>;

    expect(summary.roleMd).toBe("updated");
    expect(summary.shares).toMatchObject({ requested: true });
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(registry.listPermissionRequests()).toEqual([
      expect.objectContaining({
        requesterId: "main",
        targetId: "jailbot",
        change: { kind: "workspaces", share: ["ws-docs"], unshare: [] },
      }),
    ]);
    expect(fs.readFileSync(path.join(mocks.workspace, "ROLE.md"), "utf8")).toBe("# Role\n");
  });
});
