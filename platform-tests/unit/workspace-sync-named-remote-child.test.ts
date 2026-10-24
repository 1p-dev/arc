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
import { resetRcloneChildStateForTests } from "../../runtime/src/workspaces/rclone-child.js";
import {
  parseRcloneConfig,
  RCLONE_CONFIG_MODE,
  resetRcloneConfigPreparationForTests,
} from "../../runtime/src/workspaces/rclone-config.js";
import {
  handleWorkspaceOAuthCallback,
  workspaceRemoteBrowse,
  workspaceRemotesDisconnect,
  workspaceRemoteSize,
  workspaceSyncMount,
} from "../../runtime/src/workspaces/sync.js";

/**
 * A named remote, connected and then synced, with the gateway running rclone
 * itself and no daemon anywhere.
 *
 * This is the gap that kept the sidecar alive after 2026-09-13. Google Drive is
 * configless -- its remote is a connection string in the argv of a child -- so
 * the first cut of the child path was complete for Drive-only tenants and
 * useless for everybody else: Dropbox, OneDrive, Box and the form providers
 * need a config file with a token in it, and the only one that existed belonged
 * to the daemon's container.
 *
 * The pass here is Box: the one OAuth provider with no `remoteParams` hook, so
 * the connection is one token exchange and nothing else, and what is being
 * tested is the config file rather than a provider's quirks.
 */

const NOW = "2026-09-13T10:00:00.000Z";
// The connect service exchanges the code; the instance never calls Box itself (#75).
const BOX_TOKEN_URL = "https://connect.example.dev/token/box";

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

/** The state the relay hands back: base64url of `{payload: <session id>}`. */
function relayState(sessionId: string): string {
  return Buffer.from(JSON.stringify({ payload: sessionId }), "utf-8").toString("base64url");
}

async function connectBox(): Promise<{ remoteId: string; remoteName: string }> {
  const sessionId = "session-box-1";
  getDb()
    .prepare(
      "INSERT INTO oauth_sessions (id, provider, jobId, returnUrl, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(sessionId, "box", null, "https://gateway.example/done", "pending", NOW);

  vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input);
    if (url.startsWith(BOX_TOKEN_URL)) {
      return new Response(
        JSON.stringify({
          access_token: "box-access-token", // secret-scan-ok: fixture
          refresh_token: "box-refresh-token", // secret-scan-ok: fixture
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const result = await handleWorkspaceOAuthCallback({ code: "auth-code", state: relayState(sessionId) });
  expect(result.statusCode).toBe(200);

  const row = getDb().prepare("SELECT id, remoteName FROM workspace_remotes").get() as {
    id: string;
    remoteName: string;
  };
  return { remoteId: row.id, remoteName: row.remoteName };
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
  process.env.PLAYER_ONE_CONNECT_URL = "https://connect.example.dev";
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
  it("connects into the gateway's own config, then browses, sizes and syncs as a child", async () => {
    const { remoteId, remoteName } = await connectBox();

    // 1. Connect wrote the section the daemon's config/create would have.
    const sections = parseRcloneConfig(fs.readFileSync(configPath, "utf8"));
    const section = sections.get(remoteName);
    expect(section?.type).toBe("box");
    expect(section?.token_url).toBe(BOX_TOKEN_URL);
    expect(section?.client_secret).toBeUndefined();
    expect(JSON.parse(section?.token ?? "{}")).toMatchObject({
      access_token: "box-access-token", // secret-scan-ok: fixture
      refresh_token: "box-refresh-token", // secret-scan-ok: fixture
    });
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
    // The token stays in the file. A command line is world-readable in /proc.
    expect(lsjson.join(" ")).not.toContain("box-access-token");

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
    expect(bisync.join(" ")).not.toContain("box-access-token");
  }, 30_000);

  it("takes the token off the disk when the account is disconnected", async () => {
    const { remoteId, remoteName } = await connectBox();
    expect(fs.readFileSync(configPath, "utf8")).toContain(remoteName);

    await workspaceRemotesDisconnect({ remoteId });

    const text = fs.readFileSync(configPath, "utf8");
    expect(text).not.toContain(remoteName);
    // Not merely unlinked from the parse: the bytes are gone.
    expect(text).not.toContain("box-refresh-token");
  }, 30_000);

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
