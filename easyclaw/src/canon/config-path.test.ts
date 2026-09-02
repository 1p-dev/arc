import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as oldHome from "../config/paths.js";
import { EASY_CONFIG_PATH_ENV, EASY_STATE_DIR_ENV } from "./env-names.js";
import {
  CONFIG_FILENAME,
  EASY_CONFIG_FILENAME,
  EASY_STATE_DIRNAME,
  LEGACY_CONFIG_FILENAMES,
  LEGACY_STATE_DIRNAMES,
  NEW_STATE_DIRNAME,
  resolveCanonicalConfigPath,
  resolveConfigPath,
  resolveConfigPathCandidate,
  resolveDefaultConfigCandidates,
  resolveLegacyStateDir,
  resolveLegacyStateDirs,
  resolveNewStateDir,
  resolveStateDir,
} from "./config-path.js";

function readRepoFile(relativeFromRepoRoot: string): string {
  return fs.readFileSync(
    fileURLToPath(new URL(`../../../${relativeFromRepoRoot}`, import.meta.url)),
    "utf8",
  );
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

/** Env with a controlled home and none of the openclaw overrides set. */
function envWithHome(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { HOME: home, ...extra } as NodeJS.ProcessEnv;
}

describe("canon config-path: the old home re-exports the canon fact", () => {
  it("config/paths.ts serves the exact canon functions, not copies", () => {
    expect(oldHome.resolveStateDir).toBe(resolveStateDir);
    expect(oldHome.resolveCanonicalConfigPath).toBe(resolveCanonicalConfigPath);
    expect(oldHome.resolveConfigPath).toBe(resolveConfigPath);
    expect(oldHome.resolveConfigPathCandidate).toBe(resolveConfigPathCandidate);
    expect(oldHome.resolveDefaultConfigCandidates).toBe(resolveDefaultConfigCandidates);
    expect(oldHome.resolveLegacyStateDir).toBe(resolveLegacyStateDir);
    expect(oldHome.resolveLegacyStateDirs).toBe(resolveLegacyStateDirs);
    expect(oldHome.resolveNewStateDir).toBe(resolveNewStateDir);
  });
});

describe("canon config-path: pre-canon behaviour pinned", () => {
  it("state dir: env override is trimmed and ~-expanded", () => {
    const home = makeTempHome();
    const env = envWithHome(home, { EASY_STATE_DIR: "  ~/state  " });
    expect(resolveStateDir(env)).toBe(path.resolve(home, "state"));
  });

  it("state dir: prefers existing ~/.openclaw, falls back to an existing legacy dir, else the Easy default", () => {
    const home = makeTempHome();
    const env = envWithHome(home);
    const newDir = path.join(home, NEW_STATE_DIRNAME);
    const legacyDir = path.join(home, LEGACY_STATE_DIRNAMES[0]);

    // Nothing exists: the fresh-install default is ~/.easy (amended 1.1
    // ruling; a fresh install never learns the old name).
    expect(resolveStateDir(env)).toBe(path.join(home, ".easy"));

    fs.mkdirSync(legacyDir, { recursive: true });
    expect(resolveStateDir(env)).toBe(legacyDir);

    fs.mkdirSync(newDir, { recursive: true });
    expect(resolveStateDir(env)).toBe(newDir);
  });

  it("canonical config path: EASY_CONFIG_PATH is trimmed and ~-expanded (the gateway semantic)", () => {
    const home = makeTempHome();
    const env = envWithHome(home, { EASY_CONFIG_PATH: "  ~/cfg/openclaw.json5  " });
    expect(resolveCanonicalConfigPath(env)).toBe(path.resolve(home, "cfg", "openclaw.json5"));
  });

  it("canonical config path: openclaw.json where it exists, easy.json for a first write", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    const env = envWithHome(home, { EASY_STATE_DIR: stateDir });
    // Empty state dir: a first write creates the Easy name (amended 1.1).
    fs.mkdirSync(stateDir, { recursive: true });
    expect(resolveCanonicalConfigPath(env)).toBe(
      path.join(path.resolve(stateDir), "easy.json"),
    );
    // An existing old-named config still wins, untouched.
    fs.writeFileSync(path.join(stateDir, CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveCanonicalConfigPath(env)).toBe(
      path.join(path.resolve(stateDir), CONFIG_FILENAME),
    );
  });

  it("active config path prefers an existing legacy filename in the state dir", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const env = envWithHome(home, { EASY_STATE_DIR: stateDir });

    const legacyFile = path.join(stateDir, LEGACY_CONFIG_FILENAMES[0]);
    fs.writeFileSync(legacyFile, "{}\n", "utf-8");
    expect(resolveConfigPath(env, path.resolve(stateDir))).toBe(
      path.join(path.resolve(stateDir), LEGACY_CONFIG_FILENAMES[0]),
    );

    fs.writeFileSync(path.join(stateDir, CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveConfigPath(env, path.resolve(stateDir))).toBe(
      path.join(path.resolve(stateDir), CONFIG_FILENAME),
    );
  });

  it("candidate order: explicit env path short-circuits; state-dir candidates precede default dirs", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    const explicitEnv = envWithHome(home, { EASY_CONFIG_PATH: "/explicit/openclaw.json" });
    expect(resolveDefaultConfigCandidates(explicitEnv)).toEqual([
      path.resolve("/explicit/openclaw.json"),
    ]);

    const env = envWithHome(home, { EASY_STATE_DIR: stateDir });
    const resolvedState = path.resolve(stateDir);
    // R1 stage 1 appends the Easy names at the END of both axes: an older name
    // present always wins, so a stray `~/.easy` or `easy.json` cannot displace
    // a real install. Only an EXISTING candidate is ever returned, so on an
    // install without the Easy names this list answers as it always did.
    const filenames = [CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES, EASY_CONFIG_FILENAME];
    const inDir = (dir: string) => filenames.map((name) => path.join(dir, name));
    const expected = [
      ...inDir(resolvedState),
      ...inDir(path.join(home, NEW_STATE_DIRNAME)),
      ...LEGACY_STATE_DIRNAMES.flatMap((dir) => inDir(path.join(home, dir))),
      ...inDir(path.join(home, EASY_STATE_DIRNAME)),
    ];
    expect(resolveDefaultConfigCandidates(env)).toEqual(expected);
  });
});

