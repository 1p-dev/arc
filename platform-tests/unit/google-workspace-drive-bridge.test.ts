import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveConnectionRemoteFs } from "../../runtime/src/workspaces/cloud-drive-bridge.js";
import { buildCloudDriveSetupSessionKey } from "../../runtime/src/workspaces/cloud-drive-setup.js";
import {
  configureWorkspaceConnectionRuntime,
  resetWorkspaceConnectionRuntimeForTests,
} from "../../runtime/src/workspaces/connection-runtime-store.js";
import { buildRcloneGoogleDriveConnection } from "../../runtime/src/workspaces/google-workspace-drive.js";
import { redactRcloneSecrets } from "../../runtime/src/workspaces/rclone-redaction.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceSyncAll } from "../../runtime/src/workspaces/manager.js";
import {
  buildRcloneTransferRequest,
  resetWorkspaceRemoteSizeCacheForTests,
  workspaceConnectionRemoteConnect,
  workspaceRemoteListDir,
  workspaceRemoteMkdir,
  workspaceRemoteSize,
  workspaceRemotesDisconnect,
  workspaceRemotesList,
} from "../../runtime/src/workspaces/sync.js";

const DRIVE_USER_EMAIL = "drive-user@example.test"; // pii-ok -- reserved placeholder domain

/** A runtime double with only the Drive credentials path, which is all a Google Drive remote reads. */
function configureDriveRuntime(runtime: { googleWorkspaceDriveCredentials: unknown }): void {
  configureWorkspaceConnectionRuntime(runtime as never);
}

