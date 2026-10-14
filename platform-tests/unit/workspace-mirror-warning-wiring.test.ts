import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceMountList } from "../../runtime/src/workspaces/manager.js";
import { workspaceSyncMount } from "../../runtime/src/workspaces/sync.js";

// #492, the wiring half: the mount list is what every surface reads (the UI
// panel, the workspace.mount.* RPCs and the agent's workspace_cloud_status), so
// the fact that a pass re-baselined -- and therefore deleted nothing -- has to
// reach it from the operation row. Before this, `sync_operations` had no such
// column and a folder that had been additive for weeks looked like a folder
// syncing successfully.

let root: string;
const NOW = "2026-08-22T10:00:00.000Z";

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "player-one-mirror-warning-"));
  setDbPathForTests(path.join(root, "orchestration.db"));
  const db = getDb();
  db.prepare(
    "INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("ws-1", "ws-1", "Workspace", "/workspace", NOW, NOW);
  db.prepare(
    `INSERT INTO workspace_remotes (id, remoteName, provider, connectionRefId, connectionProjectId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("remote-1", "drive", "gdrive", null, "project-1", NOW);
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeDb();
  setDbPathForTests(null);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

function seedMount(mountId: string, direction: "bisync" | "pull"): void {
  getDb().prepare(
    `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(mountId, "ws-1", "remote-1", "Knowledge", "knowledge", direction, null, NOW);
}

let seq = 0;
function seedPass(mountId: string, status: string, resync: boolean): void {
  seq += 1;
  getDb().prepare(
    `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt, resync)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `op-${seq}`,
    "ws-1",
    "remote-1",
    mountId,
    "bisync",
    status,
    `2026-08-2${Math.min(seq, 9)}T09:00:00.000Z`,
    status === "running" ? null : `2026-08-2${Math.min(seq, 9)}T09:05:00.000Z`,
    resync ? 1 : 0,
  );
}

describe("mount list carries what a pass could do (#492)", () => {
  it("reports the last pass as a re-baseline, so a successful sync is not read as a full two-way sync", async () => {
    seedMount("mount-1", "bisync");
    seedPass("mount-1", "done", true);

    const [mount] = await workspaceMountList("ws-1");
    expect(mount.lastSync).toMatchObject({ status: "done", resync: true });
  });

  it("raises the stale-mirror warning for a two-way folder that has never baselined", async () => {
    // The live shape: every pass ends `unknown` (the job was reaped before its
    // outcome could be read), so the next pass re-baselines again, for ever.
    seedMount("mount-1", "bisync");
    seedPass("mount-1", "unknown", true);
    seedPass("mount-1", "unknown", true);
    seedPass("mount-1", "unknown", true);

    const [mount] = await workspaceMountList("ws-1");
    expect(mount.mirrorWarning).toMatchObject({ kind: "never_baselined", resyncPasses: 3 });
    expect(mount.mirrorWarning?.message).toContain("deletes nothing");
  });

  it("clears the warning once an ordinary two-way pass has succeeded", async () => {
    seedMount("mount-1", "bisync");
    seedPass("mount-1", "unknown", true);
    seedPass("mount-1", "unknown", true);
    seedPass("mount-1", "done", false);

    const [mount] = await workspaceMountList("ws-1");
    expect(mount.mirrorWarning).toBeUndefined();
    expect(mount.lastSync).toMatchObject({ status: "done", resync: false });
  });

  it("says nothing for a one-way folder, where there is no two-way deletion to lose", async () => {
    seedMount("mount-2", "pull");
    seedPass("mount-2", "unknown", true);
    seedPass("mount-2", "unknown", true);

    const [mount] = await workspaceMountList("ws-1");
    expect(mount.mirrorWarning).toBeUndefined();
  });

  it("records on the operation row that the pass it just submitted was a re-baseline", async () => {
    // The write half, and the input the defect came in by: a bisync submitted
    // with resync -- which is what `runMount` does for a mount that has never
    // recorded a successful sync -- must leave that fact ON THE ROW. Without it
    // nothing downstream can tell an additive pass from a full two-way sync,
    // which is how a folder stayed additive for weeks with every pass green.
    seedMount("mount-3", "bisync");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ jobid: 42 }), { status: 200, headers: { "content-type": "application/json" } }),
    );

    const { operationId } = await workspaceSyncMount({
      workspaceId: "ws-1",
      localBasePath: "/workspace",
      remoteId: "remote-1",
      mountId: "mount-3",
      remotePath: "Knowledge",
      localSubPath: "knowledge",
      direction: "bisync",
      resync: true,
    });

    const row = getDb()
      .prepare("SELECT direction, status, resync FROM sync_operations WHERE id = ?")
      .get(operationId) as Record<string, unknown>;
    expect(row).toMatchObject({ direction: "bisync", status: "running", resync: 1 });

    const ordinary = await workspaceSyncMount({
      workspaceId: "ws-1",
      localBasePath: "/workspace",
      remoteId: "remote-1",
      mountId: "mount-3",
      remotePath: "Knowledge",
      localSubPath: "knowledge",
      direction: "bisync",
    });
    const ordinaryRow = getDb()
      .prepare("SELECT resync FROM sync_operations WHERE id = ?")
      .get(ordinary.operationId) as Record<string, unknown>;
    expect(ordinaryRow.resync).toBe(0);
  });
});
