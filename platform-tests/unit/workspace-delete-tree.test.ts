import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createProject, setProjectLink, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import type { Workspace } from "../../runtime/src/orchestration/types.js";
import {
  deleteWorkspaceTree,
  getWorkspaceProtection,
  isProtectedPath,
  protectedPathsWithin,
} from "../../runtime/src/workspaces/files.js";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";
import { createWorkspaceDeleteFileTool } from "../../runtime/src/workspaces/tools.js";

/**
 * An agent has to be able to delete a directory tree it created.
 *
 * The full shakedown of tenant-1a2b3c4e (2026-09-04, finding F5) could not finish
 * its own sweep: `workspace_delete_file` deletes single files, while the
 * operator RPC `workspace.files.delete` has always been recursive, so a 1.2 MB
 * flow source tree and three job output directories were left behind for the
 * operator to remove by hand.
 *
 * The recursive form is guarded at least as tightly as the RPC -- structural
 * files, containment, symlinks, never the root -- plus the guard a recursive
 * delete needs and a single-file delete never did: a protected entry INSIDE the
 * tree stops the whole delete.
 */

let directory: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-delete-tree-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

function payload<T = Record<string, unknown>>(result: unknown): T {
  const blocks = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(blocks[0]!.text) as T;
}

async function projectWorkspace(name: string): Promise<{ workspace: Workspace; context: Record<string, string> }> {
  const project = createProject({ name: `${name} project` });
  const localPath = join(directory, name);
  mkdirSync(localPath, { recursive: true });
  const workspace = await workspaceCreate({ name, localPath, projectIds: [project.id] });
  setProjectLink({ projectId: project.id, entityType: "workspace", entityId: workspace.id, access: "manage" });
  setSessionProjectId("agent:probe:current", project.id);
  return { workspace, context: { agentId: "probe", sessionKey: "agent:probe:current" } };
}

async function agentWorkspace(name: string): Promise<{ workspace: Workspace; context: Record<string, string> }> {
  const localPath = join(directory, name);
  mkdirSync(localPath, { recursive: true });
  const workspace = await workspaceCreate({ name, localPath, agentId: "probe" });
  return { workspace, context: { agentId: "probe", sessionKey: "agent:probe:current" } };
}

/** The shape a shakedown probe leaves behind: a flow tree with nested content. */
function writeProbeTree(root: string, relative: string): string {
  const dir = join(root, ...relative.split("/"));
  mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
  mkdirSync(join(dir, "backups"), { recursive: true });
  writeFileSync(join(dir, "FLOW.md"), "# Flow\n");
  writeFileSync(join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  writeFileSync(join(dir, "backups", "FLOW.2026-09-04.md"), "# Flow\n");
  return dir;
}

describe("a tree the agent created comes out in one call", () => {
  it("deletes the directory and everything inside it", async () => {
    const { workspace, context } = await projectWorkspace("sweep");
    const tree = writeProbeTree(workspace.localPath, "flows/shakedown-e2e");
    expect(existsSync(join(tree, "node_modules", "left-pad", "index.js"))).toBe(true);

    const result = payload<{ status?: string; deleted: boolean; path: string; entries: number; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "flows/shakedown-e2e",
        recursive: true,
        confirm: "flows/shakedown-e2e",
      }),
    );

    expect(result.deleted).toBe(true);
    expect(result.path).toBe("flows/shakedown-e2e");
    expect(result.entries).toBe(3);
    expect(existsSync(tree)).toBe(false);
    // The parent stays: this removed a tree, not the workspace.
    expect(existsSync(join(workspace.localPath, "flows"))).toBe(true);
  });

  it("refuses without the confirm echo, and the tree is still there", async () => {
    const { workspace, context } = await projectWorkspace("unconfirmed");
    const tree = writeProbeTree(workspace.localPath, "flows/probe");

    const missing = payload<{ error: string; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "flows/probe",
        recursive: true,
      }),
    );
    const wrong = payload<{ error: string }>(
      await createWorkspaceDeleteFileTool(context).execute("2", {
        workspaceId: workspace.id,
        path: "flows/probe",
        recursive: true,
        confirm: "flows/other",
      }),
    );

    expect(missing.error).toBe("workspace_delete_confirm_required");
    expect(missing.message).toContain('confirm: "flows/probe"');
    expect(wrong.error).toBe("workspace_delete_confirm_required");
    expect(existsSync(join(tree, "FLOW.md"))).toBe(true);
  });

  it("names the call that works when a directory is handed to the single-file form", async () => {
    const { workspace, context } = await projectWorkspace("hint");
    writeProbeTree(workspace.localPath, "flows/hint");

    const refused = payload<{ error: string; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "flows/hint",
      }),
    );

    expect(refused.error).toBe("workspace_delete_file_failed");
    expect(refused.message).toContain("recursive: true");
    expect(refused.message).toContain('confirm: "flows/hint"');
    expect(existsSync(join(workspace.localPath, "flows", "hint"))).toBe(true);
  });

  it("refuses recursive on a regular file and says which form to use", async () => {
    const { workspace, context } = await projectWorkspace("plain");
    writeFileSync(join(workspace.localPath, "note.md"), "hello");

    const refused = payload<{ error: string; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "note.md",
        recursive: true,
        confirm: "note.md",
      }),
    );

    expect(refused.message).toContain("not a directory");
    expect(existsSync(join(workspace.localPath, "note.md"))).toBe(true);
  });
});

