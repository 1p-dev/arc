import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `workspace_write_file` with `temp: true` used to write to the Default
 * workspace whatever the chat was, and the access check then refused it in any
 * chat filed in another project (`workspace_in_another_project`). The agent
 * retried without `temp` and told the operator the temp folder belonged to a
 * different project. Scratch files now go in `tmp/` of the workspace the chat
 * works in, and Default is the last resort.
 */

const PROJECT_WORKSPACE_ID = "ws-lighthouse";
const DEFAULT_WORKSPACE_ID = "ws-default";
const PROJECT_SESSION = "agent:main:session-in-project";
const DEFAULT_PROJECT_SESSION = "agent:main:session-in-default-project";

const roots: Record<string, string> = {};
/** Every workspace the tool asked the access check about, with the base path. */
const requested: Array<{ workspaceId: string; basePath: string | undefined }> = [];

vi.mock("../agents/session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSessionProjectWorkspace: (sessionKey: string) => {
    if (sessionKey === PROJECT_SESSION) {
      return {
        workspaceDir: roots[PROJECT_WORKSPACE_ID],
        workspaceId: PROJECT_WORKSPACE_ID,
        workspaceName: "Lighthouse",
      };
    }
    if (sessionKey === DEFAULT_PROJECT_SESSION) {
      return { workspaceDir: roots[DEFAULT_WORKSPACE_ID], workspaceId: DEFAULT_WORKSPACE_ID, workspaceName: "Default" };
    }
    return null;
  },
}));

vi.mock("./manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureDefaultWorkspace: async () => ({ id: DEFAULT_WORKSPACE_ID, localPath: roots[DEFAULT_WORKSPACE_ID] }),
}));

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string, basePath: string | undefined) => {
    requested.push({ workspaceId, basePath });
    return {
      workspace: { id: workspaceId, localPath: roots[workspaceId] },
      basePath,
      entitlement: "workspace" as const,
    };
  },
  requireWorkspaceBasePathAccess: async (workspaceId: string, basePath: string | undefined) => {
    requested.push({ workspaceId, basePath });
    return {
      workspace: { id: workspaceId, localPath: roots[workspaceId] },
      basePath,
      entitlement: "workspace" as const,
    };
  },
}));

const { createWorkspaceWriteFileTool } = await import("./tools.js");

describe("workspace_write_file temp: true", () => {
  beforeEach(() => {
    requested.length = 0;
    roots[PROJECT_WORKSPACE_ID] = fs.mkdtempSync(path.join(os.tmpdir(), "ws-temp-project-"));
    roots[DEFAULT_WORKSPACE_ID] = fs.mkdtempSync(path.join(os.tmpdir(), "ws-temp-default-"));
  });

  const writeTemp = async (context: Record<string, unknown>) =>
    (await createWorkspaceWriteFileTool(context).execute("call-1", {
      path: "scratch.txt",
      content: "Beacon cuts night\n",
      temp: true,
    })) as unknown;

  it("lands in tmp/ of the project workspace in a project chat, and never asks for Default", async () => {
    const result = await writeTemp({ sessionKey: PROJECT_SESSION });

    expect(fs.readFileSync(path.join(roots[PROJECT_WORKSPACE_ID], "tmp", "scratch.txt"), "utf8")).toContain("Beacon");
    expect(fs.existsSync(path.join(roots[DEFAULT_WORKSPACE_ID], "tmp"))).toBe(false);
    expect(requested.map((entry) => entry.workspaceId)).not.toContain(DEFAULT_WORKSPACE_ID);
    expect(JSON.stringify(result)).toContain(PROJECT_WORKSPACE_ID);
  });

  it("lands in tmp/ of the Default workspace in a Default Project chat", async () => {
    await writeTemp({ sessionKey: DEFAULT_PROJECT_SESSION });

    expect(fs.readFileSync(path.join(roots[DEFAULT_WORKSPACE_ID], "tmp", "scratch.txt"), "utf8")).toContain("Beacon");
    expect(fs.existsSync(path.join(roots[PROJECT_WORKSPACE_ID], "tmp"))).toBe(false);
  });

  // INVERSION: a chat with no project and no agent workspace has nothing of its own, so Default still takes it.
  it("falls back to the Default workspace when the chat has no workspace of its own", async () => {
    await writeTemp({ sessionKey: "no-agent-session" });

    expect(fs.readFileSync(path.join(roots[DEFAULT_WORKSPACE_ID], "tmp", "scratch.txt"), "utf8")).toContain("Beacon");
  });

  it("ignores a workspaceId and basePath given with temp", async () => {
    await createWorkspaceWriteFileTool({ sessionKey: PROJECT_SESSION }).execute("call-2", {
      path: "scratch.txt",
      content: "x\n",
      temp: true,
      workspaceId: DEFAULT_WORKSPACE_ID,
      basePath: "elsewhere",
    });

    expect(fs.existsSync(path.join(roots[PROJECT_WORKSPACE_ID], "tmp", "scratch.txt"))).toBe(true);
    expect(fs.existsSync(path.join(roots[DEFAULT_WORKSPACE_ID], "tmp"))).toBe(false);
  });
});
