import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  closeEasyDb,
  setEasyDbPathForTests,
} from "../../easyclaw/src/easy-db/database.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import { DEFAULT_PROJECT_ID, setProjectLink } from "../../plugin/src/projects.js";
import type { WorkspaceCallerContext } from "../../plugin/src/workspace-access.js";
import { createWorkspaceCloudStatusTool } from "../../plugin/src/tools/workspace-cloud-tools.js";
import { createWorkspaceWriteFileTool } from "../../plugin/src/tools/workspace-files.js";
import { workspaceCreate } from "../../plugin/src/tools/workspace-manager.js";
import type { Workspace } from "../../plugin/src/types.js";

/**
 * The helpers behind these warnings have their own unit tests. This file covers
 * the wiring instead: that the tools actually call them and put the result
 * where an agent will read it. Without this, a refactor can drop the field and
 * every other test still passes -- which is how the Zendesk 2307 blind spot
 * existed in the first place.
 */
let directory: string;
const CONTEXT: WorkspaceCallerContext = {
  agentId: "cloud-warning-test",
  sessionKey: "agent:cloud-warning-test:main",
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-warning-wiring-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function payload<T = Record<string, unknown>>(result: { content: Array<{ text: string }> }): T {
  return JSON.parse(result.content[0]!.text) as T;
}

async function workspaceWithMount(input: {
  name: string;
  localSubPath: string;
  direction: "push" | "pull" | "bisync";
}): Promise<Workspace> {
  const localPath = join(directory, input.name);
  mkdirSync(localPath, { recursive: true });
  const workspace = await workspaceCreate({
    name: input.name,
    localPath,
    projectIds: [DEFAULT_PROJECT_ID],
  });
  setProjectLink({
    projectId: DEFAULT_PROJECT_ID,
    entityType: "workspace",
    entityId: workspace.id,
    access: "manage",
  });
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO workspace_remotes (id, provider, remoteName, createdAt)
       VALUES (?, ?, ?, ?)`,
    )
    .run("remote-1", "gdrive", "gdrive-test", now);
  getDb()
    .prepare(
      `INSERT INTO workspace_mount_points
         (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("mount-1", workspace.id, "remote-1", "Backlog", input.localSubPath, input.direction, now);
  mkdirSync(join(localPath, input.localSubPath), { recursive: true });
  return workspace;
}

describe("cloud sync warning wiring", () => {
  it("workspace_cloud_status reports the absolute path and warns on an empty push mount", async () => {
    const workspace = await workspaceWithMount({
      name: "empty-push",
      localSubPath: "Google Drive/Backlog",
      direction: "push",
    });

    const result = payload<{ mounts: Array<Record<string, unknown>> }>(
      await createWorkspaceCloudStatusTool(CONTEXT).execute("call", { workspace: workspace.id }),
    );

    const mount = result.mounts[0]!;
    expect(mount.workspacePath).toBe(join(workspace.localPath, "Google Drive/Backlog"));
    expect(String(mount.warning)).toContain("Nothing was uploaded");
    expect(String(mount.warning)).toContain(join(workspace.localPath, "Google Drive/Backlog"));
  });

  it("workspace_cloud_status stays quiet once the folder holds a file", async () => {
    const workspace = await workspaceWithMount({
      name: "filled-push",
      localSubPath: "Google Drive/Backlog",
      direction: "push",
    });
    writeFileSync(join(workspace.localPath, "Google Drive/Backlog", "clip.mp4"), "x");

    const result = payload<{ mounts: Array<Record<string, unknown>> }>(
      await createWorkspaceCloudStatusTool(CONTEXT).execute("call", { workspace: workspace.id }),
    );

    expect(result.mounts[0]!.warning).toBeUndefined();
    expect(result.mounts[0]!.workspacePath).toBeDefined();
  });

  it("workspace_cloud_status stays quiet for an empty pull mount", async () => {
    const workspace = await workspaceWithMount({
      name: "empty-pull",
      localSubPath: "Google Drive/Inbox",
      direction: "pull",
    });

    const result = payload<{ mounts: Array<Record<string, unknown>> }>(
      await createWorkspaceCloudStatusTool(CONTEXT).execute("call", { workspace: workspace.id }),
    );

    expect(result.mounts[0]!.warning).toBeUndefined();
  });

  it("workspace_write_file returns cloudSyncNote when the write shadows the mount", async () => {
    const workspace = await workspaceWithMount({
      name: "shadow-write",
      localSubPath: "Google Drive/Backlog",
      direction: "push",
    });
    mkdirSync(join(workspace.localPath, "jobs", "probe"), { recursive: true });

    const result = payload<Record<string, unknown>>(
      await createWorkspaceWriteFileTool(CONTEXT).execute("call", {
        workspaceId: workspace.id,
        basePath: "jobs/probe",
        path: "Google Drive/Backlog/hello.txt",
        content: "hi",
      }),
    );

    expect(result.message).toBe("File written: Google Drive/Backlog/hello.txt");
    expect(String(result.cloudSyncNote)).toContain("is a cloud-synced folder");
    expect(String(result.cloudSyncNote)).toContain(
      join(workspace.localPath, "jobs/probe/Google Drive/Backlog/hello.txt"),
    );
  });

  it("workspace_write_file leaves an ordinary job write alone", async () => {
    const workspace = await workspaceWithMount({
      name: "ordinary-write",
      localSubPath: "Google Drive/Backlog",
      direction: "push",
    });
    mkdirSync(join(workspace.localPath, "jobs", "probe"), { recursive: true });

    const result = payload<Record<string, unknown>>(
      await createWorkspaceWriteFileTool(CONTEXT).execute("call", {
        workspaceId: workspace.id,
        basePath: "jobs/probe",
        path: "notes/summary.md",
        content: "hi",
      }),
    );

    expect(result.cloudSyncNote).toBeUndefined();
  });

  it("workspace_write_file leaves a write into the mount itself alone", async () => {
    const workspace = await workspaceWithMount({
      name: "into-mount",
      localSubPath: "Google Drive/Backlog",
      direction: "push",
    });

    const result = payload<Record<string, unknown>>(
      await createWorkspaceWriteFileTool(CONTEXT).execute("call", {
        workspaceId: workspace.id,
        path: "Google Drive/Backlog/hello.txt",
        content: "hi",
      }),
    );

    expect(result.cloudSyncNote).toBeUndefined();
  });
});
