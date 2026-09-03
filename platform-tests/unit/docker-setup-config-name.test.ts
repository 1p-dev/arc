import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDockerSetupShim, dockerSetupTsxBin } from "../helpers/docker-setup-shim.js";
import { resolveContainerConfigFile } from "../../plugin/scripts/docker-setup.mjs";

/**
 * The container pre-flight's config-file NAME decision.
 *
 * `plugin/scripts/docker-setup.mjs` seeds a config before any gateway exists,
 * so the name it picks is the name a tenant is born with and keeps: the
 * gateway's own resolver runs afterwards, finds that file, and agrees with it.
 * The rule is the canon's (`runtime/src/canon/config-path.ts`) and the plan's
 * 1.1 ruling: an install that already has a config keeps the name it has, a
 * genuinely fresh install is born on the Easy name, and an explicit
 * `EASY_CONFIG_PATH` always wins.
 *
 * Until 2026-09-03 the preflight hardcoded `<stateDir>/openclaw.json`, so a
 * fresh k8s tenant was born on the legacy name whatever the resolver would have
 * chosen. These are the cases that must never regress -- and the existing-install
 * ones matter most: getting them wrong renames a live tenant's config on the
 * boot after an upgrade, which the 1.1 ruling forbids outright.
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
  const configDir = path.join(homeDir, ".openclaw");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  return { stateDir, configDir, homeDir };
}

describe("docker-setup: which config file a container seeds", () => {
  it("is born on the Easy name when NOTHING exists in either root", () => {
    const { stateDir, configDir } = makeRoots();
    expect(resolveContainerConfigFile({ env: {}, stateDir, configDir })).toBe(
      path.join(stateDir, "easy.json"),
    );
  });

  it("keeps the old name when the state dir already holds an old-named config", () => {
    const { stateDir, configDir } = makeRoots();
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}\n", "utf8");
    expect(resolveContainerConfigFile({ env: {}, stateDir, configDir })).toBe(
      path.join(stateDir, "openclaw.json"),
    );
  });

  it("keeps the old name when only the LEGACY HOME tree holds a config", () => {
    // The marker-less split shape (the 1.1 census's F3): the state dir is empty
    // and the install's only config sits in ~/.openclaw. That is an EXISTING
    // install, so mergeStateTreesOnce must promote it under the name it already
    // has rather than inventing an Easy-named twin for it.
    const { stateDir, configDir } = makeRoots();
    fs.writeFileSync(path.join(configDir, "openclaw.json"), "{}\n", "utf8");
    expect(resolveContainerConfigFile({ env: {}, stateDir, configDir })).toBe(
      path.join(stateDir, "openclaw.json"),
    );
  });

  it("stays on the Easy name once an Easy-named config exists (idempotent)", () => {
    const { stateDir, configDir } = makeRoots();
    fs.writeFileSync(path.join(stateDir, "easy.json"), "{}\n", "utf8");
    expect(resolveContainerConfigFile({ env: {}, stateDir, configDir })).toBe(
      path.join(stateDir, "easy.json"),
    );
  });

  it("honours EASY_CONFIG_PATH over both roots", () => {
    const { stateDir, configDir } = makeRoots();
    const explicit = path.join(String(root), "elsewhere", "pinned.json");
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}\n", "utf8");
    expect(
      resolveContainerConfigFile({ env: { EASY_CONFIG_PATH: explicit }, stateDir, configDir }),
    ).toBe(explicit);
  });
});

/**
 * The decision, exercised through the real script rather than through its
 * exported function. The F3 shape is the one with teeth: an existing install
 * whose only config is in the home tree must be promoted into the state dir
 * under its OWN name, so a live tenant is never renamed by an upgrade.
 */
describe("docker-setup: the whole preflight over a legacy-home-only install", () => {
  it("promotes the home config into the state dir under the old name", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-setup-f3-"));
    const stateDir = path.join(root, "state");
    const homeDir = path.join(root, "home");
    const configDir = path.join(homeDir, ".openclaw");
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
    const homeConfig = path.join(configDir, "openclaw.json");
    const raw = `${JSON.stringify({ gateway: { mode: "local" } }, null, 2)}\n`;
    fs.writeFileSync(homeConfig, raw, "utf8");

    // The child resolves `easy/plugin-sdk/*` the way the image does
    // (node_modules/easy -> /app, dist built). A source checkout has neither,
    // so the spawn gets a temp shim package whose exports re-export the
    // gateway's TS source, run under tsx.
    const scriptDir = createDockerSetupShim(root);
    const result = spawnSync(
      dockerSetupTsxBin(),
      [path.join(scriptDir, "docker-setup.mjs")],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: homeDir,
          EASY_CONFIG_PATH: "",
          EASY_STATE_DIR: stateDir,
          OPENCLAW_BUNDLED_PLUGIN_ROOT: path.join(root, "bundled"),
        },
        encoding: "utf8",
      },
    );

    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    // The promotion above is this fixture's own control: the state dir was
    // written to in this very run, so the absence below is a decision and not
    // an unwritable directory.
    expect(fs.readFileSync(path.join(stateDir, "openclaw.json"), "utf8")).toBe(raw);
    expect(fs.existsSync(path.join(stateDir, "easy.json"))).toBe(false);
  });
});