// The container preflight (plugin/scripts/docker-setup.mjs) runs before any
// TypeScript exists, so it cannot import this module. Pin its copy of the fact
// by source, patch-pin style, including its KNOWN divergences -- so closing a
// divergence fails here and forces a conscious canon update (defect candidate 3
// in planning/single-source-of-truth/config-write-map.md).
describe("canon config-path: container preflight source pin", () => {
  const source = readRepoFile("plugin/scripts/docker-setup.mjs");

  it("agrees on the config filename and the env variable names", () => {
    expect(source).toContain(
      `process.env.EASY_CONFIG_PATH || path.join(STATE_DIR, "${CONFIG_FILENAME}")`,
    );
  });

  it('PINNED DIVERGENCE: defaults the state dir to "/data/state" (the gateway default is home-derived)', () => {
    expect(source).toContain('process.env.EASY_STATE_DIR || "/data/state"');
  });

  it("PINNED DIVERGENCE: knows no legacy state dirs or config filenames", () => {
    for (const legacy of [...LEGACY_STATE_DIRNAMES, ...LEGACY_CONFIG_FILENAMES]) {
      expect(source).not.toContain(legacy);
    }
  });

  it("PINNED DIVERGENCE: knows only the Easy spellings, and runs after start.sh maps them", () => {
    // 1.2 flip (2026-09-02): the preflight asks for the Easy names and has no
    // legacy spellings of its own. It does not need them -- ops/deploy/start.sh
    // maps the OpenClaw spellings onto the Easy names before invoking it, and
    // the start.sh env-mapping harness proves that. If the preflight is ever
    // invoked from somewhere that has not mapped, this pin is the reminder.
    // (Names composed from the canon pairs so no legacy literal lands here for
    // a future sweep to flip.)
    for (const legacyName of [EASY_STATE_DIR_ENV.legacy, EASY_CONFIG_PATH_ENV.legacy]) {
      expect(source).not.toContain(legacyName);
    }
    expect(source).not.toContain(EASY_CONFIG_FILENAME);
    expect(readRepoFile("ops/deploy/start.sh")).toContain("docker-setup.mjs");
  });
});
