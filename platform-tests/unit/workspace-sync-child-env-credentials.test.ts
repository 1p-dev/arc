import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { resetCloudDriveBrokerForTests } from "../../runtime/src/workspaces/cloud-drive-bridge.js";
import {
  configureWorkspaceConnectionRuntime,
  resetWorkspaceConnectionRuntimeForTests,
} from "../../runtime/src/workspaces/connection-runtime-store.js";
import { resetRcloneChildStateForTests } from "../../runtime/src/workspaces/rclone-child.js";
import { resetRcloneConfigPreparationForTests } from "../../runtime/src/workspaces/rclone-config.js";
import {
  resetWorkspaceRemoteSizeCacheForTests,
  workspaceRemoteBrowse,
  workspaceRemoteMkdir,
  workspaceRemoteSize,
  workspaceSyncMount,
} from "../../runtime/src/workspaces/sync.js";

/**
 * Brokered OAuth cloud-drive remotes running in child mode pass their
 * short-lived access token, broker lease, broker URL, and backend options via
 * `RCLONE_<BACKEND>_*` environment variables rather than process arguments, so
 * credentials never appear in `/proc/<pid>/cmdline`.
 */

const NOW = "2026-12-13T10:00:00.000Z";
const ACCESS_TOKEN = "child-mode-oauth-access-fixture-9911"; // secret-scan-ok: test fixture

type RecordedRun = {
  argv: string[];
  env: Record<string, string | undefined>;
};

let root: string;
let recordFile: string;
const originalEnv = { ...process.env };