describe("the recursive form never leaves the workspace", () => {
  it("refuses a path outside it, while the same call inside it works", async () => {
    const { workspace, context } = await projectWorkspace("contained");
    const outside = join(directory, "outside-the-workspace");
    mkdirSync(join(outside, "keep"), { recursive: true });
    writeFileSync(join(outside, "keep", "evidence.txt"), "still here\n");
    writeProbeTree(workspace.localPath, "inside");

    const refused = payload<{ error: string; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "../outside-the-workspace",
        recursive: true,
        confirm: "../outside-the-workspace",
      }),
    );
    // Control: the tool CAN delete when the path is inside, so the refusal above
    // is the containment guard and not a broken fixture.
    const allowed = payload<{ deleted: boolean }>(
      await createWorkspaceDeleteFileTool(context).execute("2", {
        workspaceId: workspace.id,
        path: "inside",
        recursive: true,
        confirm: "inside",
      }),
    );

    expect(refused.error).toBe("workspace_delete_file_failed");
    expect(existsSync(join(outside, "keep", "evidence.txt"))).toBe(true);
    expect(allowed.deleted).toBe(true);
    expect(existsSync(join(workspace.localPath, "inside"))).toBe(false);
  });

  it("refuses the workspace root itself", async () => {
    const { workspace, context } = await projectWorkspace("root");
    writeProbeTree(workspace.localPath, "flows/keep");

    const refused = payload<{ error: string; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: ".",
        recursive: true,
        confirm: ".",
      }),
    );

    expect(refused.error).toBe("workspace_delete_file_failed");
    expect(refused.message).toContain("root");
    expect(existsSync(workspace.localPath)).toBe(true);
    expect(existsSync(join(workspace.localPath, "flows", "keep", "FLOW.md"))).toBe(true);
  });

  it("refuses a symlinked directory rather than following it", async () => {
    const { workspace, context } = await projectWorkspace("symlink");
    const outside = join(directory, "symlink-target");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "evidence.txt"), "still here\n");
    symlinkSync(outside, join(workspace.localPath, "linked"), "dir");

    const refused = payload<{ error: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "linked",
        recursive: true,
        confirm: "linked",
      }),
    );

    expect(refused.error).toBe("workspace_delete_file_failed");
    expect(existsSync(join(outside, "evidence.txt"))).toBe(true);
  });
});

describe("structural files survive a tree delete", () => {
  it("refuses a tree whose deletion would take a protected entry with it", () => {
    // Every entry in both protection lists is top-level today, so the only tree
    // that contains one is the workspace root -- refused before the question is
    // asked. The guard is pinned here against the list it would be asked about
    // if an entry were ever nested.
    const nested = { protectedPaths: ["notes/engram"], protectedExact: [], immutablePaths: ["notes/engram"] };
    expect(protectedPathsWithin(nested, "notes")).toEqual(["notes/engram"]);
    expect(protectedPathsWithin(nested, "notes/engram/inbox")).toEqual([]);
    expect(isProtectedPath(nested, "notes")).toBe(false);
  });

  it("refuses the protected entry itself", async () => {
    const { workspace, context } = await agentWorkspace("agent-engram");
    mkdirSync(join(workspace.localPath, "engram", "inbox"), { recursive: true });
    writeFileSync(join(workspace.localPath, "engram", "inbox", "note.md"), "# note\n");

    const refused = payload<{ error: string; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "engram",
        recursive: true,
        confirm: "engram",
      }),
    );

    expect(refused.message).toContain("protected");
    expect(existsSync(join(workspace.localPath, "engram", "inbox", "note.md"))).toBe(true);
  });

  it("refuses the root of a protected workspace as the root, not as a protection failure", async () => {
    const { workspace, context } = await agentWorkspace("agent-root");
    mkdirSync(join(workspace.localPath, "engram"), { recursive: true });
    writeFileSync(join(workspace.localPath, "AGENTS.md"), "# agents\n");

    const refused = payload<{ error: string; message: string }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: ".",
        recursive: true,
        confirm: ".",
      }),
    );

    expect(refused.message).toContain("root");
    expect(existsSync(join(workspace.localPath, "AGENTS.md"))).toBe(true);
  });

  it("still deletes an ordinary tree in the same protected workspace", async () => {
    // The control for the two refusals above: protection refuses those paths,
    // not every path in an agent workspace.
    const { workspace, context } = await agentWorkspace("agent-ordinary");
    writeProbeTree(workspace.localPath, "scratch/run-1");

    const result = payload<{ deleted: boolean }>(
      await createWorkspaceDeleteFileTool(context).execute("1", {
        workspaceId: workspace.id,
        path: "scratch/run-1",
        recursive: true,
        confirm: "scratch/run-1",
      }),
    );

    expect(result.deleted).toBe(true);
    expect(existsSync(join(workspace.localPath, "scratch", "run-1"))).toBe(false);
  });
});

