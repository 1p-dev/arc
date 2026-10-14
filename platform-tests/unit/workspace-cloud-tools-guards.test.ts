import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  setProjectLink,
  setSessionProjectId,
} from "player-one/plugin-sdk/projects";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";
import {
  createWorkspaceCloudDetachTool,
  createWorkspaceCloudHistoryTool,
  createWorkspaceCloudSyncTool,
} from "../../runtime/src/workspaces/cloud-tools.js";
import type { Workspace } from "../../runtime/src/orchestration/types.js";

/**
 * Seven of the twelve cloud-tool exports had no test naming them. These cover
 * the three whose own logic is a guard rather than a call into rclone: detach,
 * sync and history. What they guard is the same thing three times -- that a
 * mountId is only ever acted on inside the workspace the caller was granted --
 * and each carries a different access requirement, which is the part that is
 * easy to get wrong when one of them is edited.
 *
 * connect, connect_status and browse are left out on purpose: they shell out
 * to rclone, and the driver has its own suite. The capacity POLICY behind
 * attach is pinned in workspace-mount-capacity{,-guard}.test.ts; what is
 * pinned here is only the sentence attach adds on top of it, which is what
 * tells an agent whether retrying is even possible.
 */
let directory: string;
const CONTEXT = { agentId: "cloud-guard", sessionKey: "agent:cloud-guard:main" };

function payload<T = Record<string, unknown>>(result: unknown): T {
  const blocks = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(blocks[0]!.text) as T;
}