function writeFakeRclone(): string {
  const file = path.join(root, "rclone-fake");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const rcloneEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => k.startsWith("RCLONE_")),
);
fs.appendFileSync(process.env.RECORD_FILE, JSON.stringify({ argv, env: rcloneEnv }) + "\\n");
const command = argv[0];
if (command === "lsjson") {
  process.stdout.write(JSON.stringify([
    { Name: "Docs", IsDir: true },
    { Name: "readme.md", IsDir: false },
  ]));
} else if (command === "size") {
  process.stdout.write(JSON.stringify({ count: 2, bytes: 1024 }));
} else if (command === "bisync" || command === "sync") {
  process.stderr.write(JSON.stringify({ level: "info", msg: "stats", stats: { bytes: 512, transfers: 1 } }) + "\\n");
}
`,
    { mode: 0o755 },
  );
  return file;
}

function recordedRuns(): RecordedRun[] {
  if (!fs.existsSync(recordFile)) {
    return [];
  }
  return fs
    .readFileSync(recordFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedRun);
}

function lastRun(command: string): RecordedRun {
  const matches = recordedRuns().filter((run) => run.argv[0] === command);
  expect(matches.length).toBeGreaterThan(0);
  return matches[matches.length - 1];
}

function seedOAuthRemote(input: {
  id: string;
  provider: "gdrive" | "onedrive" | "dropbox" | "box";
  connectionOptions?: Record<string, string>;
}): void {
  getDb()
    .prepare(
      `INSERT INTO workspace_remotes (id, remoteName, provider, label, connectionRefId, connectionProjectId, connectionOptions, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      `${input.provider}-global-1`,
      input.provider,
      `${input.provider} test remote`,
      "vault-conn-1",
      "project-a",
      input.connectionOptions ? JSON.stringify(input.connectionOptions) : null,
      NOW,
    );
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "player-one-rclone-child-env-"));
  recordFile = path.join(root, "runs.jsonl");
  setDbPathForTests(path.join(root, "orchestration.db"));
  getDb()
    .prepare("INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run("ws-1", "ws-1", "Workspace", path.join(root, "workspace"), NOW, NOW);

  configureWorkspaceConnectionRuntime({
    cloudDriveAccessToken: vi.fn(async () => ({
      accessToken: ACCESS_TOKEN,
      expiresAt: Date.now() + 3_600_000,
    })),
  } as never);

  process.env.WORKSPACE_SYNC_RCLONE_MODE = "child";
  process.env.WORKSPACE_SYNC_RCLONE_HOME = path.join(root, "rclone");
  process.env.WORKSPACE_SYNC_RCLONE_SAMPLE_MS = "50";
  process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone();
  process.env.RECORD_FILE = recordFile;
  delete process.env.RCLONE_LEGACY_CONFIG_PATH;
  delete process.env.RCLONE_LEGACY_CACHE_PATH;
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetRcloneChildStateForTests();
  resetRcloneConfigPreparationForTests();
  resetWorkspaceRemoteSizeCacheForTests();
  resetWorkspaceConnectionRuntimeForTests();
  await resetCloudDriveBrokerForTests();
  process.env = { ...originalEnv };
  closeDb();
  setDbPathForTests(null);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe.skipIf(process.platform !== "linux")("child-mode brokered OAuth rclone credentials", () => {
  it("passes OneDrive token, broker lease, and backend options via env instead of argv across browse, size, mkdir, and bisync", async () => {
    seedOAuthRemote({
      id: "remote-onedrive",
      provider: "onedrive",
      connectionOptions: { drive_id: "b!drive-123", drive_type: "documentLibrary" },
    });
    getDb()
      .prepare(
        `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("mount-1", "ws-1", "remote-onedrive", "Team/Docs", "docs", "bisync", null, NOW);

    const browse = await workspaceRemoteBrowse({ remoteId: "remote-onedrive", path: "Team", projectId: "project-a" });
    expect(browse.folders).toEqual([{ name: "Docs", path: "Team/Docs" }]);

    const size = await workspaceRemoteSize({ remoteId: "remote-onedrive", path: "Team/Docs", projectId: "project-a" });
    expect(size).toEqual({ bytes: 1024, files: 2, sizelessFiles: 0 });

    await workspaceRemoteMkdir({ remoteId: "remote-onedrive", path: "Team/NewDir", projectId: "project-a" });

    const { operationId } = await workspaceSyncMount({
      workspaceId: "ws-1",
      localBasePath: path.join(root, "workspace"),
      remoteId: "remote-onedrive",
      mountId: "mount-1",
      remotePath: "Team/Docs",
      localSubPath: "docs",
      direction: "bisync",
    });
    const op = getDb().prepare("SELECT status, runner FROM sync_operations WHERE id = ?").get(operationId) as {
      status: string;
      runner: string;
    };
    expect(op).toEqual({ status: "done", runner: "child" });

    for (const [command, expectedFs] of [
      ["lsjson", ":onedrive:Team"],
      ["size", ":onedrive:Team/Docs"],
      ["mkdir", ":onedrive:Team/NewDir"],
      ["bisync", ":onedrive:Team/Docs"],
    ] as const) {
      const run = lastRun(command);
      expect(run.argv).toContain("--config=");
      expect(run.argv).toContain(expectedFs);

      const joinedArgv = run.argv.join(" ");
      expect(joinedArgv).not.toContain(ACCESS_TOKEN);
      expect(joinedArgv).not.toContain("access_token");
      expect(joinedArgv).not.toContain("refresh_token");
      expect(joinedArgv).not.toContain("token_url");
      expect(joinedArgv).not.toContain("client_secret");

      expect(run.env.RCLONE_ONEDRIVE_CLIENT_ID).toBe("player-one-broker");
      expect(run.env.RCLONE_ONEDRIVE_CLIENT_SECRET).toBe("player-one-broker");
      expect(run.env.RCLONE_ONEDRIVE_TOKEN_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
      expect(run.env.RCLONE_ONEDRIVE_DRIVE_ID).toBe("b!drive-123");
      expect(run.env.RCLONE_ONEDRIVE_DRIVE_TYPE).toBe("documentLibrary");

      const tokenJson = JSON.parse(run.env.RCLONE_ONEDRIVE_TOKEN ?? "{}") as Record<string, unknown>;
      expect(tokenJson.access_token).toBe(ACCESS_TOKEN);
      expect(tokenJson.token_type).toBe("Bearer");
      expect(typeof tokenJson.refresh_token).toBe("string");
      expect((tokenJson.refresh_token as string).length).toBeGreaterThan(8);
      expect(joinedArgv).not.toContain(String(tokenJson.refresh_token));
    }

    // Gateway process environment is never polluted.
    expect(process.env.RCLONE_ONEDRIVE_TOKEN).toBeUndefined();
    expect(process.env.RCLONE_ONEDRIVE_TOKEN_URL).toBeUndefined();
  });

  it("passes Google Drive fixed scope option and token via RCLONE_DRIVE_* env vars", async () => {
    seedOAuthRemote({ id: "remote-gdrive", provider: "gdrive" });

    await workspaceRemoteBrowse({ remoteId: "remote-gdrive", path: "Shared", projectId: "project-a" });
    const run = lastRun("lsjson");

    expect(run.argv).toContain(":drive:Shared");
    expect(run.argv.join(" ")).not.toContain(ACCESS_TOKEN);
    expect(run.argv.join(" ")).not.toContain("token=");
    expect(run.env.RCLONE_DRIVE_SCOPE).toBe("drive");
    expect(JSON.parse(run.env.RCLONE_DRIVE_TOKEN ?? "{}")).toMatchObject({
      access_token: ACCESS_TOKEN,
      token_type: "Bearer",
    });
  });
});