describe("the protection question a recursive delete has to ask", () => {
  type ProtectionInput = Parameters<typeof getWorkspaceProtection>[0];
  function workspaceLike(overrides: Partial<ProtectionInput>): ProtectionInput {
    return {
      id: "workspace-id",
      slug: "workspace-slug",
      name: "Workspace",
      localPath: "/nowhere",
      isDefault: false,
      isManual: false,
      isPinned: false,
      createdAt: "2026-09-04T00:00:00.000Z",
      updatedAt: "2026-09-04T00:00:00.000Z",
      ...overrides,
    };
  }
  const agentProtection = getWorkspaceProtection(workspaceLike({ agentId: "probe", kind: "agent" }));
  const defaultProtection = getWorkspaceProtection(workspaceLike({ isDefault: true }));
  const noProtection = getWorkspaceProtection(workspaceLike({}));

  it("finds protected entries under a tree, in both protection modes", () => {
    expect(protectedPathsWithin(agentProtection, "notes")).toEqual([]);
    expect(protectedPathsWithin(agentProtection, ".")).toContain("engram");
    expect(protectedPathsWithin(defaultProtection, ".")).toEqual(["AGENTS.md", "engram", "jobs"]);
    expect(protectedPathsWithin(defaultProtection, "jobs")).toEqual(["jobs"]);
    expect(protectedPathsWithin(defaultProtection, "jobs/2026")).toEqual([]);
  });

  it("normalises the way the entry check does, in both directions", () => {
    expect(protectedPathsWithin(agentProtection, ".")).toContain("AGENTS.md");
    expect(protectedPathsWithin(agentProtection, "./")).toContain("AGENTS.md");
    expect(protectedPathsWithin(defaultProtection, "/jobs/")).toEqual(["jobs"]);
    // The shared normaliser widened the entry check by these forms too. It can
    // only turn a refusal on: "engram/" and "./engram" were unprotected before.
    expect(isProtectedPath(agentProtection, "engram/")).toBe(true);
    expect(isProtectedPath(agentProtection, "./engram/inbox/note.md")).toBe(true); // identity-scan-ok: synthetic protected path test
    expect(isProtectedPath(agentProtection, "engramme.md")).toBe(false);
    expect(isProtectedPath(agentProtection, ".")).toBe(false);
  });

  // Was "answers nothing for a workspace with no protection". After the 0.3.198
  // shakedown there is no such workspace: the structural entries belong to every
  // kind, and an ordinary named workspace carries those and nothing else.
  it("answers the structural entries for an ordinary named workspace", () => {
    expect(protectedPathsWithin(noProtection, ".")).toEqual(["AGENTS.md", "engram"]);
    expect(protectedPathsWithin(noProtection, "notes")).toEqual([]);
  });
});

describe("the files layer under the tool", () => {
  it("removes a tree and reports its top-level entry count", async () => {
    const root = join(directory, "raw");
    mkdirSync(join(root, "tree", "a", "deep"), { recursive: true });
    writeFileSync(join(root, "tree", "a", "deep", "file.txt"), "x");
    writeFileSync(join(root, "tree", "b.txt"), "x");

    const result = await deleteWorkspaceTree({ provider: "local", uri: root }, "tree");

    expect(result).toEqual({ path: "tree", entries: 2 });
    expect(existsSync(join(root, "tree"))).toBe(false);
    expect(existsSync(root)).toBe(true);
  });

  it("refuses the root and a path that does not exist", async () => {
    const root = join(directory, "raw-guards");
    mkdirSync(root, { recursive: true });

    await expect(deleteWorkspaceTree({ provider: "local", uri: root }, ".")).rejects.toThrow(
      /workspace_directory_root_forbidden/,
    );
    await expect(deleteWorkspaceTree({ provider: "local", uri: root }, "missing")).rejects.toThrow();
    expect(existsSync(root)).toBe(true);
  });
});
