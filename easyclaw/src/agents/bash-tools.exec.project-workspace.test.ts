import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec.js";
import { setSessionProjectWorkspaceResolver } from "./session-project-workspace.js";

/**
 * #615: a file written by a project session left its project.
 *
 * The agent asked exec to write into `~/.openclaw/workspaces/main` -- its own
 * workspace -- while its session belonged to a project, and the absolute path
 * in the result read as unremarkable. exec had no notion of a project: its
 * working directory came from `params.workdir || defaults.cwd || process.cwd()`.
 */
describe("exec project workspace default", () => {
  let projectWorkspace: string;
  let agentWorkspace: string;
  let elsewhere: string;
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

  const runPwd = async (
    tool: ReturnType<typeof createExecTool>,
    params: Record<string, unknown> = {},
  ) =>
    (await tool.execute("call-1", {
      command: process.platform === "win32" ? "cd" : "pwd",
      ...params,
    })) as { content: { text?: string }[]; details?: { cwd?: string; workspace?: string } };

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "exec-project-ws-"));
    projectWorkspace = path.join(root, "project-workspace");
    agentWorkspace = path.join(root, "agent-workspace");
    elsewhere = path.join(root, "elsewhere");
    for (const dir of [projectWorkspace, agentWorkspace, elsewhere]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    resetProcessRegistryForTests();
    setSessionProjectWorkspaceResolver((sessionKey) =>
      sessionKey === SESSION
        ? {
            workspaceDir: projectWorkspace,
            workspaceId: "ws-5ede7948",
            workspaceName: "Lighthouse",
          }
        : null,
    );
  });

  afterEach(() => {
    setSessionProjectWorkspaceResolver(null);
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
    // ...and a directory outside the workspace is not described as being in it.
    expect(result.details?.workspace).toBeUndefined();
    expect(result.content[0]?.text).not.toContain("[workspace:");
  });

  // INVERSION: a session with no project keeps the agent workspace it had.
  it("leaves a session with no project on its existing default", async () => {
    const result = await runPwd(makeTool("agent:main:no-project", agentWorkspace));
    expect(result.details?.cwd).toBe(realpath(agentWorkspace));
    expect(result.details?.workspace).toBeUndefined();
  });

  // INVERSION: no plugin, no resolver, no change.
  it("leaves every session alone when no resolver is installed", async () => {
    setSessionProjectWorkspaceResolver(null);
    const result = await runPwd(makeTool(SESSION, agentWorkspace));
    expect(result.details?.cwd).toBe(realpath(agentWorkspace));
  });

  it("treats a throwing resolver as no project workspace", async () => {
    setSessionProjectWorkspaceResolver(() => {
      throw new Error("db is gone");
    });
    const result = await runPwd(makeTool(SESSION, agentWorkspace));
    expect(result.details?.cwd).toBe(realpath(agentWorkspace));
  });
});
