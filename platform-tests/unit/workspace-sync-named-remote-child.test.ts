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
import {
  ensureRcloneChildDirs,
  resetRcloneChildStateForTests,
  resolveRcloneChildPaths,
} from "../../runtime/src/workspaces/rclone-child.js";
import {
  parseRcloneConfig,
  prepareRcloneNamedConfig,
  RCLONE_CONFIG_MODE,
  resetRcloneConfigPreparationForTests,
  upsertRcloneConfigSection,
} from "../../runtime/src/workspaces/rclone-config.js";
import {
  workspaceRemoteBrowse,
  workspaceRemotesDisconnect,
  workspaceRemoteSize,
  workspaceSyncMount,
} from "../../runtime/src/workspaces/sync.js";

/**
 * A named remote, browsed, sized and synced, with the gateway running rclone
 * itself and no daemon anywhere.
 *
 * Cloud drives are configless -- their remote is a connection string in the
 * argv of a memory-only child -- so a named remote is now only a form provider
 * (WebDAV, S3, SFTP): a section with its secret in the gateway's own config
 * file. The section is seeded directly here, as the form connect writes it;
 * what is being tested is the config file and the child, not a provider.
 */

const NOW = "2026-09-13T10:00:00.000Z";

let root: string;
let argvFile: string;
let configPath: string;
const originalEnv = { ...process.env };

/**
 * A fake rclone that answers the four shapes this path uses and records every
 * argv it was given. It is the binary's shape that matters here, not Box's.
 */
function writeFakeRclone(): string {
  const file = path.join(root, "rclone-fake");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.ARGV_FILE, JSON.stringify(argv) + "\\n");
