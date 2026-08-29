import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const editMocks = vi.hoisted(() => ({
  resolveWorkspace: vi.fn(),
}));

vi.mock("../../plugin/src/agent-workspace.js", () => ({
  resolveAgentWorkspaceDir: editMocks.resolveWorkspace,
}));

vi.mock("openclaw/plugin-sdk/easy-agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/easy-agents")>()),
  assertOwnerOrThrow: () => undefined,
  isAgentSandboxed: () => true,
}));

vi.mock("openclaw/plugin-sdk/easy-tool-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/easy-tool-registry")>()),
  deleteAgentToolConfig: vi.fn(),
  setAgentToolConfig: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/tool-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/tool-policy")>()),
  isKnownGroup: () => true,
}));

vi.mock("../../plugin/src/sandbox-workspaces.js", () => ({
  deleteShare: vi.fn(),
  getShare: vi.fn(),
  insertShare: vi.fn(),
  listSharesForAgent: () => [],
}));

vi.mock("../../plugin/src/tools/workspace-manager.js", () => ({
  workspaceGet: vi.fn(),
}));

import { createSandboxAgentEditTool } from "../../plugin/src/tools/sandbox-agent-edit.js";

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
