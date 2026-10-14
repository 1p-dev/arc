import { mkdtemp, rm } from "node:fs/promises";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceMountList } from "../../runtime/src/workspaces/manager.js";
import { MOUNT_LISTING_WALK } from "../../runtime/src/workspaces/mounts.js";
import { resetRcloneChildStateForTests } from "../../runtime/src/workspaces/rclone-child.js";
import {
  isRcloneMemoryWaitError,
  mountListingMark,
  setRcloneMemoryReaderForTests,
  workspaceSyncMount,
} from "../../runtime/src/workspaces/sync.js";

/**
 * The child path end to end, with a fake rclone standing in for the binary.
 *
 * Three things have to be true of a pass the gateway runs itself, and none of
 * them is visible from the pure rules: the operation row must settle exactly as
 * the daemon's did (so every surface reading it stays honest), a run killed at
 * the memory ceiling must leave the mount pinned to the folder-by-folder walk,
 * and a pass postponed for lack of memory must not become a row at all -- a
 * pass that never started is not a failed pass, and six "failures" used to be
 * enough to pause a healthy mount (#417).
 */

const NOW = "2026-09-13T10:00:00.000Z";
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

let root: string;
let argvFile: string;
const originalEnv = { ...process.env };

function writeFakeRclone(name: string, body: string): string {
  const file = path.join(root, name);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.ARGV_FILE, JSON.stringify(process.argv.slice(2)));\n${body}\n`,
    { mode: 0o755 },
  );
  return file;
}

function seedMount(mountId: string, listing: string | null): void {
  getDb()
    .prepare(
      `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt, listing)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(mountId, "ws-1", "remote-1", "Knowledge", "knowledge", "bisync", null, NOW, listing);
}

function syncParams(mountId: string, listing: string | null) {
  return {
    workspaceId: "ws-1",
    localBasePath: path.join(root, "workspace"),
    remoteId: "remote-1",
    mountId,
    remotePath: "Knowledge",
    localSubPath: "knowledge",
    direction: "bisync" as const,
    listing,
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "player-one-rclone-child-"));
  argvFile = path.join(root, "argv.json");
  setDbPathForTests(path.join(root, "orchestration.db"));
  const db = getDb();
  db.prepare(
    "INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("ws-1", "ws-1", "Workspace", path.join(root, "workspace"), NOW, NOW);
  db.prepare(
    `INSERT INTO workspace_remotes (id, remoteName, provider, createdAt) VALUES (?, ?, ?, ?)`,
  ).run("remote-1", "drive", "gdrive", NOW);

  process.env.WORKSPACE_SYNC_RCLONE_MODE = "child";
  process.env.WORKSPACE_SYNC_RCLONE_HOME = path.join(root, "rclone");
  process.env.WORKSPACE_SYNC_RCLONE_SAMPLE_MS = "50";
  process.env.ARGV_FILE = argvFile;
});

