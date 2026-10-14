import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closePlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  setProjectLink,
  setSessionProjectId,
} from "player-one/plugin-sdk/projects";
import type { WorkspaceCallerContext } from "../../runtime/src/workspaces/access.js";
import {
  createWorkspaceCloudMkdirTool,
  createWorkspaceCloudStatusTool,
} from "../../runtime/src/workspaces/cloud-tools.js";
import { createWorkspaceWriteFileTool } from "../../runtime/src/workspaces/tools.js";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";
import type { Workspace } from "../../runtime/src/orchestration/types.js";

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
  // These cases drive the rc daemon path through a fetch stub. The runner
  // mode is probed at the first sync, which the mount creation below fires
  // before the stub is installed; unpinned, the probe meets a closed port,
  // answers "child", and mkdir then wants a real rclone binary.
  vi.stubEnv("WORKSPACE_SYNC_RCLONE_MODE", "daemon");
  directory = mkdtempSync(join(tmpdir(), "cloud-warning-wiring-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function payload<T = Record<string, unknown>>(result: { content: Array<{ text: string }> }): T {
  return JSON.parse(result.content[0]!.text) as T;
}

async function workspaceWithMount(input: {
  name: string;
  localSubPath: string;
  direction: "push" | "pull" | "bisync";
  projectId?: string;
}): Promise<Workspace> {
  const projectId = input.projectId ?? DEFAULT_PROJECT_ID;
  const localPath = join(directory, input.name);
  mkdirSync(localPath, { recursive: true });
  const workspace = await workspaceCreate({
    name: input.name,
    localPath,
    projectIds: [projectId],
  });
  setProjectLink({
    projectId,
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

  it("workspace_cloud_status points at the misplaced copy when there is one", async () => {
    // The Zendesk 2307 shape end to end: mount folder empty, an identically
    // named folder full of files inside a job. The status call must say where
    // they are, not merely that the folder is empty.
    const workspace = await workspaceWithMount({
      name: "shadowed-mount",
      localSubPath: "Google Drive/Backlog",
      direction: "push",
    });
    const shadow = join(workspace.localPath, "jobs/2026/Aug/pipeline/Google Drive/Backlog");
    mkdirSync(shadow, { recursive: true });
    writeFileSync(join(shadow, "clip.mp4"), "x");

    const result = payload<{ mounts: Array<Record<string, unknown>> }>(
      await createWorkspaceCloudStatusTool(CONTEXT).execute("call", { workspace: workspace.id }),
    );

    expect(String(result.mounts[0]!.warning)).toContain(shadow);
    expect(String(result.mounts[0]!.warning)).toContain("1 file");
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

  it("workspace_write_file REFUSES a write that shadows the mount, and writes nothing", async () => {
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

    expect(result.error).toBe("cloud_sync_folder_shadowed");
    expect(String(result.message)).toContain("is a cloud-synced folder");
    expect(String(result.message)).toContain(
      join(workspace.localPath, "jobs/probe/Google Drive/Backlog/hello.txt"),
    );
    // Refusing means refusing: no stray file, and no parent tree created for it.
    expect(existsSync(join(workspace.localPath, "jobs/probe/Google Drive"))).toBe(false);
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

    expect(result.error).toBeUndefined();
    expect(result.message).toBe("File written: notes/summary.md");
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

    expect(result.error).toBeUndefined();
    expect(result.message).toBe("File written: Google Drive/Backlog/hello.txt");
  });

  it("resolves the caller's own workspace when none is named and the default is out of reach", async () => {
    // A caller inside a Project cannot reach the global default workspace.
    // Falling back to it turned "which workspace?" into a bare
    // workspace_not_found_or_inaccessible, which read as the cloud tools being
    // broken. Verified live on mai before the fix.
    const project = createProject({ name: "Cloud project" });
    const context: WorkspaceCallerContext = {
      agentId: "project-agent",
      sessionKey: "agent:project-agent:cloud",
    };
    setSessionProjectId(context.sessionKey!, project.id);
    const workspace = await workspaceWithMount({
      name: "project-only",
      localSubPath: "Dropbox/Assets",
      direction: "push",
      projectId: project.id,
    });

    const result = payload<{ workspace?: { id: string }; error?: string }>(
      await createWorkspaceCloudStatusTool(context).execute("call", {}),
    );

    expect(result.error).toBeUndefined();
    expect(result.workspace?.id).toBe(workspace.id);
  });

  it("workspace_cloud_mkdir creates a cloud folder for any provider", async () => {
    // An agent could create local folders but not remote ones, so attaching a
    // pull or bisync mount to a folder that did not exist yet had no clean path.
    await workspaceWithMount({
      name: "mkdir-host",
      localSubPath: "Dropbox/Assets",
      direction: "bisync",
    });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const result = payload<Record<string, unknown>>(
      await createWorkspaceCloudMkdirTool(CONTEXT).execute("call", {
        remoteId: "remote-1",
        path: "/Clients/Acme/",
      }),
    );

    expect(result.error).toBeUndefined();
    expect(result.path).toBe("Clients/Acme");
    const mkdir = calls.find((call) => call.url.endsWith("/operations/mkdir"));
    expect(mkdir?.body).toMatchObject({ remote: "Clients/Acme" });
  });

  it("workspace_cloud_mkdir refuses an empty path instead of touching the drive root", async () => {
    await workspaceWithMount({
      name: "mkdir-guard",
      localSubPath: "Dropbox/Assets",
      direction: "bisync",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const result = payload<Record<string, unknown>>(
      await createWorkspaceCloudMkdirTool(CONTEXT).execute("call", {
        remoteId: "remote-1",
        path: "  /  ",
      }),
    );

    expect(result.error).toBe("invalid_params");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
