import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDockerSetupShim, dockerSetupTsxBin } from "../helpers/docker-setup-shim.js";
import { resolveContainerConfigFile } from "../../ops/deploy/docker-setup.mjs";

/**
 * The container pre-flight's config-file decision.
 *
 * `ops/deploy/docker-setup.mjs` seeds a config before any runtime exists; the
 * runtime's own resolver runs afterwards, finds that file, and agrees with it.
 * The name is the canon's (`runtime/src/canon/config-path.ts`), and an explicit
 * `PLAYER_ONE_CONFIG_PATH` always wins.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let root: string | undefined;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A container-shaped pair of roots: the env-pinned state dir and the home tree. */
function makeRoots(): { stateDir: string; configDir: string; homeDir: string } {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-setup-config-name-"));
  const stateDir = path.join(root, "state");
  const homeDir = path.join(root, "home");
  const configDir = path.join(homeDir, ".1p");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  return { stateDir, configDir, homeDir };
}

describe("docker-setup: which config file a container seeds", () => {
  it("is the canon's config filename in the state dir", () => {
    const { stateDir, configDir } = makeRoots();
    expect(resolveContainerConfigFile({ env: {}, stateDir, configDir })).toBe(path.join(stateDir, "1p.json"));
  });

  it("honours PLAYER_ONE_CONFIG_PATH", () => {
    const { stateDir, configDir } = makeRoots();
    const explicit = path.join(String(root), "elsewhere", "pinned.json");
    fs.writeFileSync(path.join(stateDir, "1p.json"), "{}\n", "utf8");
    expect(
      resolveContainerConfigFile({ env: { PLAYER_ONE_CONFIG_PATH: explicit }, stateDir, configDir }),
    ).toBe(explicit);
  });
});

/**
 * The decision, exercised through the real script rather than through its
 * exported function: an install whose only config is in the home tree has it
 * promoted into the state dir.
 */
describe("docker-setup: the whole preflight over a home-only install", () => {
  it("promotes the home config into the state dir", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-setup-f3-"));
    const stateDir = path.join(root, "state");
    const homeDir = path.join(root, "home");
    const configDir = path.join(homeDir, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });

    // Everything except the state-tree merge is already done, so the spawn
    // exercises exactly the branch under test.
    for (const marker of [
      ".setup-done",
      ".historical-path-recovery-v2.done",
      ".orchestration-db-migrate-v2.done",
    ]) {
      fs.writeFileSync(path.join(stateDir, marker), "fixture\n", "utf8");
    }
    const homeConfig = path.join(configDir, "1p.json");
    const raw = `${JSON.stringify({ gateway: { mode: "local" } }, null, 2)}\n`;
    fs.writeFileSync(homeConfig, raw, "utf8");

    // The child resolves `player-one/plugin-sdk/*` the way the image does
    // (node_modules/player-one -> /app, dist built). A source checkout has neither,
    // so the spawn gets a temp shim package whose exports re-export the
    // runtime's TS source, run under tsx.
    const scriptDir = createDockerSetupShim(root);
    const result = spawnSync(
      dockerSetupTsxBin(),
      [path.join(scriptDir, "docker-setup.mjs")],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: homeDir,
          PLAYER_ONE_CONFIG_PATH: "",
          PLAYER_ONE_STATE_DIR: stateDir,
          PLAYER_ONE_BUNDLED_PLUGIN_ROOT: path.join(root, "bundled"),
        },
        encoding: "utf8",
      },
    );

    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(fs.readFileSync(path.join(stateDir, "1p.json"), "utf8")).toBe(raw);
  });
});
