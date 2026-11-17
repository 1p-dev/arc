import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec.js";
const workspaceResolvers = vi.hoisted(() => ({
  byPath: (_dir: string | undefined): { workspaceId: string; workspaceName: string; agentId?: string | null } | null =>
    null,
  bySession: (
    _sessionKey: string | undefined,
  ): { workspaceDir: string; workspaceId: string; workspaceName: string } | null => null,
}));

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

// The resolver reads the session's project and the project's default workspace
// from the stores; this suite is about the write notice, so it doubles the
// resolver rather than seeding two databases for each case.
vi.mock("./session-project-workspace.js", () => ({
  resolveSessionProjectWorkspace: (sessionKey: string | undefined) => workspaceResolvers.bySession(sessionKey),
  resolveWorkspaceByPath: (dir: string | undefined) => workspaceResolvers.byPath(dir),
}));

/**
 * #615: a file written by a project session left its project.
 *
 * The agent asked exec to write into `~/.1p/workspaces/main` -- its own
 * workspace -- while its session belonged to a project, and the absolute path
 * in the result read as unremarkable. exec had no notion of a project: its
 * working directory came from `params.workdir || defaults.cwd || process.cwd()`.
 */
describe("exec project workspace default", () => {
  let projectWorkspace: string;
  let agentWorkspace: string;
  let elsewhere: string;
  let projectMember: string;
  let coderWorkspace: string;
  const SESSION = "agent:main:session-with-project";

  const realpath = (dir: string) => fs.realpathSync(dir);

  const makeTool = (sessionKey: string | undefined, cwd: string) =>
    createExecTool({
      security: "full",
      ask: "off",
      allowBackground: false,
      timeoutSec: 10,
      sessionKey,
      cwd,
    });

  const runPwd = async (tool: ReturnType<typeof createExecTool>, params: Record<string, unknown> = {}) =>
    (await tool.execute("call-1", {
      command: process.platform === "win32" ? "cd" : "pwd",
      ...params,
    })) as { content: { text?: string }[]; details?: { cwd?: string; workspace?: string } };

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "exec-project-ws-"));
    projectWorkspace = path.join(root, "project-workspace");
    agentWorkspace = path.join(root, "agent-workspace");
    elsewhere = path.join(root, "elsewhere");
    projectMember = path.join(root, "zz-shake282-bk");
    coderWorkspace = path.join(root, "coder");
    for (const dir of [projectWorkspace, agentWorkspace, elsewhere, projectMember, coderWorkspace]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    resetProcessRegistryForTests();
    workspaceResolvers.byPath = (dir) => {
      if (dir === projectWorkspace) {
        return { workspaceId: "ws-5ede7948", workspaceName: "Lighthouse" };
      }
      if (dir === agentWorkspace) {
        return { workspaceId: "ws-main", workspaceName: "main", agentId: "main" };
      }
      if (dir === projectMember) {
        return { workspaceId: "ws-a38200a3", workspaceName: "zz-shake282-bk", agentId: null };
      }
      if (dir === coderWorkspace) {
        return { workspaceId: "ws-coder", workspaceName: "coder", agentId: "coder" };
      }
      return null;
    };
    workspaceResolvers.bySession = (sessionKey) =>
      sessionKey === SESSION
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

  it("runs in the project's workspace when no workdir is given", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace));
    expect(result.details?.cwd).toBe(realpath(projectWorkspace));
  });

  it("names the workspace in the result", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace));
    expect(result.details?.workspace).toBe("Lighthouse");
    expect(result.content[0]?.text).toContain("[workspace: Lighthouse]");
  });

  // INVERSION: an explicit workdir is the agent saying where it wants to be.
  it("honours an explicit workdir over the project workspace", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace), { workdir: elsewhere });
    expect(result.details?.cwd).toBe(realpath(elsewhere));
    // ...and a directory outside the workspace is never described as being in it.
    expect(result.details?.workspace).toBeUndefined();
    expect(result.content[0]?.text).not.toContain("[workspace: Lighthouse]");
  });

  /**
   * The case the live re-run produced on 2026-08-23, and the reason the default
   * alone was never the fix: the agent passed its own workspace EXPLICITLY, the
   * write succeeded, and the reply was a bare absolute path that read as
   * perfectly ordinary. The write still goes where it was told. The result is
   * what changes.
   */
  it("says the command ran in the agent workspace and not the project one", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace), { workdir: agentWorkspace });
    expect(result.details?.cwd).toBe(realpath(agentWorkspace));
    expect(result.content[0]?.text).toContain(
      "Ran in your agent workspace (main), not the project workspace (Lighthouse).",
    );
    expect(result.content[0]?.text).toContain("To run in the project workspace, omit workdir.");
  });

  /**
   * tenant-1a2b3c4e, v0.3.282 shakedown: a run in a Workspace of the session's own
   * project (not its home) was headed "Ran in your agent workspace
   * (zz-shake282-bk)". Only the caller's own workspace is its agent workspace.
   */
  it("names a Workspace that is no agent's by its name, never as the agent's own", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace), { workdir: projectMember });
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("Ran in the zz-shake282-bk Workspace, not the project workspace (Lighthouse).");
    expect(text).not.toContain("your agent workspace");
    expect(result.details?.workspace).toBe("zz-shake282-bk");
  });

  it("names another agent's workspace as that agent's", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace), { workdir: coderWorkspace });
    expect(result.content[0]?.text).toContain(
      "Ran in agent coder's workspace (coder), not the project workspace (Lighthouse).",
    );
  });

  it("falls back to the path when nothing can name where it landed", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace), { workdir: elsewhere });
    expect(result.content[0]?.text).toContain("not the project workspace (Lighthouse)");
    expect(result.content[0]?.text).toContain(realpath(elsewhere));
  });

  /**
   * The mai report of 2026-09-28: a Gmail attachment fetch ran with
   * `workdir: /tmp` and `-o <file>`. gws ignores `-o` for a JSON answer, so it
   * wrote nothing, yet the result opened with "Written to /tmp". The agent took
   * that at its word and looked for a file that never existed. A command is
   * only ever said to have RUN somewhere; whether it wrote is its own output's
   * business.
   */
  it("never tells a command that wrote nothing that something was written", async () => {
    const result = await runPwd(makeTool(SESSION, agentWorkspace), {
      command: process.platform === "win32" ? "rem" : "true",
      workdir: elsewhere,
    });
    const text = result.content[0]?.text ?? "";
    expect(text).not.toContain("Written to");
    expect(text).toContain(`Ran in ${realpath(elsewhere)}, not the project workspace (Lighthouse).`);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  // INVERSION: no project, so there is nothing to contrast with.
  it("names the workspace without a contrast when the session has no project", async () => {
    const result = await runPwd(makeTool("agent:main:no-project", agentWorkspace));
    expect(result.content[0]?.text).toContain("[workspace: main]");
    expect(result.content[0]?.text).not.toContain("not the project workspace");
  });

  // INVERSION: a session with no project keeps the agent workspace it had.
  it("leaves a session with no project on its existing default", async () => {
    const result = await runPwd(makeTool("agent:main:no-project", agentWorkspace));
    expect(result.details?.cwd).toBe(realpath(agentWorkspace));
    // Naming where it landed is not a contrast: there is no project to contrast with.
    expect(result.content[0]?.text).not.toContain("not the project workspace");
  });

  // INVERSION: a session with no project workspace, no change. (A store read
  // that throws resolves to null inside session-project-workspace itself;
  // platform-tests/unit/session-media-workspace.test.ts pins that.)
  it("leaves every session alone when it has no project workspace", async () => {
    workspaceResolvers.bySession = () => null;
    const result = await runPwd(makeTool(SESSION, agentWorkspace));
    expect(result.details?.cwd).toBe(realpath(agentWorkspace));
  });
});
