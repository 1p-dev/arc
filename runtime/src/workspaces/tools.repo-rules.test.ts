// workspace_read_file and workspace_write_file bring the repository-rules line
// for a repository inside the granted folder, and never name rule files
// outside a scoped grant (independent review of #127).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SESSION = "agent:coder:subagent:a2a-ws";
const { grant, denied } = vi.hoisted(() => ({
  grant: {
    root: "",
    basePath: undefined as string | undefined,
    entitlement: "workspace" as "workspace" | "memory" | "job",
  },
  denied: new Set<string>(),
}));

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Honours the basePath like the real check: a job-only caller is admitted
  // only under its own basePath, and only then reaches the "job" branch.
  requireWorkspaceFileAccess: async (
    workspaceId: string,
    basePath: string | undefined,
    relativePath: string | undefined,
  ) => {
    const inWorkspace = [basePath, relativePath].filter(Boolean).join("/");
    if (denied.has(inWorkspace)) {
      throw new Error("memory_read_access_required");
    }
    if (grant.entitlement === "job" && (!basePath || basePath !== grant.basePath)) {
      throw new Error("workspace_access_required");
    }
    return {
      workspace: { id: workspaceId, localPath: grant.root },
      basePath,
      entitlement: grant.entitlement,
    };
  },
  requireWorkspaceBasePathAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: grant.root },
    basePath: grant.basePath,
    entitlement: "workspace" as const,
  }),
}));
vi.mock("../agents/registry/agent-workspace.js", () => ({ resolveAgentWorkspaceDirSync: () => "/nowhere/agent" }));

const { createWorkspaceReadFileTool, createWorkspaceWriteFileTool } = await import("./tools.js");
const { resetLocalRepoRulesForTests } = await import("../agents/repo-rules/find-local.js");
const { resetRepoRulesToldForTests } = await import("../agents/repo-rules/told.js");

const LINE = "This repo has its own rules for working in it:";
const context = { agentId: "coder", sessionKey: SESSION, sandboxed: false };
const payload = (result: unknown) =>
  JSON.parse((result as { content: { text: string }[] }).content[0].text) as Record<string, unknown>;

beforeEach(() => {
  resetLocalRepoRulesForTests();
  resetRepoRulesToldForTests();
  grant.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-repo-rules-")));
  grant.basePath = undefined;
  grant.entitlement = "workspace";
  denied.clear();
  const repo = path.join(grant.root, "repos", "demo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "rules\n");
  fs.writeFileSync(path.join(repo, "docs", "a.md"), "doc\n");
});

afterEach(() => {
  fs.rmSync(grant.root, { recursive: true, force: true });
});

describe("workspace file tools and the repository rules", () => {
  it("the first workspace_read_file in a repository carries the line; the next read does not", async () => {
    const read = createWorkspaceReadFileTool(context);
    const first = payload(await read.execute("c", { workspaceId: "ws-1", path: "repos/demo/docs/a.md" }));
    expect(String(first.repoRules)).toContain(LINE);
    // Named as workspace_read_file takes a path: relative to the workspace.
    expect(String(first.repoRules)).toContain(JSON.stringify("repos/demo/AGENTS.md"));
    expect(String(first.repoRules)).not.toContain(grant.root);
    const second = payload(await read.execute("c", { workspaceId: "ws-1", path: "repos/demo/docs/a.md" }));
    expect(second.repoRules).toBeUndefined();
  });

  it("reading the rule file itself whole needs no pointer", async () => {
    const read = createWorkspaceReadFileTool(context);
    expect(
      payload(await read.execute("c", { workspaceId: "ws-1", path: "repos/demo/AGENTS.md" })).repoRules,
    ).toBeUndefined();
    expect(
      payload(await read.execute("c", { workspaceId: "ws-1", path: "repos/demo/docs/a.md" })).repoRules,
    ).toBeUndefined();
  });

  it("a write is a trigger too", async () => {
    const write = createWorkspaceWriteFileTool(context);
    const result = payload(
      await write.execute("c", { workspaceId: "ws-1", path: "repos/demo/docs/b.md", content: "b\n" }),
    );
    expect(String(result.repoRules)).toContain(LINE);
  });

  it("names only the rule files the caller may itself read", async () => {
    fs.writeFileSync(path.join(grant.root, "repos", "demo", "CLAUDE.md"), "read AGENTS.md\n");
    denied.add("repos/demo/AGENTS.md");
    const read = createWorkspaceReadFileTool(context);
    const result = payload(await read.execute("c", { workspaceId: "ws-1", path: "repos/demo/docs/a.md" }));
    expect(String(result.repoRules)).toContain("CLAUDE.md");
    expect(String(result.repoRules)).not.toContain("AGENTS.md");
  });

  it("a job-only grant that holds a whole repository gets the line, naming only what it may read", async () => {
    // The job's folder is the repository itself; the caller has no Workspace access.
    grant.entitlement = "job";
    grant.basePath = "repos/demo";
    fs.writeFileSync(path.join(grant.root, "repos", "demo", "CLAUDE.md"), "read AGENTS.md\n");
    denied.add("repos/demo/CLAUDE.md");
    const read = createWorkspaceReadFileTool(context);
    const result = payload(await read.execute("c", { workspaceId: "ws-1", basePath: "repos/demo", path: "docs/a.md" }));
    expect(result.content).toBe("doc\n");
    // Printed relative to the job's grant, so it reads back with the same workspaceId and basePath.
    const match = /^This repo has its own rules for working in it: ("AGENTS\.md")\. Read them in full/.exec(
      String(result.repoRules),
    );
    expect(match?.[1]).toBe('"AGENTS.md"');
    expect(String(result.repoRules)).not.toContain("CLAUDE.md");
    expect(String(result.repoRules)).not.toContain(grant.root);
    if (!match) {
      throw new Error("The job notice did not contain a readable path");
    }
    const printedPath: string = JSON.parse(match[1]);
    const back = payload(await read.execute("c", { workspaceId: "ws-1", basePath: "repos/demo", path: printedPath }));
    expect(back.content).toBe("rules\n");
    expect(back.repoRules).toBeUndefined();
  });

  it("a job grant rooted in a sub-folder of a repository gets no line: the root's rule file is above the grant", async () => {
    // Expected and stated in the PR: never name a file the session cannot read.
    grant.entitlement = "job";
    grant.basePath = "repos/demo/docs";
    const read = createWorkspaceReadFileTool(context);
    const result = payload(await read.execute("c", { workspaceId: "ws-1", basePath: "repos/demo/docs", path: "a.md" }));
    expect(result.content).toBe("doc\n");
    expect(result.repoRules).toBeUndefined();
  });

  it("a Memory-only grant with no basePath gets no line: its effective root is unknown here", async () => {
    grant.entitlement = "memory";
    const read = createWorkspaceReadFileTool(context);
    const result = payload(await read.execute("c", { workspaceId: "ws-1", path: "repos/demo/docs/a.md" }));
    expect(result.content).toBe("doc\n");
    expect(result.repoRules).toBeUndefined();
  });

  it("a grant scoped to a folder inside the repository names nothing outside it", async () => {
    grant.basePath = "repos/demo/docs";
    const read = createWorkspaceReadFileTool(context);
    const result = payload(await read.execute("c", { workspaceId: "ws-1", basePath: "repos/demo/docs", path: "a.md" }));
    expect(result.content).toBe("doc\n");
    expect(result.repoRules).toBeUndefined();
  });
});
