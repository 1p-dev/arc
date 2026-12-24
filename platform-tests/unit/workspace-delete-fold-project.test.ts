import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceApplier } from "../../runtime/src/backup/apply-entities.js";
import type { ManifestEntity } from "../../runtime/src/backup/manifest.js";
import { FoldApiError } from "../../runtime/src/knowledge/fold-client.js";
import { foldDetach } from "../../runtime/src/knowledge/fold-manager.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  forgetAgentWorkspaces,
  workspaceCreate,
  workspaceDelete,
  workspaceGet,
} from "../../runtime/src/workspaces/manager.js";
import { createWorkspaceDeleteTool } from "../../runtime/src/workspaces/tools.js";

/**
 * Deleting a workspace deletes the Fold project it was bound to, and says so
 * when Fold did not. The workspace goes either way, and its folder stays.
 */

const fold = vi.hoisted(() => ({ deleteProject: vi.fn(), getProject: vi.fn(), listProjects: vi.fn() }));

vi.mock("../../runtime/src/knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-client.js")>()),
  isFoldConfigured: () => true,
  getFoldClient: async () => fold,
  getFoldBaseUrl: () => "http://fold.test.invalid:3030",
}));

// The access decision has its own tests; here the caller may manage the workspace.
vi.mock("../../runtime/src/workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/workspaces/access.js")>()),
  requireWorkspaceAccess: async (id: string) => ({ workspace: { id }, access: { use: true, manage: true } }),
}));

/** The folder and optional slug each project indexes, by project id, as Fold answers it. */
const roots = new Map<string, string>();
const slugs = new Map<string, string>();
const canonicalIds = new Map<string, string>();

let directory: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-delete-fold-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  fold.deleteProject.mockReset().mockResolvedValue(undefined);
  fold.getProject.mockReset().mockImplementation(async (id: string) => ({
    id: canonicalIds.get(id) ?? id,
    ...(slugs.has(id) ? { slug: slugs.get(id) } : {}),
    root_path: roots.get(id),
  }));
  fold.listProjects.mockReset().mockResolvedValue({ projects: [] });
  roots.clear();
  slugs.clear();
  canonicalIds.clear();
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

/** A workspace attached to a project over its own folder, or over `subdir` of it. */
async function boundWorkspace(name: string, foldProjectId: string, subdir: string | null = null) {
  const workspace = await workspaceCreate({ name });
  getOrchestrationDb()
    .prepare("UPDATE workspaces SET foldProjectId = ?, foldSubdir = ? WHERE id = ?")
    .run(foldProjectId, subdir, workspace.id);
  roots.set(foldProjectId, subdir ? join(workspace.localPath, subdir) : workspace.localPath);
  return workspace;
}

function bindingOf(id: string): unknown {
  const row = getOrchestrationDb().prepare("SELECT foldProjectId, foldSubdir FROM workspaces WHERE id = ?").get(id);
  return { ...(row as object) };
}

/** Imports one workspace as Import chosen items does: no hold, over what is here. */
async function importWorkspace(id: string, fields: Record<string, unknown>): Promise<void> {
  const stagingDir = join(directory, "staging");
  mkdirSync(join(stagingDir, "workspaces", id), { recursive: true });
  writeFileSync(
    join(stagingDir, "workspaces", id, "metadata.json"),
    JSON.stringify({
      id,
      slug: "imported",
      name: "Imported",
      agentId: null,
      kind: "workspace",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...fields,
    }),
  );
  const entity: ManifestEntity = {
    type: "workspace",
    id,
    name: "Imported",
    path: `workspaces/${id}/metadata.json`,
    sha256: "",
    bytes: 0,
    deps: [],
    partNumber: 1,
  };
  await workspaceApplier.apply(entity, { stagingDir, resolution: "overwrite", includeSecrets: true });
}

function parseToolText(result: unknown): Record<string, any> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text);
}

