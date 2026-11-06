import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as oldHome from "../config/paths.js";
import {
  PLAYER_ONE_CONFIG_FILENAME,
  PLAYER_ONE_STATE_DIRNAME,
  resolveCanonicalConfigPath,
  resolveConfigHome,
  resolveConfigPath,
  resolveConfigPathCandidate,
  resolveDefaultConfigCandidates,
  resolveStateDir,
} from "./config-path.js";

function readRepoFile(relativeFromRepoRoot: string): string {
  return fs.readFileSync(fileURLToPath(new URL(`../../../${relativeFromRepoRoot}`, import.meta.url)), "utf8");
}

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canon-config-path-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Env with a controlled home and none of the Player One overrides set. */
function envWithHome(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { HOME: home, ...extra } as NodeJS.ProcessEnv;
}

describe("canon config-path: the vocabulary", () => {
  it("is one state dirname and one config filename", () => {
    expect(PLAYER_ONE_STATE_DIRNAME).toBe(".1p");
    expect(PLAYER_ONE_CONFIG_FILENAME).toBe("1p.json");
  });
});

describe("canon config-path: the old home re-exports the canon fact", () => {
  it("config/paths.ts serves the exact canon functions, not copies", () => {
    expect(oldHome.resolveStateDir).toBe(resolveStateDir);
    expect(oldHome.resolveCanonicalConfigPath).toBe(resolveCanonicalConfigPath);
    expect(oldHome.resolveConfigPath).toBe(resolveConfigPath);
    expect(oldHome.resolveConfigPathCandidate).toBe(resolveConfigPathCandidate);
    expect(oldHome.resolveDefaultConfigCandidates).toBe(resolveDefaultConfigCandidates);
  });
});

describe("canon config-path: resolution", () => {
  it("state dir: env override is trimmed and ~-expanded", () => {
    const home = makeTempHome();
    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: "  ~/state  " });
    expect(resolveStateDir(env)).toBe(path.resolve(home, "state"));
  });

  it("state dir: ~/.1p by default, whether or not it exists, and nothing is created", () => {
    const home = makeTempHome();
    const env = envWithHome(home);
    expect(resolveStateDir(env)).toBe(path.join(home, ".1p"));
    expect(fs.existsSync(path.join(home, ".1p"))).toBe(false);
    expect(resolveConfigHome(() => home)).toBe(path.join(home, ".1p"));
  });

  it("state dir: follows PLAYER_ONE_HOME", () => {
    const home = makeTempHome();
    const scoped = makeTempHome();
    expect(resolveStateDir(envWithHome(home, { PLAYER_ONE_HOME: scoped }))).toBe(path.join(scoped, ".1p"));
  });

  it("canonical config path: PLAYER_ONE_CONFIG_PATH is trimmed and ~-expanded (the gateway semantic)", () => {
    const home = makeTempHome();
    const env = envWithHome(home, { PLAYER_ONE_CONFIG_PATH: "  ~/cfg/player-one.json5  " });
    expect(resolveCanonicalConfigPath(env)).toBe(path.resolve(home, "cfg", "player-one.json5"));
  });

  it("canonical config path: <stateDir>/1p.json", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: stateDir });
    expect(resolveCanonicalConfigPath(env)).toBe(path.join(path.resolve(stateDir), "1p.json"));
  });

  it("active config path: the state dir's config when it exists", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: stateDir });
    fs.writeFileSync(path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveConfigPath(env, path.resolve(stateDir))).toBe(path.join(path.resolve(stateDir), "1p.json"));
  });

  it("candidate order: explicit env path short-circuits; the state dir's candidate precedes the config home's", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    const explicitEnv = envWithHome(home, { PLAYER_ONE_CONFIG_PATH: "/explicit/1p.json" });
    expect(resolveDefaultConfigCandidates(explicitEnv)).toEqual([path.resolve("/explicit/1p.json")]);
    expect(resolveDefaultConfigCandidates(explicitEnv, undefined, { includeFallbacksWhenExplicit: true })).toEqual([
      path.resolve("/explicit/1p.json"),
      path.join(home, ".1p", "1p.json"),
    ]);

    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: stateDir });
    expect(resolveDefaultConfigCandidates(env)).toEqual([
      path.join(path.resolve(stateDir), "1p.json"),
      path.join(home, ".1p", "1p.json"),
    ]);
  });

  it("knows no other directory or filename", () => {
    // The ruling: Player One reads only its own names. A tree or a config left
    // under any other name is converted on the host, never read here.
    const home = makeTempHome();
    for (const dir of [".legacy", ".other"]) {
      fs.mkdirSync(path.join(home, dir), { recursive: true });
      fs.writeFileSync(path.join(home, dir, "1p.json"), "{}\n", "utf-8");
    }
    const env = envWithHome(home);
    expect(resolveStateDir(env)).toBe(path.join(home, ".1p"));
    expect(resolveConfigPathCandidate(env)).toBe(path.join(home, ".1p", "1p.json"));
    expect(resolveConfigPath(env)).toBe(path.join(home, ".1p", "1p.json"));
  });
});

// The container preflight (ops/deploy/docker-setup.mjs) runs before the
// runtime, so the config file it seeds is the one a tenant is born with. It
// carries no copy of the config filename: it IMPORTS this module through the
// `state-paths` seam, which the image resolves to the built dist. What is
// pinned here is that it keeps doing so, and its remaining KNOWN divergence,
// so closing it fails here and forces a conscious canon update (defect
// candidate 3 in private-repo/1p/plans/single-source-of-truth/details/config-write-map.md).
describe("canon config-path: container preflight source pin", () => {
  const source = readRepoFile("ops/deploy/docker-setup.mjs");

  it("asks the canon for the config filename rather than hardcoding one", () => {
    expect(source).toContain('from "player-one/plugin-sdk/state-paths"');
    expect(source).toContain("PLAYER_ONE_CONFIG_FILENAME");
    // ONE carve-out, and it is not a naming decision: `SEED_CONFIG` is the
    // path of the shipped seed INSIDE THE IMAGE (that contract lives in
    // platform-tests/unit/docker-setup-seed-config.test.ts).
    const withoutSeed = source.replace(/^const SEED_CONFIG = "[^"]*";$/mu, "");
    expect(withoutSeed).not.toContain(`"${PLAYER_ONE_CONFIG_FILENAME}"`);
    expect(readRepoFile("ops/deploy/start.sh")).toContain("docker-setup.mjs");
  });

  it('PINNED DIVERGENCE: defaults the state dir to "/data/state" (the gateway default is home-derived)', () => {
    expect(source).toContain('process.env.PLAYER_ONE_STATE_DIR || "/data/state"');
  });
});
