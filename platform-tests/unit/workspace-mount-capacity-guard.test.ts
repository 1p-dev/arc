import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  configureWorkspaceConnectionRuntime,
  resetWorkspaceConnectionRuntimeForTests,
} from "../../runtime/src/workspaces/connection-runtime-store.js";
import { workspaceMountAdd } from "../../runtime/src/workspaces/manager.js";
import {
  resetWorkspaceRemoteSizeCacheForTests,
  workspaceConnectionRemoteConnect,
} from "../../runtime/src/workspaces/sync.js";

describe("workspace mount capacity guard", () => {
  let root: string;

  beforeEach(async () => {
    resetWorkspaceConnectionRuntimeForTests();
    resetWorkspaceRemoteSizeCacheForTests();
    root = await mkdtemp(path.join(tmpdir(), "player-one-mount-capacity-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    configureWorkspaceConnectionRuntime({
      cloudDriveAccessToken: async () => {
        throw new Error("unused");
      },
      googleWorkspaceDriveCredentials: async () => ({
        connectionId: "vault-item-1",
        accountEmail: "drive-user@example.test", // pii-ok -- reserved placeholder domain
        clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        accessToken: "access-token", // secret-scan-ok: fixture
        accessTokenExpiresAt: Date.now() + 3_600_000,
      }),
    });
  });

  afterEach(async () => {
    resetWorkspaceConnectionRuntimeForTests();
    resetWorkspaceRemoteSizeCacheForTests();
    closeDb();
    setDbPathForTests(null);
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  it("does not create a mount when the cloud folder would consume at least 95% of free space", async () => {
    const now = new Date().toISOString();
    getDb().prepare(
      "INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("workspace-1", "workspace-1", "Workspace", root, now, now);
    const remote = workspaceConnectionRemoteConnect({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: "drive-user@example.test", // pii-ok -- reserved placeholder domain
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      error: false,
      result: JSON.stringify({ count: 1, bytes: Number.MAX_SAFE_INTEGER, sizeless: 0 }),
    }), { status: 200 }));

    await expect(workspaceMountAdd({
      workspaceId: "workspace-1",
      remoteId: remote.id,
      remotePath: "Large folder",
      localSubPath: "Google Drive/Large folder",
      direction: "bisync",
      projectId: "project-a",
      capacityConfirmed: true,
    })).rejects.toMatchObject({
      code: "workspace_mount_capacity_blocked",
      capacity: { decision: "block" },
    });
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM workspace_mount_points").get(),
    ).toEqual({ count: 0 });
  });
});
