import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const editMocks = vi.hoisted(() => ({
  resolveWorkspace: vi.fn(),
}));

vi.mock("../../runtime/src/agents/registry/agent-workspace.js", () => ({
  resolveAgentWorkspaceDir: editMocks.resolveWorkspace,
}));

// `player-one-agents` was one seam over two runtime modules; the doubles follow
// the code to each. A double left on the seam would be inert.
vi.mock("../../runtime/src/agents/sandbox/ownership.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  assertOwnerOrThrow: () => undefined,
}));
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => true,
}));

vi.mock("../../runtime/src/agents/tools/registry/agent-tool-config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteAgentToolConfig: vi.fn(),
  setAgentToolConfig: vi.fn(),
}));

vi.mock("../../runtime/src/agents/tools/policy/agent-groups.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isKnownGroup: () => true,
}));

vi.mock("../../runtime/src/workspaces/sandbox.js", () => ({
  deleteShare: vi.fn(),
  getShare: vi.fn(),
  insertShare: vi.fn(),
  listSharesForAgent: () => [],
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: vi.fn(),
}));

import { createSandboxAgentEditTool } from "../../runtime/src/agents/sandbox/tools/agent-edit.js";

let root: string;
let customWorkspace: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-agent-edit-"));
  customWorkspace = path.join(root, "custom", "jailbot");
  editMocks.resolveWorkspace.mockReset().mockResolvedValue(customWorkspace);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("sandbox agent workspace edits", () => {
  it("writes prompt and knowledge files to the registered workspace", async () => {
    const config = { agents: { list: [{ id: "jailbot", workspace: customWorkspace }] } };
    const tool = createSandboxAgentEditTool("main", config);

    await tool.execute("call-1", {
      agentId: "jailbot",
      edits: {
        agentsMd: "# Agent notes\n",
        knowledge: [{ path: "KNOWLEDGE/policy.md", content: "# Policy\n" }],
        roleMd: "# Role\n",
      },
    });

    expect(editMocks.resolveWorkspace).toHaveBeenCalledWith("jailbot", { config });
    expect(fs.readFileSync(path.join(customWorkspace, "AGENTS.md"), "utf-8")).toBe(
      "# Agent notes\n",
    );
    expect(fs.readFileSync(path.join(customWorkspace, "ROLE.md"), "utf-8")).toBe("# Role\n");
    expect(fs.readFileSync(path.join(customWorkspace, "KNOWLEDGE", "policy.md"), "utf-8")).toBe(
      "# Policy\n",
    );
  });
});
