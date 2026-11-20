/**
 * The dated config copies `site_admin` keeps under `config-backups/` are
 * owner-only. Each is a whole config, and other users on the machine could
 * traverse the state dir (then including the per-agent runtime principals, now
 * retired): host.example.com and mai had the folder at 0775 with 0664 copies, so any of
 * them could list it and read old configs.
 *
 * Real config file and a real write over a temporary state dir.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv } from "../../test-utils/env.js";
import { mutateConfigSafely } from "./site-admin.js";

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let backups: string;

function mode(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

async function writeOnce(): Promise<string> {
  const result = await mutateConfigSafely((config) => {
    config.agents.list[0].name = "Main";
  });
  expect(result).toMatchObject({ ok: true });
  const backup = result.ok ? result.backup : null;
  expect(backup).toBeTruthy();
  return backup as string;
}

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-backup-modes-"));
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  const configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  const config = { agents: { list: [{ id: "main", default: true, workspace: path.join(root, "ws-main") }] } };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  backups = path.join(process.env.PLAYER_ONE_STATE_DIR, "config-backups");
});

afterEach(() => {
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("site_admin config backups", () => {
  it("creates the folder 0700 and the copy 0600", async () => {
    const backup = await writeOnce();

    expect(path.dirname(backup)).toBe(backups);
    expect(mode(backups)).toBe(0o700);
    expect(mode(backup)).toBe(0o600);
  });

  it("closes a folder an older build left open", async () => {
    // The hosts' shape: the folder at 0775 holding an old 0664 copy. The
    // write does not touch old copies; the closed folder is what keeps them
    // from other users.
    fs.mkdirSync(backups);
    fs.chmodSync(backups, 0o775);
    const old = path.join(backups, "player-one.2026-07-04T16-29-01-047Z.bak.json");
    fs.writeFileSync(old, "{}\n");
    fs.chmodSync(old, 0o664);

    const backup = await writeOnce();

    expect(mode(backups)).toBe(0o700);
    expect(mode(backup)).toBe(0o600);
  });
});
