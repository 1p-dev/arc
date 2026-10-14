import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDockerSetupShim, dockerSetupTsxBin } from "../helpers/docker-setup-shim.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let root: string | undefined;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("docker setup config concurrency", () => {
  it("leaves an existing live config byte-exact for the gateway reconciler", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-setup-config-race-"));
    const stateDir = path.join(root, "state");
    const homeDir = path.join(root, "home");
    const configPath = path.join(stateDir, "1p.json");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    for (const marker of [
      ".setup-done",
      ".state-merge-v2.done",
      ".historical-path-recovery-v2.done",
      ".orchestration-db-migrate-v2.done",
    ]) {
      fs.writeFileSync(path.join(stateDir, marker), "fixture\n", "utf8");
    }

    const winner = {
      gateway: { mode: "local" },
      agents: { defaults: { workspace: "~/workspace-main" } },
      env: { vars: { BASE: "kept", EXTERNAL_WINNER: "landed" } },
      logging: { level: "debug" },
    };
    const winnerRaw = `${JSON.stringify(winner, null, 2)}\n`;
    fs.writeFileSync(configPath, winnerRaw, "utf8");
    const before = fs.statSync(configPath, { bigint: true });

    // The child has to resolve the pre-flight's plugin-SDK seams the way the
    // image does (node_modules/player-one -> /app, dist built). A source checkout has
    // neither link nor dist since the plugin's package.json lost its
    // dependencies at the flip, so the spawn gets a temp shim package whose
    // exports re-export the runtime's TS source, run under tsx.
    const scriptDir = createDockerSetupShim(root);
    const result = spawnSync(dockerSetupTsxBin(), [path.join(scriptDir, "docker-setup.mjs")], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: homeDir,
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_STATE_DIR: stateDir,
        PLAYER_ONE_BUNDLED_PLUGIN_ROOT: path.join(root, "bundled"),
      },
      encoding: "utf8",
    });

    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(fs.readFileSync(configPath, "utf8")).toBe(winnerRaw);
    const after = fs.statSync(configPath, { bigint: true });
    expect({ ino: after.ino, mtimeNs: after.mtimeNs, size: after.size }).toEqual({
      ino: before.ino,
      mtimeNs: before.mtimeNs,
      size: before.size,
    });
  });
});
