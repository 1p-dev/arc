import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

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
    const configPath = path.join(stateDir, "openclaw.json");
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

    // The child has to resolve `easy/plugin-sdk/easy-filesystem-migrations`
    // the way the image does (node_modules/easy -> /app, dist built). A source
    // checkout has neither link nor dist since the plugin's package.json lost
    // its dependencies at the flip, so the spawn gets a temp shim package
    // whose export re-exports the gateway's TS source, run under tsx.
    const shimPkg = path.join(root, "shim", "node_modules", "easy");
    fs.mkdirSync(path.join(shimPkg, "plugin-sdk"), { recursive: true });
    fs.writeFileSync(
      path.join(shimPkg, "package.json"),
      JSON.stringify({
        name: "easy",
        type: "module",
        exports: { "./plugin-sdk/easy-filesystem-migrations": "./plugin-sdk/easy-filesystem-migrations.mjs" },
      }),
      "utf8",
    );
    const seamSource = path.join(repoRoot, "easyclaw", "src", "plugin-sdk", "easy-filesystem-migrations.ts");
    fs.writeFileSync(
      path.join(shimPkg, "plugin-sdk", "easy-filesystem-migrations.mjs"),
      `export * from ${JSON.stringify(String(new URL(`file://${seamSource}`)))};\n`,
      "utf8",
    );
    // The script must sit under the shim's node_modules scope to resolve it.
    const scriptDir = path.join(root, "shim");
    for (const f of ["docker-setup.mjs", "pin-bundled-plugins.mjs"]) {
      fs.copyFileSync(path.join(repoRoot, "plugin", "scripts", f), path.join(scriptDir, f));
    }
    const tsxBin = path.join(repoRoot, "easyclaw", "node_modules", ".bin", "tsx");
    const scriptPath = path.join(scriptDir, "docker-setup.mjs");
    const result = spawnSync(tsxBin, [scriptPath], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: homeDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_BUNDLED_PLUGIN_ROOT: path.join(root, "bundled"),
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
