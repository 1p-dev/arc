import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHostWorkspaceEditTool,
  createHostWorkspaceWriteTool,
  wrapToolWorkspaceWriteNotice,
} from "./pi-tools.read.js";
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
 * #615 follow-on. The runtime's own write and edit tools put a file where its
 * path says: a relative path in the agent's own workspace, an absolute path as
 * written. That is NOT changed here: the operator asked that the agent be told
 * what it did rather than have the destination decided for it.
 *
 * What the result says is where the file went. A write that lands outside the
 * project's workspace while the session belongs to a project says so, in the
 * words the operator chose; a write that lands inside it is not told it went
 * elsewhere.
 */
describe("gateway write tool workspace notice", () => {
  // The two sessions of the dev-host arc test (2026-11-11), both filed in one
  // project: the main chat, and a manager started as another agent.
  const MAIN_SESSION = "agent:main:dashboard:session-with-project";
  const GENERAL_SESSION = "agent:general:subagent:a2a-session-with-project";
  const CONTENT = "Beacon cuts night\n";
  let root: string;
  let projectWorkspace: string;
  let mainWorkspace: string;
  let generalWorkspace: string;

  const textOf = (result: unknown) =>
    ((result as { content?: { text?: string }[] }).content ?? []).map((entry) => entry.text ?? "").join("\n");

  // `write` as pi-tools.ts builds it for a host run: rooted in the agent's
  // own workspace, with the notice outside it.
  const write = async (agentWorkspace: string, sessionKey: string | undefined, filePath: string) => {
    const tool = wrapToolWorkspaceWriteNotice(createHostWorkspaceWriteTool(agentWorkspace), agentWorkspace, sessionKey);
    return textOf(await tool.execute("call-1", { path: filePath, content: CONTENT }, undefined, undefined));
  };

  const edit = async (agentWorkspace: string, sessionKey: string | undefined, filePath: string) => {
    const tool = wrapToolWorkspaceWriteNotice(createHostWorkspaceEditTool(agentWorkspace), agentWorkspace, sessionKey);
    return textOf(
      await tool.execute(
        "call-1",
        { file_path: filePath, edits: [{ oldText: "Beacon", newText: "Lantern" }] },
        undefined,
        undefined,
      ),
    );
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "write-notice-"));
    projectWorkspace = path.join(root, "project");
    mainWorkspace = path.join(root, "main");
    generalWorkspace = path.join(root, "general");
    for (const dir of [projectWorkspace, mainWorkspace, generalWorkspace]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const registered = new Map([
      [mainWorkspace, { workspaceId: "ws-main", workspaceName: "main", agentId: "main" }],
      [generalWorkspace, { workspaceId: "ws-general", workspaceName: "general", agentId: "general" }],
      [projectWorkspace, { workspaceId: "ws-5ede7948", workspaceName: "Lighthouse" }],
    ]);
    // Like the real resolver: the first ancestor that is a registered workspace.
    workspaceResolvers.byPath = (dir) => {
      for (let current = dir; current; current = path.dirname(current)) {
        const found = registered.get(current);
        if (found || current === path.dirname(current)) {
          return found ?? null;
        }
      }
      return null;
    };
    workspaceResolvers.bySession = (key) =>
      key === MAIN_SESSION || key === GENERAL_SESSION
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
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("says the file went to the agent workspace and not the project one", async () => {
    const text = await write(mainWorkspace, MAIN_SESSION, path.join(mainWorkspace, "lighthouse.txt"));
    expect(text).toContain("Written to your agent workspace (main), not the project workspace (Lighthouse).");
    expect(text).toContain("To write to the project workspace, use workspace_write_file.");
    // The write target itself is untouched: nothing was redirected.
    expect(fs.existsSync(path.join(mainWorkspace, "lighthouse.txt"))).toBe(true);
    expect(fs.existsSync(path.join(projectWorkspace, "lighthouse.txt"))).toBe(false);
  });

  // Where a path goes, for a session filed in a project: the same rule for the
  // main agent and for any other.
  describe.each([
    { agent: "main", session: MAIN_SESSION, own: () => mainWorkspace },
    { agent: "general", session: GENERAL_SESSION, own: () => generalWorkspace },
  ])("a $agent session filed in a project", ({ agent, session, own }) => {
    it("a relative path lands in the agent's own workspace, and the result says so", async () => {
      const text = await write(own(), session, "notes/relative.txt");
      expect(fs.readFileSync(path.join(own(), "notes", "relative.txt"), "utf8")).toBe(CONTENT);
      expect(fs.existsSync(path.join(projectWorkspace, "notes", "relative.txt"))).toBe(false);
      expect(text).toContain(`Written to your agent workspace (${agent}), not the project workspace (Lighthouse).`);
      expect(text).toContain("To write to the project workspace, use workspace_write_file.");
    });

    // The dev-host finding: every `write` and `edit` by absolute path into the
    // project's workspace answered "Written to <the agent's workspace>, not the
    // project workspace", while the file was in the project's workspace.
    it("an absolute path into the project's workspace lands there, and is not told it went elsewhere", async () => {
      const target = path.join(projectWorkspace, "arc", "work", "note.md");
      const text = await write(own(), session, target);
      expect(fs.readFileSync(target, "utf8")).toBe(CONTENT);
      expect(fs.existsSync(path.join(own(), "arc"))).toBe(false);
      expect(text).toContain("[workspace: Lighthouse]");
      expect(text).not.toContain("not the project workspace");
      expect(text).not.toContain(own());
    });

    it("an edit by absolute path in the project's workspace says the same", async () => {
      const target = path.join(projectWorkspace, "note.md");
      fs.writeFileSync(target, CONTENT);
      const text = await edit(own(), session, target);
      expect(fs.readFileSync(target, "utf8")).toBe("Lantern cuts night\n");
      expect(text).toContain("[workspace: Lighthouse]");
      expect(text).not.toContain("not the project workspace");
    });

    it("an edit by relative path stays in the agent's own workspace, and the result says so", async () => {
      fs.writeFileSync(path.join(own(), "note.md"), CONTENT);
      const text = await edit(own(), session, "note.md");
      expect(fs.readFileSync(path.join(own(), "note.md"), "utf8")).toBe("Lantern cuts night\n");
      expect(text).toContain(`Written to your agent workspace (${agent}), not the project workspace (Lighthouse).`);
    });
  });

  // The dev host stores the project workspace under one spelling of the state
  // directory and agents write through another (a link to it). It is one
  // directory, so the file is in the project's workspace.
  it("knows the project's workspace through a linked spelling of its path", async () => {
    const linked = path.join(root, "linked");
    fs.symlinkSync(root, linked, "dir");
    const target = path.join(linked, "project", "arc", "note.md");
    const text = await write(mainWorkspace, MAIN_SESSION, target);
    expect(fs.readFileSync(path.join(projectWorkspace, "arc", "note.md"), "utf8")).toBe(CONTENT);
    expect(text).toContain("[workspace: Lighthouse]");
    expect(text).not.toContain("not the project workspace");
  });

  it("names another agent's workspace as that agent's, not as the caller's own", async () => {
    const text = await write(generalWorkspace, GENERAL_SESSION, path.join(mainWorkspace, "borrowed.txt"));
    expect(fs.existsSync(path.join(mainWorkspace, "borrowed.txt"))).toBe(true);
    expect(text).toContain("Written to agent main's workspace (main), not the project workspace (Lighthouse).");
  });

  it("names the directory when the file lands in no workspace anything knows", async () => {
    const elsewhere = path.join(root, "elsewhere");
    const text = await write(mainWorkspace, MAIN_SESSION, path.join(elsewhere, "stray.txt"));
    expect(fs.existsSync(path.join(elsewhere, "stray.txt"))).toBe(true);
    expect(text).toContain(`Written to ${elsewhere}, not the project workspace (Lighthouse).`);
    expect(text).not.toContain(mainWorkspace);
  });

  // INVERSION: no project, so there is nothing to contrast with.
  it("names the workspace without a contrast when the session has no project", async () => {
    const text = await write(mainWorkspace, "agent:main:no-project", path.join(mainWorkspace, "notes.txt"));
    expect(text).toContain("[workspace: main]");
    expect(text).not.toContain("not the project workspace");
  });

  // INVERSION: no resolver installed, nothing to say, result untouched.
  it("says nothing when no resolver is installed", async () => {
    workspaceResolvers.bySession = () => null;
    workspaceResolvers.byPath = () => null;
    const text = await write(mainWorkspace, MAIN_SESSION, path.join(mainWorkspace, "quiet.txt"));
    expect(text).not.toContain("workspace:");
    expect(text).not.toContain("not the project workspace");
  });
});
