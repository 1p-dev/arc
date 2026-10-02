import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostWorkspaceWriteTool, wrapToolWorkspaceWriteNotice } from "./pi-tools.read.js";
const workspaceResolvers = vi.hoisted(() => ({
  byPath: (_dir: string | undefined): { workspaceId: string; workspaceName: string; agentId?: string | null } | null =>
    null,
  bySession: (
    _sessionKey: string | undefined,
  ): { workspaceDir: string; workspaceId: string; workspaceName: string } | null => null,
}));

// The resolver reads the session's project and the project's default workspace
// from the stores; this suite is about the write notice, so it doubles the
// resolver rather than seeding two databases for each case.
vi.mock("./session-project-workspace.js", () => ({
  resolveSessionProjectWorkspace: (sessionKey: string | undefined) => workspaceResolvers.bySession(sessionKey),
  resolveWorkspaceByPath: (dir: string | undefined) => workspaceResolvers.byPath(dir),
}));

/**
 * #615 follow-on. The runtime's own write and edit tools write to the agent's
 * workspace root, and that is NOT changed here: the operator asked that the
 * agent be told what it did rather than have the destination decided for it.
 *
 * What changes is the result. A write that lands in the agent's home while the
 * session belongs to a project now says so, in the words the operator chose.
 */
describe("gateway write tool workspace notice", () => {
  const SESSION = "agent:main:session-with-project";
  let projectWorkspace: string;
  let agentWorkspace: string;

  const write = async (sessionKey: string | undefined, name: string) => {
    const tool = wrapToolWorkspaceWriteNotice(createHostWorkspaceWriteTool(agentWorkspace), agentWorkspace, sessionKey);
    const result = (await tool.execute(
      "call-1",
      { path: path.join(agentWorkspace, name), content: "Beacon cuts night\n" },
      undefined,
      undefined,
    )) as { content?: { text?: string }[] };
    return (result.content ?? []).map((entry) => entry.text ?? "").join("\n");
  };

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "write-notice-"));
    projectWorkspace = path.join(root, "project");
    agentWorkspace = path.join(root, "agent");
    fs.mkdirSync(projectWorkspace, { recursive: true });
    fs.mkdirSync(agentWorkspace, { recursive: true });
    workspaceResolvers.byPath = (dir) =>
      dir === agentWorkspace
        ? { workspaceId: "ws-main", workspaceName: "main", agentId: "main" }
        : dir === projectWorkspace
          ? { workspaceId: "ws-5ede7948", workspaceName: "Lighthouse" }
          : null;
    workspaceResolvers.bySession = (key) =>
      key === SESSION
        ? {
            workspaceDir: projectWorkspace,
            workspaceId: "ws-5ede7948",
            workspaceName: "Lighthouse",
          }
        : null;
  });

  afterEach(() => {
    workspaceResolvers.bySession = () => null;
    workspaceResolvers.byPath = () => null;
  });

  it("says the file went to the agent workspace and not the project one", async () => {
    const text = await write(SESSION, "lighthouse.txt");
    expect(text).toContain("Written to your agent workspace (main), not the project workspace (Lighthouse).");
    expect(text).toContain("To write to the project workspace, use workspace_write_file.");
    // The write target itself is untouched: nothing was redirected.
    expect(fs.existsSync(path.join(agentWorkspace, "lighthouse.txt"))).toBe(true);
    expect(fs.existsSync(path.join(projectWorkspace, "lighthouse.txt"))).toBe(false);
  });

  // INVERSION: no project, so there is nothing to contrast with.
  it("names the workspace without a contrast when the session has no project", async () => {
    const text = await write("agent:main:no-project", "notes.txt");
    expect(text).toContain("[workspace: main]");
    expect(text).not.toContain("not the project workspace");
  });

  // INVERSION: no resolver installed, nothing to say, result untouched.
  it("says nothing when no resolver is installed", async () => {
    workspaceResolvers.bySession = () => null;
    workspaceResolvers.byPath = () => null;
    const text = await write(SESSION, "quiet.txt");
    expect(text).not.toContain("workspace:");
    expect(text).not.toContain("not the project workspace");
  });
});