afterEach(async () => {
  setRcloneMemoryReaderForTests(null);
  resetRcloneChildStateForTests();
  process.env = { ...originalEnv };
  closeDb();
  setDbPathForTests(null);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe.skipIf(process.platform !== "linux")("rclone child passes", () => {
  it("settles a successful pass exactly as the daemon path did", async () => {
    process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone(
      "rclone-ok",
      `process.stderr.write(JSON.stringify({ level: "info", msg: "stats", stats: { bytes: 2048, transfers: 1 } }) + "\\n");`,
    );
    seedMount("mount-1", null);

    const { operationId } = await workspaceSyncMount(syncParams("mount-1", null));

    const row = getDb().prepare("SELECT * FROM sync_operations WHERE id = ?").get(operationId) as Record<
      string,
      unknown
    >;
    expect(row.status).toBe("done");
    expect(row.runner).toBe("child");
    expect(row.bytesTransferred).toBe(2048);
    expect(row.completedAt).toBeTruthy();
    // A successful pass is what establishes a baseline, on either engine (#467).
    const baseline = getDb().prepare("SELECT * FROM sync_baselines WHERE mountId = ?").get("mount-1");
    expect(baseline).toBeTruthy();

    const argv = JSON.parse(fs.readFileSync(argvFile, "utf8")) as string[];
    expect(argv[0]).toBe("bisync");
    expect(argv).toContain("--fast-list");
    expect(argv).toContain("--use-mmap");
    expect(argv).toContain("--use-json-log");
  }, 30_000);

  it("marks the mount for the walk when a listing is killed at the ceiling, and the next pass obeys the mark", async () => {
    // A 1 MB ceiling: any real process is over it on its first sample, which is
    // how a 512 MB ceiling meets a whole-Drive listing, only sooner.
    process.env.WORKSPACE_SYNC_RCLONE_CEILING_MB = "1";
    process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone("rclone-hang", `setInterval(() => {}, 1000);`);
    seedMount("mount-1", null);

    const { operationId } = await workspaceSyncMount(syncParams("mount-1", null));

    const row = getDb().prepare("SELECT status, error FROM sync_operations WHERE id = ?").get(operationId) as {
      status: string;
      error: string;
    };
    expect(row.status).toBe("failed");
    expect(row.error).toContain("rclone_memory_ceiling_exceeded");
    // The mark is on the mount, not on the pass: it is a property of this cloud
    // folder's size and it governs every later pass.
    expect(mountListingMark("mount-1")).toBe(MOUNT_LISTING_WALK);
    const [mount] = await workspaceMountList("ws-1");
    expect(mount.listing).toBe(MOUNT_LISTING_WALK);
    expect(mount.lastSync?.errorKind).toBe("memory_ceiling");

    // The retry runs without the recursive listing.
    delete process.env.WORKSPACE_SYNC_RCLONE_CEILING_MB;
    process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone("rclone-ok2", "");
    await workspaceSyncMount(syncParams("mount-1", MOUNT_LISTING_WALK));
    const argv = JSON.parse(fs.readFileSync(argvFile, "utf8")) as string[];
    expect(argv.some((arg) => arg.startsWith("--fast-list"))).toBe(false);
  }, 30_000);

  it("never marks a mount for a folder that is not its own", async () => {
    process.env.WORKSPACE_SYNC_RCLONE_CEILING_MB = "1";
    process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone("rclone-hang2", `setInterval(() => {}, 1000);`);
    seedMount("mount-1", null);
    seedMount("mount-2", null);

    await workspaceSyncMount(syncParams("mount-1", null));

    expect(mountListingMark("mount-1")).toBe(MOUNT_LISTING_WALK);
    expect(mountListingMark("mount-2")).toBeNull();
  }, 30_000);

  it("postpones rather than starts a pass the container has no room for", async () => {
    process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone("rclone-unused", "");
    seedMount("mount-1", null);
    setRcloneMemoryReaderForTests(() => ({ limitBytes: 2 * GIB, currentBytes: 2 * GIB - 100 * MIB }));

    await expect(workspaceSyncMount(syncParams("mount-1", null))).rejects.toSatisfy(isRcloneMemoryWaitError);

    // No row: a pass that never started is not a pass, and the mount's history
    // must not carry it as a failure.
    const rows = getDb().prepare("SELECT COUNT(*) AS count FROM sync_operations").get() as { count: number };
    expect(rows.count).toBe(0);
    // The wait itself is visible, with the numbers.
    const [mount] = await workspaceMountList("ws-1");
    expect(mount.waitingForMemory?.message).toContain("640 MB");
    expect(mount.waitingForMemory?.availableBytes).toBe(100 * MIB);
    // And the fake rclone was never run.
    expect(fs.existsSync(argvFile)).toBe(false);
  }, 30_000);

  it("clears the wait once the container has room again", async () => {
    process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone("rclone-ok3", "");
    seedMount("mount-1", null);
    setRcloneMemoryReaderForTests(() => ({ limitBytes: 2 * GIB, currentBytes: 2 * GIB - 100 * MIB }));
    await expect(workspaceSyncMount(syncParams("mount-1", null))).rejects.toSatisfy(isRcloneMemoryWaitError);

    setRcloneMemoryReaderForTests(() => ({ limitBytes: 2 * GIB, currentBytes: 512 * MIB }));
    await workspaceSyncMount(syncParams("mount-1", null));

    const [mount] = await workspaceMountList("ws-1");
    expect(mount.waitingForMemory).toBeUndefined();
    expect(mount.lastSync?.status).toBe("done");
  }, 30_000);
});
