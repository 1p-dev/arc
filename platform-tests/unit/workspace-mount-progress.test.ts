import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceSyncAll: vi.fn(),
}));

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceMountActionHandlers } from "../../runtime/src/gateway/server-methods/workspace-mount-actions.js";

describe("workspace mount progress", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-mount-progress-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    mocks.fetch.mockReset();
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(async () => {
    closeDb();
    setDbPathForTests(null);
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  function progressHandler(): (request: any) => Promise<void> {
    // The runtime's own handler table since chunk 08 moved these three methods
    // out of the plugin; the cases below are unchanged.
    return workspaceMountActionHandlers["workspace.mount.progress"] as unknown as (
      request: any,
    ) => Promise<void>;
  }

  function seedRunningMount(connectionRefId: string | null): void {
    const db = getDb();
    const now = "2026-07-20T16:50:41.000Z";
    db.prepare(
      "INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("workspace-1", "workspace-1", "Workspace", "/workspace", now, now);
    db.prepare(
      `INSERT INTO workspace_remotes
       (id, remoteName, provider, connectionRefId, connectionProjectId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("remote-1", "drive", "gdrive", connectionRefId, "project-1", now);
    db.prepare(
      `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("mount-1", "workspace-1", "remote-1", "Player One", "Google Drive", "bisync", now);
    db.prepare(
      `INSERT INTO sync_operations
       (id, jobId, remoteId, mountId, direction, status, startedAt, rcloneJobId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("operation-1", "workspace-1", "remote-1", "mount-1", "bisync", "running", now, 42);
  }

  it("does not expose false zero counters for a configless Workspace Drive child", async () => {
    seedRunningMount("vault-item-1");
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ finished: false }), { status: 200 }));
    let response: { ok: boolean; payload: Record<string, unknown> } | undefined;

    await progressHandler()({
      params: { workspaceId: "workspace-1", mountId: "mount-1" },
      respond(ok: boolean, payload: Record<string, unknown>) {
        response = { ok, payload };
      },
    });

    expect(response).toEqual({
      ok: true,
      payload: {
        running: true,
        operationId: "operation-1",
        startedAt: "2026-07-20T16:50:41.000Z",
        liveStatsAvailable: false,
        stats: null,
      },
    });
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(String(mocks.fetch.mock.calls[0]?.[0])).toContain("/job/status");
  });

  it("keeps daemon progress counters for legacy rclone remotes", async () => {
    seedRunningMount(null);
    mocks.fetch.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.endsWith("/job/status")
        ? { finished: false }
        : { bytes: 12, transfers: 1, totalTransfers: 2 };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    let response: { ok: boolean; payload: Record<string, unknown> } | undefined;

    await progressHandler()({
      params: { workspaceId: "workspace-1", mountId: "mount-1" },
      respond(ok: boolean, payload: Record<string, unknown>) {
        response = { ok, payload };
      },
    });

    expect(response?.payload).toMatchObject({
      running: true,
      liveStatsAvailable: true,
      stats: { bytes: 12, transfers: 1, totalTransfers: 2 },
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch.mock.calls.map((call) => String(call[0]))).toEqual([
      "http://127.0.0.1:5572/job/status",
      "http://127.0.0.1:5572/core/stats",
    ]);
  });

  it("persists completion before telling an open page that the sync stopped", async () => {
    seedRunningMount("vault-item-1");
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({
      finished: true,
      success: true,
      output: { result: "Transferred: 35.29 MiB" },
    }), { status: 200 }));
    let response: { ok: boolean; payload: Record<string, unknown> } | undefined;

    await progressHandler()({
      params: { workspaceId: "workspace-1", mountId: "mount-1" },
      respond(ok: boolean, payload: Record<string, unknown>) {
        response = { ok, payload };
      },
    });

    expect(response).toEqual({ ok: true, payload: { running: false } });
    expect(
      getDb().prepare("SELECT status, completedAt FROM sync_operations WHERE id = ?").get("operation-1"),
    ).toMatchObject({ status: "done", completedAt: expect.any(String) });
  });

  it("closes an evicted job instead of leaving the page in a polling loop", async () => {
    seedRunningMount("vault-item-1");
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ error: "job not found" }), { status: 500 }));
    let response: { ok: boolean; payload: Record<string, unknown> } | undefined;

    await progressHandler()({
      params: { workspaceId: "workspace-1", mountId: "mount-1" },
      respond(ok: boolean, payload: Record<string, unknown>) {
        response = { ok, payload };
      },
    });

    expect(response).toEqual({ ok: true, payload: { running: false } });
    expect(
      getDb().prepare("SELECT status, error FROM sync_operations WHERE id = ?").get("operation-1"),
    ).toEqual({ status: "unknown", error: "rclone_job_reaped_outcome_unknown" });
  });
});