const command = argv[0];
if (command === "lsjson") {
  process.stdout.write(JSON.stringify([
    { Name: "Knowledge", IsDir: true },
    { Name: "notes.txt", IsDir: false },
  ]));
} else if (command === "size") {
  process.stdout.write(JSON.stringify({ count: 3, bytes: 4096 }));
} else if (command === "bisync" || command === "sync") {
  process.stderr.write(JSON.stringify({ level: "info", msg: "stats", stats: { bytes: 2048, transfers: 1 } }) + "\\n");
}
`,
    { mode: 0o755 },
  );
  return file;
}

function recordedArgv(): string[][] {
  if (!fs.existsSync(argvFile)) {
    return [];
  }
  return fs
    .readFileSync(argvFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

function lastArgv(command: string): string[] {
  const runs = recordedArgv().filter((argv) => argv[0] === command);
  expect(runs.length).toBeGreaterThan(0);
  return runs[runs.length - 1];
}

const WEBDAV_PASS = "webdav-obscured-pass"; // secret-scan-ok: fixture

async function seedWebdav(): Promise<{ remoteId: string; remoteName: string }> {
  const remoteName = "webdav-global-1234abcd";
  const paths = resolveRcloneChildPaths();
  ensureRcloneChildDirs(paths);
  const config = await prepareRcloneNamedConfig({ paths });
  await upsertRcloneConfigSection({
    configPath: config,
    name: remoteName,
    type: "webdav",
    parameters: { url: "https://dav.example.test/remote.php", user: "alice", pass: WEBDAV_PASS },
  });
  getDb()
    .prepare("INSERT INTO workspace_remotes (id, remoteName, provider, createdAt) VALUES (?, ?, ?, ?)")
    .run("remote-webdav", remoteName, "webdav", NOW);
  return { remoteId: "remote-webdav", remoteName };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "player-one-rclone-named-"));
  argvFile = path.join(root, "argv.jsonl");
  configPath = path.join(root, "rclone", "rclone.conf");
  setDbPathForTests(path.join(root, "orchestration.db"));
  getDb()
    .prepare("INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run("ws-1", "ws-1", "Workspace", path.join(root, "workspace"), NOW, NOW);

  process.env.WORKSPACE_SYNC_RCLONE_MODE = "child";
  process.env.WORKSPACE_SYNC_RCLONE_HOME = path.join(root, "rclone");
  process.env.WORKSPACE_SYNC_RCLONE_SAMPLE_MS = "50";
  process.env.WORKSPACE_SYNC_RCLONE_BIN = writeFakeRclone();
  process.env.ARGV_FILE = argvFile;
  delete process.env.RCLONE_LEGACY_CONFIG_PATH;
  delete process.env.RCLONE_LEGACY_CACHE_PATH;
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetRcloneChildStateForTests();
  resetRcloneConfigPreparationForTests();
  process.env = { ...originalEnv };
  closeDb();
  setDbPathForTests(null);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe.skipIf(process.platform !== "linux")("a named remote in child mode", () => {
  it("keeps the section in the gateway's own config, then browses, sizes and syncs as a child", async () => {
    const { remoteId, remoteName } = await seedWebdav();

    // 1. The section sits in the gateway's owner-only config.
    const sections = parseRcloneConfig(fs.readFileSync(configPath, "utf8"));
    expect(sections.get(remoteName)?.type).toBe("webdav");
    expect(fs.statSync(configPath).mode & 0o777).toBe(RCLONE_CONFIG_MODE);
    // No daemon was involved: the fake rclone has not run yet, and nothing
    // reached 127.0.0.1:5572 (an unexpected fetch throws).
    expect(recordedArgv()).toHaveLength(0);

    // 2. Browsing runs as a child against that config.
    const browse = await workspaceRemoteBrowse({ remoteId });
    expect(browse.folders).toEqual([{ name: "Knowledge", path: "Knowledge" }]);
    const lsjson = lastArgv("lsjson");
    expect(lsjson).toContain(`--config=${configPath}`);
    expect(lsjson).toContain(`${remoteName}:`);
    // The secret stays in the file. A command line is world-readable in /proc.
    expect(lsjson.join(" ")).not.toContain(WEBDAV_PASS);

    // 3. So does sizing a folder.
    await expect(workspaceRemoteSize({ remoteId, path: "Knowledge" })).resolves.toEqual({
      bytes: 4096,
      files: 3,
      sizelessFiles: 0,
    });
    expect(lastArgv("size")).toContain(`${remoteName}:Knowledge`);

    // 4. And so does the pass itself, which settles exactly as Drive's does.
    getDb()
      .prepare(
        `INSERT INTO workspace_mount_points (id, workspaceId, remoteId, remotePath, localSubPath, direction, label, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("mount-1", "ws-1", remoteId, "Knowledge", "knowledge", "bisync", null, NOW);

    const { operationId } = await workspaceSyncMount({
      workspaceId: "ws-1",
      localBasePath: path.join(root, "workspace"),
      remoteId,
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
    expect(operation.runner).toBe("child");
    expect(operation.bytesTransferred).toBe(2048);

    const bisync = lastArgv("bisync");
    expect(bisync).toContain(`--config=${configPath}`);
    expect(bisync).toContain(`${remoteName}:Knowledge`);
    // The memory guards ride on a named remote's pass exactly as on Drive's.
    expect(bisync).toContain("--use-mmap");
    expect(bisync).toContain("--use-json-log");
    expect(bisync.join(" ")).not.toContain(WEBDAV_PASS);
  }, 30_000);

  it("takes the secret off the disk when the account is disconnected", async () => {
    const { remoteId, remoteName } = await seedWebdav();
    expect(fs.readFileSync(configPath, "utf8")).toContain(remoteName);

    await workspaceRemotesDisconnect({ remoteId });

    const text = fs.readFileSync(configPath, "utf8");
    expect(text).not.toContain(remoteName);
    // Not merely unlinked from the parse: the bytes are gone.
    expect(text).not.toContain(WEBDAV_PASS);
  }, 30_000);

  it("keeps the account connected when its config cannot be changed safely, and says why", async () => {
    const { remoteId } = await seedWebdav();
    fs.appendFileSync(configPath, Buffer.from("\n[sftp-global-9012cdef]\nuser = caf\u00e9\n", "latin1"));
    const before = fs.readFileSync(configPath);

    await expect(workspaceRemotesDisconnect({ remoteId })).rejects.toThrow(/not valid UTF-8/);

    expect(fs.readFileSync(configPath).equals(before)).toBe(true);
    expect(getDb().prepare("SELECT id FROM workspace_remotes WHERE id = ?").get(remoteId)).toBeTruthy();
  });

  it("adopts the daemon's remotes and its bisync listings on the first run, once", async () => {
    const legacyDir = path.join(root, "legacy");
    const legacyConfig = path.join(legacyDir, "rclone.conf");
    const legacyBisync = path.join(legacyDir, "cache", "bisync");
    fs.mkdirSync(legacyBisync, { recursive: true });
    fs.writeFileSync(
      legacyConfig,
      ["[box-global-1234abcd]", "type = box", `token = ${JSON.stringify({ access_token: "legacy" })}`, ""].join("\n"),
      { mode: 0o600 },
    );
    const session = `${path.join(root, "workspace", "knowledge").replace(/[\s\\/:?*]/g, "_")}..box-global-1234abcd_Knowledge`;
    fs.writeFileSync(path.join(legacyBisync, `${session}.path1.lst`), "prior listing");

    process.env.RCLONE_LEGACY_CONFIG_PATH = legacyConfig;
    process.env.RCLONE_LEGACY_CACHE_PATH = path.join(legacyDir, "cache");

    getDb()
      .prepare("INSERT INTO workspace_remotes (id, remoteName, provider, createdAt) VALUES (?, ?, ?, ?)")
      .run("remote-legacy", "box-global-1234abcd", "box", NOW);

    await workspaceRemoteBrowse({ remoteId: "remote-legacy" });

    // The remote the daemon held is now ours, and the config is owner-only
    // whatever the mode of the file it came from.
    const sections = parseRcloneConfig(fs.readFileSync(configPath, "utf8"));
    expect(sections.get("box-global-1234abcd")?.type).toBe("box");
    expect(fs.statSync(configPath).mode & 0o777).toBe(RCLONE_CONFIG_MODE);
    // The pair's prior listing came across, so the first pass is not a
    // re-baseline of everything at once.
    const workdir = path.join(root, "rclone", ".cache", "rclone", "bisync");
    expect(fs.readFileSync(path.join(workdir, `${session}.path1.lst`), "utf8")).toBe("prior listing");
    // The daemon's own copy is left exactly where it was.
    expect(fs.existsSync(legacyConfig)).toBe(true);
    expect(fs.existsSync(path.join(legacyBisync, `${session}.path1.lst`))).toBe(true);

    // Once, ever: a second process start finds the markers and imports nothing,
    // so a remote the customer has since disconnected cannot come back.
    resetRcloneConfigPreparationForTests();
    await workspaceRemotesDisconnect({ remoteId: "remote-legacy" });
    getDb()
      .prepare("INSERT INTO workspace_remotes (id, remoteName, provider, createdAt) VALUES (?, ?, ?, ?)")
      .run("remote-legacy-2", "box-global-1234abcd", "box", NOW);
    await workspaceRemoteBrowse({ remoteId: "remote-legacy-2" }).catch(() => undefined);

    expect(parseRcloneConfig(fs.readFileSync(configPath, "utf8")).has("box-global-1234abcd")).toBe(false);
  }, 30_000);
});
