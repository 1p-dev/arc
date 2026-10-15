import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The operator, 2026-10-14: a writer agent in a chat with no project tried to save a file and was refused
 * ("missing_workspace_id: ... this session has no project workspace to infer one from"), so it had to find a
 * workspace itself. The workspace tools now fall back to the agent's own workspace, where a chat with no project
 * already keeps its work (exec and media resolve there), and say so. A delete never guesses: it refuses, naming the
 * agent's own workspace and its id. A named workspaceId and a project workspace still come first.
 */

const AGENT_WS = "ws-agent-writer";
const PROJECT_WS = "ws-project";
const PROJECT_SESSION = "agent:writer:with-project";
const requested: string[] = [];
let workspaceRoot = "";

vi.mock("../agents/session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSessionProjectWorkspace: (sessionKey: string) =>
    sessionKey === PROJECT_SESSION
      ? { workspaceDir: workspaceRoot, workspaceId: PROJECT_WS, workspaceName: "Project" }
      : null,
}));

vi.mock("../player-one-db/orchestration-store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Only the agent-workspace lookup answers; every other read finds nothing, as an empty store would.
  getOrchestrationDb: () => ({
    prepare: (sql: string) => ({
      get: (agentId: string) =>
        sql.includes("kind = 'agent'") && agentId === "writer" ? { id: AGENT_WS, name: "Writer" } : undefined,
      all: () => [],
      run: () => ({ changes: 0 }),
    }),
  }),
}));

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => {
    requested.push(workspaceId);
    return {
      workspace: { id: workspaceId, name: workspaceId, localPath: workspaceRoot },
      basePath: undefined,
      entitlement: "workspace" as const,
    };
  },
  requireWorkspaceBasePathAccess: async (workspaceId: string) => {
    requested.push(workspaceId);
    return {
      workspace: { id: workspaceId, name: workspaceId, localPath: workspaceRoot },
      basePath: undefined,
      entitlement: "workspace" as const,
    };
  },
}));

const {
  createWorkspaceWriteFileTool,
  createWorkspaceReadFileTool,
  createWorkspaceListFilesTool,
  createWorkspaceDeleteFileTool,
} = await import("./tools.js");

const NO_PROJECT = { sessionKey: "agent:writer:no-project", agentId: "writer" };
const text = (result: unknown) => JSON.stringify(result);

beforeEach(() => {
  requested.length = 0;
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-agent-default-"));
});

describe("a chat with no project and no workspaceId", () => {
  it("saves to the agent's own workspace and says where, with the id to pass for another", async () => {
    const result = await createWorkspaceWriteFileTool(NO_PROJECT).execute("w1", {
      path: "draft.md",
      content: "# Draft\n",
    });
    expect(requested).toEqual([AGENT_WS]);
    expect(fs.readFileSync(path.join(workspaceRoot, "draft.md"), "utf8")).toBe("# Draft\n");
    const out = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as Record<string, unknown>;
    expect(out.workspaceId).toBe(AGENT_WS);
    expect(out.workspaceNote).toContain('your own workspace "Writer"');
    expect(out.workspaceNote).toContain(AGENT_WS);
  });

  it("reads and lists there too, so what it saved can be found again", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "draft.md"), "# Draft\n");
    await createWorkspaceReadFileTool(NO_PROJECT).execute("r1", { path: "draft.md" });
    const listed = await createWorkspaceListFilesTool(NO_PROJECT).execute("l1", {});
    expect(requested).toEqual([AGENT_WS, AGENT_WS]);
    expect(text(listed)).toContain("draft.md");
  });

  it("finds the agent from the session key when the call carries none", async () => {
    await createWorkspaceWriteFileTool({ sessionKey: "agent:writer:no-project" }).execute("w2", {
      path: "a.txt",
      content: "a",
    });
    expect(requested).toEqual([AGENT_WS]);
  });

  it("refuses a delete, naming the agent's own workspace and its id so the retry is one step", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "draft.md"), "# Draft\n");
    const result = await createWorkspaceDeleteFileTool(NO_PROJECT).execute("d1", { path: "draft.md" });
    expect(requested).toEqual([]);
    expect(fs.existsSync(path.join(workspaceRoot, "draft.md"))).toBe(true);
    const out = text(result);
    expect(out).toContain("missing_workspace_id");
    expect(out).toContain("a delete never guesses");
    expect(out).toContain(AGENT_WS);
  });
});

describe("what still comes first", () => {
  it("an explicit workspaceId wins over the agent's own", async () => {
    const result = await createWorkspaceWriteFileTool(NO_PROJECT).execute("w3", {
      path: "x.txt",
      content: "x",
      workspaceId: "ws-named",
    });
    expect(requested).toEqual(["ws-named"]);
    expect(text(result)).not.toContain("your own workspace");
  });

  it("a project chat uses the project's workspace, not the agent's", async () => {
    await createWorkspaceWriteFileTool({ sessionKey: PROJECT_SESSION, agentId: "writer" }).execute("w4", {
      path: "y.txt",
      content: "y",
    });
    expect(requested).toEqual([PROJECT_WS]);
  });

  it("an explicit workspaceId lets a no-project delete through", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "old.txt"), "old");
    await createWorkspaceDeleteFileTool(NO_PROJECT).execute("d2", { path: "old.txt", workspaceId: AGENT_WS });
    expect(requested).toEqual([AGENT_WS]);
    expect(fs.existsSync(path.join(workspaceRoot, "old.txt"))).toBe(false);
  });
});
