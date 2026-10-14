import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as oldHome from "../config/paths.js";
import {
  CONFIG_FILENAME,
  PLAYER_ONE_CONFIG_FILENAME,
  PLAYER_ONE_STATE_DIRNAME,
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
  setSplitSpellingNoticeEmitterForTests,
} from "./config-path.js";
import { PLAYER_ONE_CONFIG_PATH_ENV, PLAYER_ONE_STATE_DIR_ENV } from "./env-names.js";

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
    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: "  ~/state  " });
    expect(resolveStateDir(env)).toBe(path.resolve(home, "state"));
  });

  it("state dir: prefers existing ~/.1p, falls back to an existing legacy dir, else the Player One default", () => {
    const home = makeTempHome();
    const env = envWithHome(home);
    const newDir = path.join(home, NEW_STATE_DIRNAME);
    const legacyDir = path.join(home, LEGACY_STATE_DIRNAMES[0]);

    // Nothing exists: the fresh-install default is ~/.1p (amended 1.1
    // ruling; a fresh install never learns the old name).
    expect(resolveStateDir(env)).toBe(path.join(home, ".1p"));

    fs.mkdirSync(legacyDir, { recursive: true });
    expect(resolveStateDir(env)).toBe(legacyDir);

    fs.mkdirSync(newDir, { recursive: true });
    expect(resolveStateDir(env)).toBe(newDir);
  });

  it("canonical config path: PLAYER_ONE_CONFIG_PATH is trimmed and ~-expanded (the gateway semantic)", () => {
    const home = makeTempHome();
    const env = envWithHome(home, { PLAYER_ONE_CONFIG_PATH: "  ~/cfg/player-one.json5  " });
    expect(resolveCanonicalConfigPath(env)).toBe(path.resolve(home, "cfg", "player-one.json5"));
  });

  it("canonical config path: 1p.json where it exists, 1p.json for a first write", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: stateDir });
    // Empty state dir: a first write creates the Player One name (amended 1.1).
    fs.mkdirSync(stateDir, { recursive: true });
    expect(resolveCanonicalConfigPath(env)).toBe(path.join(path.resolve(stateDir), "1p.json"));
    // An existing old-named config still wins, untouched.
    fs.writeFileSync(path.join(stateDir, CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveCanonicalConfigPath(env)).toBe(path.join(path.resolve(stateDir), CONFIG_FILENAME));
  });

  it("active config path prefers an existing legacy filename in the state dir", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: stateDir });

    const legacyFile = path.join(stateDir, LEGACY_CONFIG_FILENAMES[0]);
    fs.writeFileSync(legacyFile, "{}\n", "utf-8");
    expect(resolveConfigPath(env, path.resolve(stateDir))).toBe(
      path.join(path.resolve(stateDir), LEGACY_CONFIG_FILENAMES[0]),
    );

    fs.writeFileSync(path.join(stateDir, CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveConfigPath(env, path.resolve(stateDir))).toBe(path.join(path.resolve(stateDir), CONFIG_FILENAME));
  });

  it("candidate order: explicit env path short-circuits; state-dir candidates precede default dirs", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    const explicitEnv = envWithHome(home, { PLAYER_ONE_CONFIG_PATH: "/explicit/1p.json" });
    expect(resolveDefaultConfigCandidates(explicitEnv)).toEqual([path.resolve("/explicit/1p.json")]);

    const env = envWithHome(home, { PLAYER_ONE_STATE_DIR: stateDir });
    const resolvedState = path.resolve(stateDir);
    // The PREFERRED spelling leads on both axes (the 2026-09-02 ruling), and
    // MEMBERSHIP is unchanged: every directory and every filename is still
    // listed, which is what keeps `infra/agent-protected-path.ts` guarding
    // both spellings of the config file. Nothing exists in this fixture, so
    // the preference is the fresh-install one -- Player One first -- and only an
    // EXISTING candidate is ever returned, so order decides nothing here.
    const playerOneFirst = [PLAYER_ONE_CONFIG_FILENAME, CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES];
    const inDir = (dir: string) => playerOneFirst.map((name) => path.join(dir, name));
    const expected = [
      ...inDir(resolvedState),
      ...inDir(path.join(home, PLAYER_ONE_STATE_DIRNAME)),
      ...inDir(path.join(home, NEW_STATE_DIRNAME)),
      ...LEGACY_STATE_DIRNAMES.flatMap((dir) => inDir(path.join(home, dir))),
    ];
    expect(resolveDefaultConfigCandidates(env)).toEqual(expected);
    // Membership, stated separately from order: the guard depends on it.
    expect([...resolveDefaultConfigCandidates(env)].toSorted()).toEqual(
      [
        resolvedState,
        ...[PLAYER_ONE_STATE_DIRNAME, NEW_STATE_DIRNAME, ...LEGACY_STATE_DIRNAMES].map((dir) => path.join(home, dir)),
      ]
        .flatMap((dir) =>
          [CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES, PLAYER_ONE_CONFIG_FILENAME].map((name) => path.join(dir, name)),
        )
        .toSorted(),
    );
  });
});