function confirmTokenOf(answer: Record<string, any>): string {
  const match = String(answer.message ?? "").match(/confirm:\s*"(confirm-[^"]+)"/);
  if (!match?.[1]) {
    throw new Error(`no confirm token in: ${JSON.stringify(answer)}`);
  }
  return match[1];
}

function seedHalfBoundSpace(slug: string, foldProjectSlug: string): void {
  const now = "2026-01-01T00:00:00.000Z";
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, access_json, fold_project, fold_project_id, created_at, updated_at)
       VALUES (?, ?, ?, '{"audience":"internal","owners":[],"agents":{}}', ?, NULL, ?, ?)`,
    )
    .run(slug, directory, join(directory, "elsewhere", slug), foldProjectSlug, now, now);
}

describe("deleting a workspace bound to a Fold project", () => {
  it("deletes the project, and leaves the folder on disk", async () => {
    const workspace = await boundWorkspace("Indexed", "project-indexed");

    expect(await workspaceDelete(workspace.id)).toEqual({
      deleted: true,
      id: workspace.id,
      foldProject: { outcome: "deleted" },
    });
    expect(fold.deleteProject.mock.calls).toEqual([["project-indexed"]]);
    expect(await workspaceGet(workspace.id)).toBeNull();
    expect(statSync(workspace.localPath).isDirectory()).toBe(true);
  });

  it("still deletes the workspace when Fold refuses, and the tool tells the agent", async () => {
    fold.deleteProject.mockRejectedValue(
      new FoldApiError({ status: 503, method: "DELETE", path: "/projects/project-down", message: "maintenance" }),
    );
    const workspace = await boundWorkspace("Fold down", "project-down");
    const tool = createWorkspaceDeleteTool({ sessionKey: "agent:main:main", runId: "run-down" });

    const first = parseToolText(await tool.execute("1", { workspaceId: workspace.id }));
    expect(first.error).toBe("confirm_required");
    const token = confirmTokenOf(first);

    const answer = parseToolText(
      await tool.execute("2", { workspaceId: workspace.id, confirm: token, reason: "operator asked to remove it" }),
    );
    expect(answer).toMatchObject({ deleted: true, id: workspace.id, foldProject: { outcome: "failed" } });
    expect(answer.foldProject.reason).toContain("503");
    expect(answer.message).toContain("Tell the operator");
    expect(await workspaceGet(workspace.id)).toBeNull();
  });

  it("keeps a project claimed by a half-bound Memory Space that stored only its slug", async () => {
    seedHalfBoundSpace("legacy-notes", "Shared-Slug");
    const deleted = await boundWorkspace("Deleted", "project-half-del");
    const detached = await boundWorkspace("Detached", "project-half-det");
    const agentWs = await boundWorkspace("Agent", "project-half-agent");
    getOrchestrationDb()
      .prepare("UPDATE workspaces SET agentId = ?, kind = 'agent' WHERE id = ?")
      .run("scout-half", agentWs.id);
    slugs.set("project-half-del", "shared-slug");
    slugs.set("project-half-det", "shared-slug");
    slugs.set("project-half-agent", "shared-slug");

    expect((await workspaceDelete(deleted.id)).foldProject).toEqual({
      outcome: "shared",
      reason: "kept: shared with memory-system:legacy-notes",
    });
    expect(await foldDetach(detached.id)).toMatchObject({
      detached: true,
      projectDeleted: false,
      reason: "kept: shared with memory-system:legacy-notes",
    });
    expect(forgetAgentWorkspaces("scout-half")).toEqual([agentWs.id]);
    await vi.waitFor(() => expect(fold.getProject).toHaveBeenCalledWith("project-half-agent"));
    expect(fold.deleteProject).not.toHaveBeenCalled();
  });

  it("keeps a project when Fold resolves a workspace binding to an id another workspace holds", async () => {
    const first = await boundWorkspace("First", "project-by-slug");
    await boundWorkspace("Second", "canonical-uuid-1");
    canonicalIds.set("project-by-slug", "canonical-uuid-1");

    expect((await workspaceDelete(first.id)).foldProject).toEqual({
      outcome: "shared",
      reason: "kept: shared with workspace:Second",
    });
    expect(fold.deleteProject).not.toHaveBeenCalled();
  });

  it("reads a project Fold no longer has as gone, not as a failure", async () => {
    fold.deleteProject.mockRejectedValue(
      new FoldApiError({ status: 404, method: "DELETE", path: "/projects/project-gone" }),
    );
    const workspace = await boundWorkspace("Already gone", "project-gone");

    expect((await workspaceDelete(workspace.id)).foldProject?.outcome).toBe("gone");
  });

  it("keeps a project another workspace is bound to", async () => {
    const workspace = await boundWorkspace("First", "project-shared");
    await boundWorkspace("Second", "project-shared");

    expect((await workspaceDelete(workspace.id)).foldProject).toEqual({
      outcome: "shared",
      reason: "kept: shared with workspace:Second",
    });
    expect(fold.deleteProject).not.toHaveBeenCalled();
  });

  it("deletes the project over the folder inside the workspace that it was attached with", async () => {
    const workspace = await boundWorkspace("Corpus", "project-corpus", "fold");

    expect((await workspaceDelete(workspace.id)).foldProject).toEqual({ outcome: "deleted" });
    expect(fold.deleteProject.mock.calls).toEqual([["project-corpus"]]);
  });

  it("keeps a project that indexes another folder, on a delete and on a detach", async () => {
    const deleted = await boundWorkspace("Deleted", "project-one");
    const detached = await boundWorkspace("Detached", "project-two");
    roots.set("project-one", join(directory, "elsewhere"));
    roots.set("project-two", join(detached.localPath, "fold"));

    expect((await workspaceDelete(deleted.id)).foldProject?.outcome).toBe("otherFolder");
    expect(await foldDetach(detached.id)).toMatchObject({ detached: true, projectDeleted: false });
    expect(fold.deleteProject).not.toHaveBeenCalled();
    expect(await workspaceGet(deleted.id)).toBeNull();
    expect(bindingOf(detached.id)).toEqual({ foldProjectId: null, foldSubdir: null });
  });

  it("answers in time when Fold does not", async () => {
    const workspace = await boundWorkspace("Slow", "project-slow");
    fold.deleteProject.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const pending = workspaceDelete(workspace.id);
    await vi.advanceTimersByTimeAsync(10_000);

    expect((await pending).foldProject).toMatchObject({
      outcome: "failed",
      reason: expect.stringContaining("timed out"),
    });
    expect(await workspaceGet(workspace.id)).toBeNull();
  });

  it("asks Fold nothing for a workspace with no project", async () => {
    const workspace = await workspaceCreate({ name: "Plain" });

    expect(await workspaceDelete(workspace.id)).toEqual({ deleted: true, id: workspace.id });
    expect(fold.deleteProject).not.toHaveBeenCalled();
  });

  it("removes the project of a deleted agent's workspace as well", async () => {
    const workspace = await boundWorkspace("Agent files", "project-agent");
    getOrchestrationDb()
      .prepare("UPDATE workspaces SET agentId = ?, kind = 'agent' WHERE id = ?")
      .run("scout", workspace.id);

    expect(forgetAgentWorkspaces("scout")).toEqual([workspace.id]);
    await vi.waitFor(() => expect(fold.deleteProject.mock.calls).toEqual([["project-agent"]]));
  });
});

describe("an import of chosen items and a workspace's Fold project", () => {
  it("adds a workspace with no binding, so its delete asks Fold nothing", async () => {
    await importWorkspace("ws-imported", { foldProjectId: "project-archived", foldSubdir: "fold" });

    expect(bindingOf("ws-imported")).toEqual({ foldProjectId: null, foldSubdir: null });
    expect(await workspaceDelete("ws-imported")).toEqual({ deleted: true, id: "ws-imported" });
    expect(fold.getProject).not.toHaveBeenCalled();
    expect(fold.deleteProject).not.toHaveBeenCalled();
  });

  it("leaves the binding of a workspace already here as it is", async () => {
    const workspace = await boundWorkspace("Here", "project-here", "fold");

    await importWorkspace(workspace.id, { name: "Renamed", foldProjectId: "project-archived", foldSubdir: null });

    expect((await workspaceGet(workspace.id))?.name).toBe("Renamed");
    expect(bindingOf(workspace.id)).toEqual({ foldProjectId: "project-here", foldSubdir: "fold" });
  });
});

describe("workspace_delete one-time confirm for a workspace's search index", () => {
  it("asks once before deleting an indexed workspace, requires a reason, and deletes after confirm", async () => {
    const workspace = await boundWorkspace("Indexed", "project-confirm");
    const tool = createWorkspaceDeleteTool({ sessionKey: "agent:main:main", runId: "run-1" });

    const first = parseToolText(await tool.execute("1", { workspaceId: workspace.id }));
    expect(first.error).toBe("confirm_required");
    expect(first.message).toContain("remove its search index");
    expect(first.message).toContain("files on disk will stay");
    expect(await workspaceGet(workspace.id)).not.toBeNull();
    expect(fold.deleteProject).not.toHaveBeenCalled();

    const token = confirmTokenOf(first);

    // Sending the token with no reason asks for a reason without deleting or spending the token.
    const noReason = parseToolText(await tool.execute("2", { workspaceId: workspace.id, confirm: token }));
    expect(noReason.error).toBe("confirm_reason_required");
    expect(await workspaceGet(workspace.id)).not.toBeNull();

    // Sending the same token with a reason deletes the workspace and its Fold project.
    const confirmed = parseToolText(
      await tool.execute("3", { workspaceId: workspace.id, confirm: token, reason: "cleanup after project ended" }),
    );
    expect(confirmed).toMatchObject({
      deleted: true,
      id: workspace.id,
      foldProject: { outcome: "deleted" },
    });
    expect(fold.deleteProject.mock.calls).toEqual([["project-confirm"]]);
    expect(await workspaceGet(workspace.id)).toBeNull();
    expect(statSync(workspace.localPath).isDirectory()).toBe(true);
  });

  it("refuses a token reused on another workspace or already spent", async () => {
    const firstWs = await boundWorkspace("First", "project-a");
    const secondWs = await boundWorkspace("Second", "project-b");
    const tool = createWorkspaceDeleteTool({ sessionKey: "agent:main:main", runId: "run-2" });

    const asked = parseToolText(await tool.execute("1", { workspaceId: firstWs.id }));
    const token = confirmTokenOf(asked);

    // Wrong workspaceId spends and refuses the token.
    const wrongTarget = parseToolText(
      await tool.execute("2", { workspaceId: secondWs.id, confirm: token, reason: "wrong target" }),
    );
    expect(wrongTarget.error).toBe("confirm_required");
    expect(await workspaceGet(secondWs.id)).not.toBeNull();

    // Reusing the already-spent token on the first workspace is refused too.
    const spent = parseToolText(await tool.execute("3", { workspaceId: firstWs.id, confirm: token, reason: "reused" }));
    expect(spent.error).toBe("confirm_required");
    expect(await workspaceGet(firstWs.id)).not.toBeNull();
    expect(fold.deleteProject).not.toHaveBeenCalled();
  });

  it("asks no confirm for an unindexed workspace or one whose index is shared", async () => {
    const plain = await workspaceCreate({ name: "Plain" });
    const shared = await boundWorkspace("Shared One", "project-shared-tool");
    await boundWorkspace("Shared Two", "project-shared-tool");
    const tool = createWorkspaceDeleteTool({ sessionKey: "agent:main:main", runId: "run-3" });

    expect(parseToolText(await tool.execute("1", { workspaceId: plain.id }))).toMatchObject({
      deleted: true,
      id: plain.id,
    });
    expect(parseToolText(await tool.execute("2", { workspaceId: shared.id }))).toMatchObject({
      deleted: true,
      id: shared.id,
      foldProject: { outcome: "shared" },
    });
    expect(fold.deleteProject).not.toHaveBeenCalled();
  });
});
