import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  buildRcloneTransferRequest,
  refreshSyncOperation,
} from "../../runtime/src/workspaces/sync.js";

/**
 * Guards the two ways a cloud sync can lie about what it did.
 *
 * Reporting: rclone's `core/command` returns job-level `success: true` even
 * when the command itself failed, putting the failure in `output.error`. If the
 * reconciliation ever trusts the job flag alone, every failed sync on a
 * connection-backed remote reports "Synced OK" (Zendesk 2307 / issue #360).
 *
 * Direction: a push sends the local folder to the remote. `push` runs rclone
 * `sync`, which makes the destination match the source, so an inverted mapping
 * does not merely fail -- it deletes the far side.
 */
describe("workspace sync completion", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-sync-completion-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeDb();
    await rm(root, { recursive: true, force: true });
  });

  function insertRunningOperation(rcloneJobId: number, id = "op-1"): string {
    getDb()
      .prepare(
        `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt, rcloneJobId)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, "workspace-1", "remote-1", "mount-1", "push", "running", "2026-08-15T12:00:00.000Z", rcloneJobId);
    return id;
  }

  /** Answer job/status with `status`, and core/stats with an empty group. */
  function mockRcloneJobStatus(status: Record<string, unknown>): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/stats")) {
        return new Response(JSON.stringify({ lastError: "" }), { status: 200 });
      }
      return new Response(JSON.stringify(status), { status: 200 });
    });
  }

  it("fails a core/command sync whose command failed under a successful job", async () => {
    // Exactly what rclone returns for a failed `core/command` run: the job
    // succeeded in starting and finishing, the command inside it did not.
    const id = insertRunningOperation(42_223);
    mockRcloneJobStatus({
      finished: true,
      success: true,
      error: "",
      output: {
        error: true,
        result: "ERROR : error reading source root directory: directory not found\n",
      },
    });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("failed");
    expect(operation?.error).toContain("directory not found");
  });

  it("completes a clean core/command sync", async () => {
    const id = insertRunningOperation(42_218);
    mockRcloneJobStatus({
      finished: true,
      success: true,
      error: "",
      output: { error: false, result: "" },
    });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("done");
    expect(operation?.error ?? null).toBeNull();
  });

  it("fails a job the daemon itself reports as failed, and keeps the reason", async () => {
    const id = insertRunningOperation(42_215);
    mockRcloneJobStatus({
      finished: true,
      success: false,
      error: 'didn\'t find section in config file ("gdrive-global-02fffd71")',
      output: {},
    });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("failed");
    expect(operation?.error).toContain("didn't find section in config file");
  });

  it("leaves an unfinished job running", async () => {
    const id = insertRunningOperation(42_300);
    mockRcloneJobStatus({ finished: false, success: false, output: {} });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("running");
    expect(operation?.completedAt ?? null).toBeNull();
  });

  it("records the transferred byte count when rclone reports one", async () => {
    const id = insertRunningOperation(42_400);
    mockRcloneJobStatus({
      finished: true,
      success: true,
      error: "",
      output: { transferred: { bytes: 2_048 } },
    });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("done");
    expect(operation?.bytesTransferred).toBe(2_048);
  });

  it("takes the byte count from the job's stats group when the output carries none", async () => {
    // A core/command run reports only {error, result}: without the stats
    // fallback every connection-backed sync records NULL bytes, so the UI
    // cannot tell a real transfer from one that moved nothing.
    const id = insertRunningOperation(42_600);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/stats")) {
        return new Response(JSON.stringify({ bytes: 4_096, transfers: 2 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ finished: true, success: true, error: "", output: { error: false, result: "" } }),
        { status: 200 },
      );
    });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("done");
    expect(operation?.bytesTransferred).toBe(4_096);
  });

  it("treats a zero from the stats group as unknown, not as nothing transferred", async () => {
    // Verified live: a bisync that really did copy two files to Drive still
    // reported 0 in its stats group. Recording that zero told an agent the
    // transfer had failed when it had succeeded, so a zero from this source
    // must stay unknown. Emptiness is claimed by checking the folder instead.
    const id = insertRunningOperation(42_602);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/stats")) {
        return new Response(JSON.stringify({ bytes: 0, transfers: 0 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ finished: true, success: true, error: "", output: { error: false, result: "" } }),
        { status: 200 },
      );
    });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("done");
    expect(operation?.bytesTransferred ?? null).toBeNull();
  });

  it("still completes when the stats group has already expired", async () => {
    const id = insertRunningOperation(42_601);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/stats")) {
        return new Response(JSON.stringify({ error: "group not found" }), { status: 500 });
      }
      return new Response(
        JSON.stringify({ finished: true, success: true, error: "", output: { error: false, result: "" } }),
        { status: 200 },
      );
    });

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("done");
    expect(operation?.bytesTransferred ?? null).toBeNull();
  });

  it("records a reaped rclone job as unknown, never as failed", async () => {
    // rclone's rc registry only expires FINISHED jobs (measured on 1.72.1),
    // so "job not found" means the transfer ended and the poll asked too late
    // -- typically after a runtime restart. Recording it as "failed" showed
    // operators failures that never happened and fed the scheduling failure
    // circuit until it paused healthy mounts (#417).
    const id = insertRunningOperation(42_500);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ error: "job not found" }), { status: 500 }),
    );

    const operation = await refreshSyncOperation({ operationId: id });

    expect(operation?.status).toBe("unknown");
    expect(operation?.error).toBe("rclone_job_reaped_outcome_unknown");
  });

  describe("transfer direction", () => {
    it("pushes the local folder to the remote, not the reverse", () => {
      const request = buildRcloneTransferRequest({
        direction: "push",
        localPath: "/workspace/Google Drive/Backlog",
        remotePath: "gdrive:Backlog",
        memoryOnlyConfig: false,
      });

      expect(request.endpoint).toBe("sync/sync");
      expect(request.payload).toMatchObject({
        srcFs: "/workspace/Google Drive/Backlog",
        dstFs: "gdrive:Backlog",
      });
    });

    it("pulls the remote folder into the local one", () => {
      const request = buildRcloneTransferRequest({
        direction: "pull",
        localPath: "/workspace/Google Drive/Backlog",
        remotePath: "gdrive:Backlog",
        memoryOnlyConfig: false,
      });

      expect(request.payload).toMatchObject({
        srcFs: "gdrive:Backlog",
        dstFs: "/workspace/Google Drive/Backlog",
      });
    });

    it("keeps the same orientation on the memory-only command lane", () => {
      const push = buildRcloneTransferRequest({
        direction: "push",
        localPath: "/workspace/Backlog",
        remotePath: ":drive,scope='drive':Backlog",
        memoryOnlyConfig: true,
      });
      const pull = buildRcloneTransferRequest({
        direction: "pull",
        localPath: "/workspace/Backlog",
        remotePath: ":drive,scope='drive':Backlog",
        memoryOnlyConfig: true,
      });

      expect(push.endpoint).toBe("core/command");
      expect(push.payload.command).toBe("sync");
      // Source then destination, as positional rclone arguments.
      expect((push.payload.arg as string[]).slice(-2)).toEqual([
        "/workspace/Backlog",
        ":drive,scope='drive':Backlog",
      ]);
      expect((pull.payload.arg as string[]).slice(-2)).toEqual([
        ":drive,scope='drive':Backlog",
        "/workspace/Backlog",
      ]);
    });
  });
});
