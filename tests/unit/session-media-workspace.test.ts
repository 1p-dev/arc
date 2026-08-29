/**
 * Characterisation of the two workspace resolvers the media hooks and the
 * gateway's exec tool consult: where a session's project workspace is, and
 * which registered workspace a directory belongs to (plugin-migration chunk
 * 09). Real orchestration and easy stores, no doubles.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { getChatCatalogDb } from "easy/plugin-sdk/chat-catalog";
import { closeDb, getDb, setDbPathForTests } from "easy/plugin-sdk/easy-orchestration-db";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  setProjectDefaultWorkspace,
  setProjectLink,
} from "easy/plugin-sdk/projects";
import {
  resolveSessionProjectWorkspaceSync,
  resolveWorkspaceByLocalPathSync,
} from "../../plugin/src/session-media-workspace.js";
import { sessionIndexSetProjectIds } from "../../plugin/src/session-index.js";

let tmpDir: string;

function insertWorkspace(id: string, localPath: string, name = id): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?)`,
    )
    .run(id, id, name, localPath, "2026-05-01T00:00:00.000Z", "2026-05-01T00:00:00.000Z");
}

function insertSession(sessionKey: string): void {
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z')`,
    )
    .run(sessionKey, `sid-${sessionKey}`, DEFAULT_PROJECT_ID);
}

function projectWithWorkspace(workspaceId: string, localPath: string, name?: string) {
  insertWorkspace(workspaceId, localPath, name);
  const project = createProject({ name: `Project ${workspaceId}` });
  setProjectLink({ projectId: project.id, entityType: "workspace", entityId: workspaceId, access: "manage" });
  setProjectDefaultWorkspace(project.id, workspaceId);
  return project;
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-media-workspace-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

describe("resolveSessionProjectWorkspaceSync", () => {
  it("names the session's project default workspace by directory, id and name", () => {
    const workspaceDir = nodePath.join(tmpDir, "ws-alpha");
    const project = projectWithWorkspace("ws-alpha", workspaceDir, "Alpha");
    insertSession("agent:main:aa:in-alpha");
    sessionIndexSetProjectIds(["agent:main:aa:in-alpha"], project.id);

    expect(resolveSessionProjectWorkspaceSync("agent:main:aa:in-alpha")).toEqual({
      workspaceDir,
      workspaceId: "ws-alpha",
      workspaceName: "Alpha",
    });
  });

  it("falls back to the workspace id when the row has no name", () => {
    const workspaceDir = nodePath.join(tmpDir, "ws-unnamed");
    const project = projectWithWorkspace("ws-unnamed", workspaceDir, "");
    insertSession("agent:main:aa:unnamed");
    sessionIndexSetProjectIds(["agent:main:aa:unnamed"], project.id);
    expect(resolveSessionProjectWorkspaceSync("agent:main:aa:unnamed")).toEqual({
      workspaceDir,
      workspaceId: "ws-unnamed",
      workspaceName: "ws-unnamed",
    });
  });

  it("is null for a blank key, a session with no project, the default project and a missing workspace", () => {
    expect(resolveSessionProjectWorkspaceSync("")).toBeNull();
    expect(resolveSessionProjectWorkspaceSync("agent:main:aa:nowhere")).toBeNull();

    insertSession("agent:main:aa:default");
    expect(resolveSessionProjectWorkspaceSync("agent:main:aa:default")).toBeNull();

    const noWorkspace = createProject({ name: "No workspace" });
    insertSession("agent:main:aa:no-workspace");
    sessionIndexSetProjectIds(["agent:main:aa:no-workspace"], noWorkspace.id);
    expect(resolveSessionProjectWorkspaceSync("agent:main:aa:no-workspace")).toBeNull();

    const project = projectWithWorkspace("ws-vanishing", nodePath.join(tmpDir, "ws-vanishing"));
    insertSession("agent:main:aa:vanishing");
    sessionIndexSetProjectIds(["agent:main:aa:vanishing"], project.id);
    getDb().prepare("DELETE FROM workspaces WHERE id = 'ws-vanishing'").run();
    expect(resolveSessionProjectWorkspaceSync("agent:main:aa:vanishing")).toBeNull();
  });

  it("is null rather than throwing when the row's path is empty", () => {
    const project = projectWithWorkspace("ws-empty-path", "");
    insertSession("agent:main:aa:empty-path");
    sessionIndexSetProjectIds(["agent:main:aa:empty-path"], project.id);
    expect(resolveSessionProjectWorkspaceSync("agent:main:aa:empty-path")).toBeNull();
  });
});

describe("resolveWorkspaceByLocalPathSync", () => {
  it("finds the registered workspace for a directory or any of its subdirectories", () => {
    const root = nodePath.join(tmpDir, "ws-root");
    insertWorkspace("ws-root", root, "Root");
    expect(resolveWorkspaceByLocalPathSync(root)).toEqual({ workspaceId: "ws-root", workspaceName: "Root" });
    expect(resolveWorkspaceByLocalPathSync(nodePath.join(root, "deep", "er", "still"))).toEqual({
      workspaceId: "ws-root",
      workspaceName: "Root",
    });
    expect(resolveWorkspaceByLocalPathSync(nodePath.join(root, "..", "ws-root", "x"))).toEqual({
      workspaceId: "ws-root",
      workspaceName: "Root",
    });
  });

  it("prefers the nearest ancestor and falls back to the id for a nameless row", () => {
    const outer = nodePath.join(tmpDir, "outer");
    const inner = nodePath.join(outer, "inner");
    insertWorkspace("ws-outer", outer, "Outer");
    insertWorkspace("ws-inner", inner, "");
    expect(resolveWorkspaceByLocalPathSync(nodePath.join(inner, "file-dir"))).toEqual({
      workspaceId: "ws-inner",
      workspaceName: "ws-inner",
    });
    expect(resolveWorkspaceByLocalPathSync(nodePath.join(outer, "other"))).toEqual({
      workspaceId: "ws-outer",
      workspaceName: "Outer",
    });
  });

  it("is null for a blank directory and for a path outside every workspace", () => {
    expect(resolveWorkspaceByLocalPathSync("")).toBeNull();
    expect(resolveWorkspaceByLocalPathSync(nodePath.join(tmpDir, "nowhere", "at", "all"))).toBeNull();
  });
});
