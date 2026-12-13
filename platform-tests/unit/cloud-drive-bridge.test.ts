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
import { buildCloudDriveSetupSessionKey } from "../../runtime/src/workspaces/cloud-drive-setup.js";
import {
  configureWorkspaceConnectionRuntime,
  resetWorkspaceConnectionRuntimeForTests,
} from "../../runtime/src/workspaces/connection-runtime-store.js";
import { bisyncSessionName } from "../../runtime/src/workspaces/mounts.js";
import { resetRcloneChildStateForTests, resolveRcloneChildPaths } from "../../runtime/src/workspaces/rclone-child.js";
import { resetRcloneConfigPreparationForTests } from "../../runtime/src/workspaces/rclone-config.js";
import { workspaceRemoteBrowse, workspaceRemoteSize, workspaceSyncMount } from "../../runtime/src/workspaces/sync.js";

/**
 * A Box remote from the user's own app, browsed, sized and synced by a
 * memory-only child, with its token refreshed through the gateway's loopback
 * broker.
 *
 * The fake rclone does what the real one does when its token runs out: it
 * reads `RCLONE_BOX_TOKEN_URL` and the refresh token from `RCLONE_BOX_TOKEN`
 * in its environment and posts a refresh. The refresh token is a lease, the
 * gateway answers through the connection service, and the lease is gone once
 * the child exits. Nothing about the account (client secret, refresh token,
 * access token or lease) is in an argv, the database or rclone.conf.
 */

const NOW = "2026-10-24T10:00:00.000Z";