describe("canon config-path: the split-spelling valve says so out loud", () => {
  afterEach(() => {
    setSplitSpellingNoticeEmitterForTests(null);
  });

  it("names both paths once when the two spellings are distinct real trees", () => {
    const home = makeTempHome();
    const oldDir = path.join(home, NEW_STATE_DIRNAME);
    const playerOneDir = path.join(home, PLAYER_ONE_STATE_DIRNAME);
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(playerOneDir, { recursive: true });
    const lines: string[] = [];
    setSplitSpellingNoticeEmitterForTests((line) => lines.push(line));

    const env = envWithHome(home);
    expect(resolveStateDir(env)).toBe(oldDir);
    // Asked twice, said once. The dedupe set lives on a `Symbol.for` slot
    // rather than a module-scoped one, so a second evaluation of this module
    // (the extension loader's own graph) shares it rather than starting a
    // fresh set. That sharing is not asserted here -- what is asserted is the
    // dedupe itself, which is what keeps a boot journal to one line.
    expect(resolveStateDir(env)).toBe(oldDir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(oldDir);
    expect(lines[0]).toContain(playerOneDir);
    expect(lines[0]).toContain("[player-one-name-split]");
  });

  it("is SILENT on an alias pair, which is the shape it must not fire on", () => {
    // The control: without this the pin above would pass for a notice that
    // fires on every migrated install in the fleet.
    const home = makeTempHome();
    const oldDir = path.join(home, NEW_STATE_DIRNAME);
    fs.mkdirSync(oldDir, { recursive: true });
    fs.symlinkSync(NEW_STATE_DIRNAME, path.join(home, PLAYER_ONE_STATE_DIRNAME));
    const lines: string[] = [];
    setSplitSpellingNoticeEmitterForTests((line) => lines.push(line));

    const env = envWithHome(home);
    expect(resolveStateDir(env)).toBe(path.join(home, PLAYER_ONE_STATE_DIRNAME));
    expect(lines).toEqual([]);
  });

  it("fires for the config FILE pair too, and keeps the old file live", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, NEW_STATE_DIRNAME);
    fs.mkdirSync(stateDir, { recursive: true });
    const live = path.join(stateDir, CONFIG_FILENAME);
    fs.writeFileSync(live, '{"probe":"live"}\n', "utf-8");
    fs.writeFileSync(path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME), "", "utf-8");
    const lines: string[] = [];
    setSplitSpellingNoticeEmitterForTests((line) => lines.push(line));

    const env = envWithHome(home);
    expect(resolveConfigPath(env)).toBe(live);
    expect(resolveCanonicalConfigPath(env)).toBe(live);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(PLAYER_ONE_CONFIG_FILENAME);
  });
});

// The container preflight (ops/deploy/docker-setup.mjs) runs before the
// runtime, so the config file it seeds is the one a tenant is born with. It no
// longer carries a copy of the naming rule: it IMPORTS this module through the
// `state-paths` seam, which the image resolves to the built dist. What is
// pinned here is that it keeps doing so -- and its remaining KNOWN divergences,
// so closing one fails here and forces a conscious canon update (defect
// candidate 3 in planning/single-source-of-truth/config-write-map.md).
describe("canon config-path: container preflight source pin", () => {
  const source = readRepoFile("ops/deploy/docker-setup.mjs");

  it("asks the canon for the config filename rather than hardcoding one", () => {
    expect(source).toContain('from "player-one/plugin-sdk/state-paths"');
    expect(source).toContain("resolveConfigFilenameIn");
    // The hardcode this replaced. A fresh k8s tenant was born on the legacy
    // name because this line ran before the resolver ever did.
    expect(source).not.toContain(`path.join(STATE_DIR, "${CONFIG_FILENAME}")`);
  });

  it('PINNED DIVERGENCE: defaults the state dir to "/data/state" (the gateway default is home-derived)', () => {
    expect(source).toContain('process.env.PLAYER_ONE_STATE_DIR || "/data/state"');
  });

  it("PINNED DIVERGENCE: knows no legacy state dirs or config filenames", () => {
    for (const legacy of [...LEGACY_STATE_DIRNAMES, ...LEGACY_CONFIG_FILENAMES]) {
      expect(source).not.toContain(legacy);
    }
  });

  it("PINNED DIVERGENCE: knows only the Player One spellings, and runs after start.sh maps them", () => {
    // 1.2 flip (2026-09-02): the preflight asks for the Player One names and has no
    // legacy spellings of its own. It does not need them -- ops/deploy/start.sh
    // maps the OpenClaw spellings onto the Easy names before invoking it, and
    // the start.sh env-mapping harness proves that. If the preflight is ever
    // invoked from somewhere that has not mapped, this pin is the reminder.
    // (Names composed from the canon pairs so no legacy literal lands here for
    // a future sweep to flip.)
    for (const legacyName of [PLAYER_ONE_STATE_DIR_ENV.legacy, PLAYER_ONE_CONFIG_PATH_ENV.legacy]) {
      expect(source).not.toContain(legacyName);
    }
    // And no hardcoded Player One config filename either: the preflight imports the
    // constant from the canon, so the fresh-install name has exactly one home.
    //
    // ONE carve-out, and it is not a naming decision: `SEED_CONFIG` is the path
    // of the shipped seed INSIDE THE IMAGE, and the seed is copied to a
    // destination this canon names. `ops/deploy` is copied into the image as a
    // directory, so the seed's basename is read by nothing (that contract lives
    // in platform-tests/unit/docker-setup-seed-config.test.ts). The carve-out
    // cannot make this pin vacuous: if the pattern stops matching, nothing is
    // removed and the assertion fails on the very line it meant to excuse.
    const withoutSeed = source.replace(/^const SEED_CONFIG = "[^"]*";$/mu, "");
    expect(withoutSeed).not.toContain(PLAYER_ONE_CONFIG_FILENAME);
    expect(readRepoFile("ops/deploy/start.sh")).toContain("docker-setup.mjs");
  });
});
