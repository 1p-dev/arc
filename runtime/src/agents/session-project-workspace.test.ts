import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { resolveWorkspaceByPath, resolveWorkspaceFolder } from "./session-project-workspace.js";

/**
 * A directory named by the registered workspace it is in. `resolveWorkspaceByPath` says where a write went;
 * `resolveWorkspaceFolder` also says where inside the workspace the directory is, so the chat settings modal can
 * offer the files a pinned path relative to that directory can name (agents/pins/pins-operator-view.ts).
 */

let root = "";

function insertWorkspace(id: string, localPath: string): void {
  fs.mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?)`,
    )
    .run(id, id, `Workspace ${id}`, localPath, "2026-11-13T00:00:00.000Z", "2026-11-13T00:00:00.000Z");
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workspace-folder-")));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  insertWorkspace("ws-agent", path.join(root, "workspaces", "agent"));
  insertWorkspace("ws-nested", path.join(root, "workspaces", "agent", "projects", "nested"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("resolveWorkspaceFolder", () => {
  it("a workspace's own root is that workspace at the empty path", () => {
    expect(resolveWorkspaceFolder(path.join(root, "workspaces", "agent"))).toEqual({
      workspaceId: "ws-agent",
      path: "",
    });
  });

  it("a folder inside a workspace is that workspace at the folder's path, written with /", () => {
    expect(resolveWorkspaceFolder(path.join(root, "workspaces", "agent", "teams", "writer"))).toEqual({
      workspaceId: "ws-agent",
      path: "teams/writer",
    });
  });

  it("the nearest registered workspace wins over one further up", () => {
    expect(resolveWorkspaceFolder(path.join(root, "workspaces", "agent", "projects", "nested", "docs"))).toEqual({
      workspaceId: "ws-nested",
      path: "docs",
    });
  });

  it("a folder no registered workspace holds, or none, is null", () => {
    expect(resolveWorkspaceFolder(path.join(root, "elsewhere"))).toBeNull();
    expect(resolveWorkspaceFolder(undefined)).toBeNull();
  });

  it("names the same workspace resolveWorkspaceByPath does", () => {
    const dir = path.join(root, "workspaces", "agent", "teams");
    expect(resolveWorkspaceByPath(dir)).toEqual({
      workspaceId: "ws-agent",
      workspaceName: "Workspace ws-agent",
      agentId: null,
    });
    expect(resolveWorkspaceFolder(dir)?.workspaceId).toBe("ws-agent");
  });
});