describe("Google Workspace Drive rclone bridge", () => {
  let root: string;

  beforeEach(async () => {
    resetWorkspaceConnectionRuntimeForTests();
    resetWorkspaceRemoteSizeCacheForTests();
    root = await mkdtemp(path.join(tmpdir(), "player-one-google-drive-bridge-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
  });

  afterEach(async () => {
    resetWorkspaceConnectionRuntimeForTests();
    resetWorkspaceRemoteSizeCacheForTests();
    closeDb();
    setDbPathForTests(null);
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  it("uses one stable opaque setup chat per project", () => {
    const first = buildCloudDriveSetupSessionKey("gdrive", "project-a");
    expect(first).toBe(buildCloudDriveSetupSessionKey("gdrive", "project-a"));
    expect(first).not.toBe(buildCloudDriveSetupSessionKey("gdrive", "project-b"));
    expect(first).toMatch(/^agent:main:aa:[a-f0-9-]{36}$/u);
    expect(first).not.toContain("project-a");
  });

  it("quotes connection values and keeps credentials in a memory-only rclone command", () => {
    const connection = buildRcloneGoogleDriveConnection({
      clientId: "client,one", // secret-scan-ok: fixture
      clientSecret: "secret'one", // secret-scan-ok: fixture
      refreshToken: "refresh:one", // secret-scan-ok: fixture
      accessToken: "access-one", // secret-scan-ok: fixture
      accessTokenExpiresAt: Date.parse("2026-07-20T12:00:00.000Z"),
    });

    expect(connection).toContain(":drive,");
    expect(connection).toContain("scope='drive'");
    expect(connection).toContain("client_id='client,one'");
    expect(connection).toContain("client_secret='secret''one'");
    expect(connection).toContain("refresh:one"); // secret-scan-ok: fixture assertion
    expect(connection.endsWith(":")).toBe(true);

    const request = buildRcloneTransferRequest({
      direction: "bisync",
      localPath: "/workspace",
      remotePath: `${connection}Folder A`,
      resync: true,
      memoryOnlyConfig: true,
    });
    expect(request.endpoint).toBe("core/command");
    expect(request.payload).toMatchObject({
      _async: true,
      command: "bisync",
      arg: [
        "--transfers=2",
        "--checkers=4",
        "--list-cutoff=10000",
        "--fast-list",
        "--create-empty-src-dirs",
        "--force",
        "--resync",
        "--config=",
        "--low-level-retries=0",
        "--exclude=.git/**",
        "--exclude=.git/",
        "--exclude=.git",
        "--exclude=/captures/**",
        "--exclude=/.prompt-capture.json",
        "/workspace",
        `${connection}Folder A`,
      ],
    });

    const safeError = redactRcloneSecrets(
      `Failed to create file system for ${connection}Folder A`,
      [],
    );
    expect(safeError).toContain("<google-drive-connection>:Folder A");
    expect(safeError).not.toContain("refresh:one"); // secret-scan-ok: fixture assertion

    const daemonRequest = buildRcloneTransferRequest({
      direction: "bisync",
      localPath: "/workspace",
      remotePath: "drive:Folder A",
      memoryOnlyConfig: false,
    });
    expect(daemonRequest.payload._config).toMatchObject({
      Transfers: 2,
      Checkers: 4,
      ListCutoff: 10_000,
    });
  });

  it("resolves a Vault-backed remote for each operation without creating rclone config", async () => {
    const credentials = vi.fn(async () => ({
      connectionId: "vault-item-1",
      accountEmail: DRIVE_USER_EMAIL,
      clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
      clientSecret: "client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-token", // secret-scan-ok: fixture
      accessToken: "access-token", // secret-scan-ok: fixture
      accessTokenExpiresAt: Date.now() + 3_600_000,
    }));
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: credentials, // secret-scan-ok -- mock function binding
    });

    const resolved = await resolveConnectionRemoteFs(
      {
        id: "remote-1",
        remoteName: "gdrive-global-logical",
        provider: "gdrive",
        connectionRefId: "vault-item-1",
        connectionProjectId: "project-a",
        createdAt: "2026-07-20T00:00:00.000Z",
      },
      "Folder A",
    );

    expect(credentials).toHaveBeenCalledWith({
      connectionId: "vault-item-1",
      caller: {
        sessionKey: buildCloudDriveSetupSessionKey("gdrive", "project-a"),
        agentId: "main",
        projectId: "project-a",
      },
    });
    expect(resolved.fs).toMatch(/^:drive,.*:Folder A$/u);
    expect(resolved.redactions).toHaveLength(1);
    expect(resolved.redactions[0]).toContain("access-token"); // secret-scan-ok: fixture assertion
    expect(resolved.memoryOnlyConfig).toBe(true);
  });

  it("measures a Vault-backed folder with a memory-only rclone command", async () => {
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: async () => ({
        connectionId: "vault-item-1",
        accountEmail: DRIVE_USER_EMAIL,
        clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        accessToken: "access-token", // secret-scan-ok: fixture
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
    });
    const remote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    let request: Record<string, unknown> | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      request = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({
        error: false,
        result: JSON.stringify({ count: 14, bytes: 1_234_567, sizeless: 2 }),
      }), { status: 200 });
    });

    await expect(workspaceRemoteSize({
      remoteId: remote.id,
      path: "Folder A",
      projectId: "project-a",
    })).resolves.toEqual({ bytes: 1_234_567, files: 14, sizelessFiles: 2 });
    expect(request).toMatchObject({
      command: "size",
      arg: [
        "--json",
        "--log-level=OFF",
        "--config=",
        "--low-level-retries=0",
        expect.stringMatching(/^:drive,/u),
      ],
    });
  });

  it("keeps the gateway runtime when a hook-only plugin context registers later", async () => {
    const gatewayCredentials = vi.fn(async () => ({ // secret-scan-ok -- mock function
      connectionId: "vault-item-1",
      accountEmail: DRIVE_USER_EMAIL,
      clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
      clientSecret: "client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-token", // secret-scan-ok: fixture
      accessToken: "access-token", // secret-scan-ok: fixture
      accessTokenExpiresAt: Date.now() + 3_600_000,
    }));
    const hookOnlyCredentials = vi.fn().mockRejectedValue( // secret-scan-ok -- mock function
      new Error("Plugin runtime connections are only available while the gateway is running."),
    );
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: gatewayCredentials, // secret-scan-ok -- mock function binding
    });
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: hookOnlyCredentials, // secret-scan-ok -- mock function binding
    });
    const remote = {
      id: "remote-1",
      remoteName: "gdrive-global-logical",
      provider: "gdrive" as const,
      connectionRefId: "vault-item-1",
      connectionProjectId: "project-a",
      createdAt: "2026-07-20T00:00:00.000Z",
    };

    await expect(resolveConnectionRemoteFs(remote, "Folder A")).resolves.toMatchObject({
      memoryOnlyConfig: true,
    });
    await expect(resolveConnectionRemoteFs(remote, "Folder B")).resolves.toMatchObject({
      memoryOnlyConfig: true,
    });

    expect(hookOnlyCredentials).toHaveBeenCalledOnce();
    expect(gatewayCredentials).toHaveBeenCalledTimes(2);
  });

  it("keeps the gateway connection runtime through repeated hook evaluations", async () => {
    const gatewayCredentials = vi.fn(async () => ({ // secret-scan-ok -- mock function
      connectionId: "vault-item-1",
      accountEmail: DRIVE_USER_EMAIL,
      clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
      clientSecret: "client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-token", // secret-scan-ok: fixture
      accessToken: "access-token", // secret-scan-ok: fixture
      accessTokenExpiresAt: Date.now() + 3_600_000,
    }));
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: gatewayCredentials, // secret-scan-ok -- mock function binding
    });
    let unavailableCalls = 0;
    for (let index = 0; index < 64; index += 1) {
      const unavailable = vi.fn(async () => {
        unavailableCalls += 1;
        throw new Error(
          "Plugin runtime connections are only available while the gateway is running.",
        );
      });
      configureDriveRuntime({
        googleWorkspaceDriveCredentials: unavailable, // secret-scan-ok -- mock function binding
      });
    }

    await expect(resolveConnectionRemoteFs({
      id: "remote-1",
      remoteName: "gdrive-global-logical",
      provider: "gdrive",
      connectionRefId: "vault-item-1",
      connectionProjectId: "project-a",
      createdAt: "2026-07-20T00:00:00.000Z",
    })).resolves.toMatchObject({ memoryOnlyConfig: true });

    expect(gatewayCredentials).toHaveBeenCalledOnce();
    expect(unavailableCalls).toBe(64);
  });

  it("does not hide a genuine credential failure behind another runtime", async () => {
    const fallbackCredentials = vi.fn();
    const rejectedCredentials = vi.fn().mockRejectedValue( // secret-scan-ok -- mock function
      new Error("Vault access denied."),
    );
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: fallbackCredentials, // secret-scan-ok -- mock function binding
    });
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: rejectedCredentials, // secret-scan-ok -- mock function binding
    });

    await expect(resolveConnectionRemoteFs({
      id: "remote-1",
      remoteName: "gdrive-global-logical",
      provider: "gdrive",
      connectionRefId: "vault-item-1",
      connectionProjectId: "project-a",
      createdAt: "2026-07-20T00:00:00.000Z",
    })).rejects.toThrow("Vault access denied.");

    expect(rejectedCredentials).toHaveBeenCalledOnce();
    expect(fallbackCredentials).not.toHaveBeenCalled();
  });

  it("tries each unavailable runtime once and then stops", async () => {
    const firstUnavailable = vi.fn().mockRejectedValue(
      new Error("Plugin runtime connections are only available while the gateway is running."),
    );
    const secondUnavailable = vi.fn().mockRejectedValue(
      new Error("Plugin runtime connections are only available while the gateway is running."),
    );
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: firstUnavailable, // secret-scan-ok -- mock function binding
    });
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: secondUnavailable, // secret-scan-ok -- mock function binding
    });

    await expect(resolveConnectionRemoteFs({
      id: "remote-1",
      remoteName: "gdrive-global-logical",
      provider: "gdrive",
      connectionRefId: "vault-item-1",
      connectionProjectId: "project-a",
      createdAt: "2026-07-20T00:00:00.000Z",
    })).rejects.toThrow("Plugin runtime connections are only available while the gateway is running.");

    expect(firstUnavailable).toHaveBeenCalledOnce();
    expect(secondUnavailable).toHaveBeenCalledOnce();
  });

  it("uses configless child commands for Vault-backed folder browsing and creation", async () => {
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: async () => ({
        connectionId: "vault-item-1",
        accountEmail: DRIVE_USER_EMAIL,
        clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        accessToken: "access-token", // secret-scan-ok: fixture
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
    });
    const remote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body });
      const command = body.command;
      return new Response(
        JSON.stringify({
          error: false,
          result: command === "lsjson"
            ? JSON.stringify([{ Name: "Folder A", IsDir: true }])
            : "",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await expect(workspaceRemoteListDir({ remoteId: remote.id, projectId: "project-a" })).resolves.toEqual([
      { name: "Folder A", path: "Folder A" },
    ]);
    await expect(
      workspaceRemoteMkdir({ remoteId: remote.id, path: "Folder B", projectId: "project-a" }),
    ).resolves.toBeUndefined();

    expect(requests).toHaveLength(2);
    expect(requests.every(({ url }) => url.endsWith("/core/command"))).toBe(true);
    expect(requests[0]?.body).toMatchObject({
      command: "lsjson",
      arg: [
        "--dirs-only",
        "--log-level=OFF",
        "--no-modtime",
        "--no-mimetype",
        "--config=",
        "--low-level-retries=0",
        expect.stringMatching(/^:drive,/u),
      ],
    });
    expect(requests[1]?.body).toMatchObject({
      command: "mkdir",
      arg: ["--config=", "--low-level-retries=0", expect.stringMatching(/^:drive,/u)],
    });
  });

  it("does not pace a recovery sync from an evicted job's artificial completion time", async () => {
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: async () => ({
        connectionId: "vault-item-1",
        accountEmail: DRIVE_USER_EMAIL,
        clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        accessToken: "access-token", // secret-scan-ok: fixture
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
    });
    const remote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("workspace-1", "workspace-1", "Workspace", root, now, now);
    db.prepare(
      `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("mount-1", "workspace-1", remote.id, "Player One", "Google Drive", "bisync", now);
    db.prepare(
      `INSERT INTO sync_operations
       (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt, error, rcloneJobId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "evicted-operation",
      "workspace-1",
      remote.id,
      "mount-1",
      "bisync",
      "failed",
      new Date(Date.now() - 20 * 60_000).toISOString(),
      now,
      "rclone_job_evicted_before_completion",
      41,
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/command")) {
        return new Response(JSON.stringify({ jobid: 42 }), { status: 200 });
      }
      if (url.endsWith("/job/status")) {
        return new Response(JSON.stringify({ finished: true, success: true, output: {} }), { status: 200 });
      }
      throw new Error(`Unexpected rclone endpoint: ${url}`);
    });

    await expect(workspaceSyncAll({
      workspaceId: "workspace-1",
      jobId: "workspace-1",
      mountId: "mount-1",
      scheduled: true,
    })).resolves.toEqual([
      expect.objectContaining({ mountId: "mount-1", status: "done" }),
    ]);
  });

  it("pauses scheduled sync after six failures but keeps manual retry available", async () => {
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: async () => ({
        connectionId: "vault-item-1",
        accountEmail: DRIVE_USER_EMAIL,
        clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        accessToken: "access-token", // secret-scan-ok: fixture
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
    });
    const remote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("workspace-circuit", "workspace-circuit", "Workspace", root, now, now);
    db.prepare(
      `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("mount-circuit", "workspace-circuit", remote.id, "Player One", "Google Drive", "bisync", now);
    const insertFailure = db.prepare(
      `INSERT INTO sync_operations
       (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt, error)
       VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, ?)`,
    );
    for (let index = 0; index < 6; index += 1) {
      const at = new Date(Date.now() - index * 60_000).toISOString();
      insertFailure.run(
        `failed-operation-${index}`,
        "workspace-circuit",
        remote.id,
        "mount-circuit",
        "bisync",
        at,
        at,
        // A genuine rclone failure. Lost-outcome rows no longer count
        // (see the companion test below), so the streak here must be
        // built from real ones.
        "bisync aborted: permission denied on path",
      );
    }

    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/command")) {
        return new Response(JSON.stringify({ jobid: 42 }), { status: 200 });
      }
      if (url.endsWith("/job/status")) {
        return new Response(JSON.stringify({ finished: true, success: true, output: {} }), { status: 200 });
      }
      throw new Error(`Unexpected rclone endpoint: ${url}`);
    });

    await expect(workspaceSyncAll({
      workspaceId: "workspace-circuit",
      jobId: "workspace-circuit",
      mountId: "mount-circuit",
      scheduled: true,
    })).resolves.toEqual([
      expect.objectContaining({
        mountId: "mount-circuit",
        status: "skipped",
        error: "automatic sync paused after 6 consecutive failures; use Sync now to retry",
      }),
    ]);
    expect(fetch).not.toHaveBeenCalled();

    await expect(workspaceSyncAll({
      workspaceId: "workspace-circuit",
      jobId: "workspace-circuit",
      mountId: "mount-circuit",
    })).resolves.toEqual([
      expect.objectContaining({ mountId: "mount-circuit", status: "done" }),
    ]);
    expect(fetch).toHaveBeenCalled();
  });

  it("treats lost outcomes as transparent to the failure streak, in both directions", async () => {
    // rclone only reaps FINISHED jobs, so a row whose job vanished before the
    // poll read it describes a transfer that (very likely) succeeded -- not
    // one that failed. Six of them used to open the failure circuit and pause
    // a perfectly healthy mount (#417). Both spellings must stay transparent:
    // status "unknown" on rows the fix writes, and the legacy "failed" +
    // rclone_job_evicted_before_completion on rows that predate it.
    configureDriveRuntime({
      googleWorkspaceDriveCredentials: async () => ({
        connectionId: "vault-item-1",
        accountEmail: DRIVE_USER_EMAIL,
        clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        accessToken: "access-token", // secret-scan-ok: fixture
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
    });
    const remote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("workspace-lost", "workspace-lost", "Workspace", root, now, now);
    db.prepare(
      `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("mount-lost", "workspace-lost", remote.id, "Player One", "Google Drive", "bisync", now);
    db.prepare(
      `INSERT INTO workspace_mount_points
       (id, workspaceId, remoteId, remotePath, localSubPath, direction, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("mount-masked", "workspace-lost", remote.id, "Player One", "Drive Masked", "bisync", now);
    const insertOp = db.prepare(
      `INSERT INTO sync_operations
       (id, jobId, remoteId, mountId, direction, status, startedAt, completedAt, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // mount-lost: six legacy lost-outcome rows and nothing else. Before the
    // fix these counted as six failures and opened the circuit.
    for (let index = 0; index < 6; index += 1) {
      const at = new Date(Date.now() - (20 + index) * 60_000).toISOString();
      insertOp.run(
        `lost-operation-${index}`,
        "workspace-lost",
        remote.id,
        "mount-lost",
        "bisync",
        "failed",
        at,
        at,
        "rclone_job_evicted_before_completion",
      );
    }
    // mount-masked: a fresh "unknown" in front of six GENUINE failures.
    // Before the fix the unknown row broke the streak at one glance and a
    // mount that was failing hard kept its schedule.
    insertOp.run(
      "masked-operation-unknown",
      "workspace-lost",
      remote.id,
      "mount-masked",
      "bisync",
      "unknown",
      new Date(Date.now() - 19 * 60_000).toISOString(),
      new Date(Date.now() - 19 * 60_000).toISOString(),
      "rclone_job_reaped_outcome_unknown",
    );
    for (let index = 0; index < 6; index += 1) {
      const at = new Date(Date.now() - (20 + index) * 60_000).toISOString();
      insertOp.run(
        `masked-operation-${index}`,
        "workspace-lost",
        remote.id,
        "mount-masked",
        "bisync",
        "failed",
        at,
        at,
        "bisync aborted: permission denied on path",
      );
    }

    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/core/command")) {
        return new Response(JSON.stringify({ jobid: 42 }), { status: 200 });
      }
      if (url.endsWith("/job/status")) {
        return new Response(JSON.stringify({ finished: true, success: true, output: {} }), { status: 200 });
      }
      throw new Error(`Unexpected rclone endpoint: ${url}`);
    });

    await expect(workspaceSyncAll({
      workspaceId: "workspace-lost",
      jobId: "workspace-lost",
      mountId: "mount-lost",
      scheduled: true,
    })).resolves.toEqual([
      expect.objectContaining({ mountId: "mount-lost", status: "done" }),
    ]);
    expect(fetch).toHaveBeenCalled();

    fetch.mockClear();
    await expect(workspaceSyncAll({
      workspaceId: "workspace-lost",
      jobId: "workspace-lost",
      mountId: "mount-masked",
      scheduled: true,
    })).resolves.toEqual([
      expect.objectContaining({
        mountId: "mount-masked",
        status: "skipped",
        error: "automatic sync paused after 6 consecutive failures; use Sync now to retry",
      }),
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reuses one logical remote and disconnects it without touching persistent rclone config", async () => {
    const first = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    const second = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    const fetch = vi.spyOn(globalThis, "fetch");

    expect(second.id).toBe(first.id);
    expect(first).toMatchObject({
      provider: "gdrive",
      connectionRefId: "vault-item-1",
      connectionProjectId: "project-a",
    });
    await expect(
      workspaceRemotesDisconnect({ remoteId: first.id, removeConfig: true, projectId: "project-a" }),
    ).resolves.toMatchObject({ disconnected: true, remoteId: first.id });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps logical remotes scoped to the project authorised by Vault", async () => {
    const credentials = vi.fn();
    configureDriveRuntime({ googleWorkspaceDriveCredentials: credentials });
    const projectARemote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    const projectBRemote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-b",
      accountEmail: DRIVE_USER_EMAIL,
    });

    await expect(workspaceRemotesList({ projectId: "project-a" })).resolves.toEqual([projectARemote]);
    await expect(workspaceRemotesList({ projectId: "project-b" })).resolves.toEqual([projectBRemote]);
    await expect(workspaceRemotesList({})).resolves.toEqual([]);
    await expect(
      workspaceRemoteListDir({ remoteId: projectARemote.id, projectId: "project-b" }),
    ).rejects.toThrow("remote_not_found");
    await expect(
      workspaceRemotesDisconnect({ remoteId: projectARemote.id, projectId: "project-b" }),
    ).rejects.toThrow("remote_not_found");
    expect(credentials).not.toHaveBeenCalled();
    await expect(workspaceRemotesList({ projectId: "project-a" })).resolves.toEqual([projectARemote]);
  });
});