let root: string;
let argvFile: string;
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
const record = (value) => fs.appendFileSync(process.env.ARGV_FILE, JSON.stringify(value) + "\\n");
record({ argv, env: rcloneEnv });
async function refresh() {
  const tokenUrl = process.env.RCLONE_BOX_TOKEN_URL;
  const rawToken = process.env.RCLONE_BOX_TOKEN;
  if (!tokenUrl || !rawToken || argv[0] !== "bisync") return;
  const token = JSON.parse(rawToken); // secret-scan-ok: fixture
  const reply = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token.refresh_token }), // secret-scan-ok: fixture
  });
  record({ broker: reply.status, body: await reply.json() });
}
refresh().then(() => {
  const command = argv[0];
  if (command === "lsjson") {
    process.stdout.write(JSON.stringify([{ Name: "Knowledge", IsDir: true }]));
  } else if (command === "size") {
    process.stdout.write(JSON.stringify({ count: 3, bytes: 4096 }));
  } else if (command === "bisync" || command === "sync") {
    process.stderr.write(JSON.stringify({ level: "info", msg: "stats", stats: { bytes: 2048, transfers: 1 } }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  return file;
}

function recorded(): unknown[] {
  if (!fs.existsSync(argvFile)) {
    return [];
  }
  return fs
    .readFileSync(argvFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

type RecordedRun = {
  argv: string[];
  env: Record<string, string | undefined>;
};

function lastRun(command: string): RecordedRun {
  const runs = recorded().filter(
    (entry): entry is RecordedRun =>
      typeof entry === "object" &&
      entry !== null &&
      "argv" in entry &&
      Array.isArray((entry as RecordedRun).argv) &&
      (entry as RecordedRun).argv[0] === command,
  );
  expect(runs.length).toBeGreaterThan(0);
  return runs[runs.length - 1];
}

function lastArgv(command: string): string[] {
  return lastRun(command).argv;
}

function remoteArg(argv: string[]): string {
  const arg = argv.find((value) => value.startsWith(":box:"));
  expect(arg).toBeDefined();
  return arg ?? "";
}

const accessToken = vi.fn(async (input: { forceRefresh?: boolean }) => ({
  accessToken: input.forceRefresh ? "box-access-2" : "box-access-1", // secret-scan-ok: fixture
  expiresAt: Date.now() + 3_600_000,
}));

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "player-one-cloud-drive-bridge-"));
  argvFile = path.join(root, "argv.jsonl");
  setDbPathForTests(path.join(root, "orchestration.db"));
  getDb()
    .prepare("INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run("ws-1", "ws-1", "Workspace", path.join(root, "workspace"), NOW, NOW);
  getDb()
    .prepare(
      `INSERT INTO workspace_remotes (id, remoteName, provider, label, connectionRefId, connectionProjectId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("remote-box", "box-global-logical", "box", "Box (owner@example.test)", "vault-box", "project-a", NOW); // pii-ok: reserved domain
  process.env.WORKSPACE_SYNC_RCLONE_MODE = "child";
  process.env.WORKSPACE_SYNC_RCLONE_HOME = path.join(root, "rclone");
  process.env.WORKSPACE_SYNC_RCLONE_SAMPLE_MS = "50";
  process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone();
  process.env.ARGV_FILE = argvFile;
  delete process.env.RCLONE_LEGACY_CONFIG_PATH;
  delete process.env.RCLONE_LEGACY_CACHE_PATH;
  vi.spyOn(console, "info").mockImplementation(() => {});
  accessToken.mockClear();
  configureWorkspaceConnectionRuntime({
    cloudDriveAccessToken: accessToken, // secret-scan-ok: fixture
  } as never);
});

afterEach(async () => {
  resetWorkspaceConnectionRuntimeForTests();
  await resetCloudDriveBrokerForTests();
  vi.restoreAllMocks();
  resetRcloneChildStateForTests();
  resetRcloneConfigPreparationForTests();
  process.env = { ...originalEnv };
  closeDb();
  setDbPathForTests(null);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe.skipIf(process.platform !== "linux")("a Box remote from the user's own app, in child mode", () => {
  it("browses and sizes with a memory-only child that holds only an access token and a lease", async () => {
    const browse = await workspaceRemoteBrowse({ remoteId: "remote-box", projectId: "project-a" });
    expect(browse.folders).toEqual([{ name: "Knowledge", path: "Knowledge" }]);
    const lsjsonRun = lastRun("lsjson");
    const lsjson = lsjsonRun.argv;
    expect(lsjson).toContain("--config=");
    // A brokered remote keeps rclone's own retries: Box throttles with 429s.
    expect(lsjson).not.toContain("--low-level-retries=0");
    expect(remoteArg(lsjson)).toBe(":box:");
    expect(lsjson.join(" ")).not.toContain("box-access-1");
    expect(lsjson.join(" ")).not.toContain("token_url");
    expect(lsjson.join(" ")).not.toContain("client_secret");
    expect(lsjsonRun.env.RCLONE_BOX_TOKEN_URL).toMatch(/^http:\/\/127\.0\.0\.1:/u);
    expect(lsjsonRun.env.RCLONE_BOX_TOKEN).toContain("box-access-1");
    expect(lsjsonRun.env.RCLONE_BOX_CLIENT_SECRET).toBe("player-one-broker"); // secret-scan-ok: fixture
    expect(accessToken).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "box",
        connectionId: "vault-box",
        caller: {
          sessionKey: buildCloudDriveSetupSessionKey("box", "project-a"),
          agentId: "main",
          projectId: "project-a",
        },
      }),
    );

    await expect(
      workspaceRemoteSize({ remoteId: "remote-box", path: "Knowledge", projectId: "project-a" }),
    ).resolves.toEqual({
      bytes: 4096,
      files: 3,
      sizelessFiles: 0,
    });
    expect(remoteArg(lastArgv("size"))).toBe(":box:Knowledge");
    expect(
      fs.existsSync(path.join(root, "rclone", "rclone.conf"))
        ? fs.readFileSync(path.join(root, "rclone", "rclone.conf"), "utf8")
        : "",
    ).not.toContain("box-access");
  }, 30_000);

  it("refreshes through the gateway during a pass, and the lease dies with the child", async () => {
    getDb()
      .prepare(
        `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("mount-1", "ws-1", "remote-box", "Knowledge", "knowledge", "bisync", null, NOW);

    const { operationId } = await workspaceSyncMount({
      workspaceId: "ws-1",
      localBasePath: path.join(root, "workspace"),
      remoteId: "remote-box",
      mountId: "mount-1",
      remotePath: "Knowledge",
      localSubPath: "knowledge",
      direction: "bisync",
    });
    const operation = getDb().prepare("SELECT * FROM sync_operations WHERE id = ?").get(operationId) as Record<
      string,
      unknown
    >;
    expect(operation.status).toBe("done");

    // The child asked for a new token with its lease, and got one the gateway refreshed for real.
    const broker = recorded().find(
      (entry): entry is { broker: number; body: Record<string, unknown> } =>
        typeof entry === "object" && entry !== null && "broker" in entry,
    );
    expect(broker?.broker).toBe(200);
    expect(broker?.body.access_token).toBe("box-access-2");
    expect(accessToken).toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));

    // Once the child has exited, its lease buys nothing.
    const bisyncRun = lastRun("bisync");
    expect(remoteArg(bisyncRun.argv)).toBe(":box:Knowledge");
    const tokenUrl = bisyncRun.env.RCLONE_BOX_TOKEN_URL ?? "";
    const lease = String((JSON.parse(bisyncRun.env.RCLONE_BOX_TOKEN ?? "{}") as Record<string, unknown>).refresh_token);
    const after = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: lease }),
    });
    expect(await after.json()).toEqual({ error: "invalid_grant" });

    // Nothing durable about the account landed anywhere the gateway persists.
    const row = getDb().prepare("SELECT * FROM workspace_remotes WHERE id = ?").get("remote-box");
    expect(JSON.stringify(row)).not.toMatch(/box-access|token/u);
    expect(String(operation.error ?? "")).not.toContain("box-access");
  }, 30_000);

  it("finds the pair's baseline under the session name rclone gives a connection remote", async () => {
    getDb()
      .prepare(
        `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("mount-1", "ws-1", "remote-box", "Knowledge", "knowledge", "bisync", null, NOW);
    const localPath = path.join(root, "workspace", "knowledge");
    // rclone names the pair after the Fs `:box{hash}:Knowledge`, dropping the hash.
    const session = bisyncSessionName(localPath, ":box{AbC12}:Knowledge");
    const workdir = resolveRcloneChildPaths().bisyncWorkdir;
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(path.join(workdir, `${session}.path1.lst`), "# bisync listing\n");

    const { operationId } = await workspaceSyncMount({
      workspaceId: "ws-1",
      localBasePath: path.join(root, "workspace"),
      remoteId: "remote-box",
      mountId: "mount-1",
      remotePath: "Knowledge",
      localSubPath: "knowledge",
      direction: "bisync",
      resync: true,
      probeExistingBaseline: true,
    });
    const operation = getDb().prepare("SELECT resync FROM sync_operations WHERE id = ?").get(operationId) as {
      resync: number;
    };
    expect(operation.resync).toBe(0);
    expect(lastArgv("bisync")).not.toContain("--resync");
  }, 30_000);

  it("refuses a row whose stored options cannot be read, before any token is drawn", async () => {
    const insert = getDb().prepare(
      `INSERT INTO workspace_remotes (id, remoteName, provider, label, connectionRefId, connectionProjectId, connectionOptions, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Read as no options, a SharePoint library's row would sync the account's own OneDrive.
    insert.run("remote-sp-text", "onedrive-a", "onedrive", "Site", "vault-od", "project-a", "{not json", NOW);
    insert.run("remote-sp-array", "onedrive-b", "onedrive", "Site", "vault-od", "project-a", '["drive_id"]', NOW);
    for (const remoteId of ["remote-sp-text", "remote-sp-array"]) {
      await expect(workspaceRemoteBrowse({ remoteId, projectId: "project-a" })).rejects.toThrow(
        "remote_options_invalid",
      );
    }
    expect(accessToken).not.toHaveBeenCalled();
    expect(recorded()).toEqual([]);
  });

  it("answers another project exactly as a missing remote, before any token is drawn", async () => {
    await expect(workspaceRemoteBrowse({ remoteId: "remote-box", projectId: "project-b" })).rejects.toThrow(
      "remote_not_found",
    );
    await expect(workspaceRemoteBrowse({ remoteId: "remote-box" })).rejects.toThrow("remote_not_found");
    expect(accessToken).not.toHaveBeenCalled();
  });
});