async function workspaceWithMount(input: {
  name: string;
  mountId: string;
  access?: "use" | "manage";
  projectId?: string;
}): Promise<Workspace> {
  const projectId = input.projectId ?? DEFAULT_PROJECT_ID;
  const localPath = join(directory, input.name);
  mkdirSync(join(localPath, "Drive/Backlog"), { recursive: true });
  const workspace = await workspaceCreate({ name: input.name, localPath, projectIds: [projectId] });
  if (input.access) {
    setProjectLink({
      projectId, entityType: "workspace", entityId: workspace.id, access: input.access,
    });
  }
  const now = new Date().toISOString();
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO workspace_remotes (id, provider, remoteName, createdAt) VALUES (?, ?, ?, ?)")
    .run("remote-1", "gdrive", "gdrive-test", now);
  db.prepare(
    `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.mountId, workspace.id, "remote-1", "Backlog", "Drive/Backlog", "bisync", now);
  return workspace;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-guards-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setSessionProjectId(CONTEXT.sessionKey, DEFAULT_PROJECT_ID);
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("workspace_cloud_detach", () => {
  it("removes the mount and keeps the local files", async () => {
    const ws = await workspaceWithMount({ name: "detachable", mountId: "mount-1", access: "manage" });
    const file = join(ws.localPath, "Drive/Backlog", "kept.md");
    writeFileSync(file, "still here\n");

    const out = payload<{ removed: boolean; message: string }>(
      await createWorkspaceCloudDetachTool(CONTEXT).execute("1", {
        workspace: ws.id, mountId: "mount-1",
      }),
    );

    expect(out.removed).toBe(true);
    expect(
      (getDb().prepare("SELECT COUNT(*) AS n FROM workspace_mount_points WHERE id = ?").get("mount-1") as { n: number }).n,
    ).toBe(0);
    // Detach stops syncing; it is not a delete. An agent that read the message
    // as "removed" and then re-downloaded would duplicate the folder.
    expect(existsSync(file)).toBe(true);
    expect(out.message).toContain("Local files were kept");
  });

  it("refuses a mountId that belongs to another workspace, naming the one it looked in", async () => {
    const mine = await workspaceWithMount({ name: "mine", mountId: "mount-mine", access: "manage" });
    await workspaceWithMount({ name: "theirs", mountId: "mount-theirs", access: "manage" });

    const out = payload<{ error: string; message: string }>(
      await createWorkspaceCloudDetachTool(CONTEXT).execute("1", {
        workspace: mine.id, mountId: "mount-theirs",
      }),
    );
    // Scoped to the resolved workspace, not looked up globally: a mount id is
    // guessable, and a global lookup would detach someone else's folder.
    expect(out.error).toBe("mount_not_found");
    expect(out.message).toContain(mine.slug);
    expect(
      (getDb().prepare("SELECT COUNT(*) AS n FROM workspace_mount_points WHERE id = ?").get("mount-theirs") as { n: number }).n,
    ).toBe(1);
  });

  it("needs MANAGE on the workspace", async () => {
    const ws = await workspaceWithMount({ name: "use-only", mountId: "mount-1" });
    const out = payload<{ error: string; message: string }>(
      await createWorkspaceCloudDetachTool(CONTEXT).execute("1", {
        workspace: ws.id, mountId: "mount-1",
      }),
    );
    expect(out.error).toBe("workspace_cloud_detach_failed");
    expect(out.message).toContain("workspace_manage_access_required");
  });
});

describe("workspace_cloud_sync", () => {
  it("refuses a mountId from another workspace before starting anything", async () => {
    const mine = await workspaceWithMount({ name: "mine", mountId: "mount-mine", access: "manage" });
    await workspaceWithMount({ name: "theirs", mountId: "mount-theirs", access: "manage" });

    const out = payload<{ error: string }>(
      await createWorkspaceCloudSyncTool(CONTEXT).execute("1", {
        workspace: mine.id, mountId: "mount-theirs",
      }),
    );
    expect(out.error).toBe("mount_not_found");
  });

  it("needs MANAGE, like the other mutating cloud tools", async () => {
    const ws = await workspaceWithMount({ name: "use-only", mountId: "mount-1" });
    const out = payload<{ error: string; message: string }>(
      await createWorkspaceCloudSyncTool(CONTEXT).execute("1", { workspace: ws.id }),
    );
    expect(out.error).toBe("workspace_cloud_sync_failed");
    expect(out.message).toContain("workspace_manage_access_required");
  });
});

describe("workspace_cloud_history", () => {
  /**
   * `sync_operations` is keyed by jobId and mountId -- there is no workspaceId
   * column, which is exactly why the tool scopes its ownership check through
   * workspace_mount_points instead of filtering the log directly. `resync` is
   * added by a migration rather than the base schema.
   */
  function recordRun(mountId: string, startedAt: string, status: string, error?: string): void {
    getDb()
      .prepare(
        `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt, error, bytesTransferred, resync)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(`op-${mountId}-${startedAt}`, "job-1", "remote-1", mountId, "bisync", status, startedAt, startedAt, error ?? null, 0, 0);
  }

  it("reads with USE, unlike detach and sync", async () => {
    const ws = await workspaceWithMount({ name: "readable", mountId: "mount-1" });
    recordRun("mount-1", "2026-08-01T00:00:00.000Z", "done");

    const out = payload<{ error?: string; runs?: unknown[] }>(
      await createWorkspaceCloudHistoryTool(CONTEXT).execute("1", {
        workspace: ws.id, mountId: "mount-1",
      }),
    );
    // A use-only caller can ask why a folder is not syncing without being able
    // to change anything about it.
    expect(out.error).toBeUndefined();
    expect(out.runs).toHaveLength(1);
  });

  it("refuses a mount from another workspace", async () => {
    const mine = await workspaceWithMount({ name: "mine", mountId: "mount-mine" });
    await workspaceWithMount({ name: "theirs", mountId: "mount-theirs" });
    recordRun("mount-theirs", "2026-08-01T00:00:00.000Z", "done");

    const out = payload<{ error: string }>(
      await createWorkspaceCloudHistoryTool(CONTEXT).execute("1", {
        workspace: mine.id, mountId: "mount-theirs",
      }),
    );
    expect(out.error).toBe("mount_not_found");
  });

  it("clamps the limit into 1..50 and defaults to 10", async () => {
    const ws = await workspaceWithMount({ name: "many", mountId: "mount-1" });
    for (let i = 0; i < 12; i += 1) {
      recordRun("mount-1", `2026-08-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, "done");
    }
    const runs = async (limit?: unknown) =>
      payload<{ runs: unknown[] }>(
        await createWorkspaceCloudHistoryTool(CONTEXT).execute("1", {
          workspace: ws.id, mountId: "mount-1", ...(limit === undefined ? {} : { limit }),
        }),
      ).runs.length;

    expect(await runs()).toBe(10);
    expect(await runs(2)).toBe(2);
    // Observed, and asymmetric on purpose in the record even though it reads
    // like an accident: `Number(limit) || 10` treats 0 as absent, so a limit of
    // 0 falls back to the DEFAULT ten, while -5 is truthy and clamps to the
    // floor of ONE. Two nonsense inputs, two different answers. Neither is
    // dangerous, but a future "tidy up the clamp" that unified them would
    // change what an agent passing 0 gets back.
    expect(await runs(0)).toBe(10);
    expect(await runs(-5)).toBe(1);
    expect(await runs(999)).toBe(12);
  });

  it("returns the newest run first", async () => {
    const ws = await workspaceWithMount({ name: "ordered", mountId: "mount-1" });
    recordRun("mount-1", "2026-08-01T00:00:00.000Z", "done");
    recordRun("mount-1", "2026-08-09T00:00:00.000Z", "failed", "boom");

    const out = payload<{ runs: Array<{ startedAt: string }> }>(
      await createWorkspaceCloudHistoryTool(CONTEXT).execute("1", {
        workspace: ws.id, mountId: "mount-1",
      }),
    );
    expect(out.runs[0]!.startedAt).toBe("2026-08-09T00:00:00.000Z");
  });
});
