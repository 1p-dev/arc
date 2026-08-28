import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as oldHome from "../config/paths.js";
import {
  CONFIG_FILENAME,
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
    const env = envWithHome(home, { OPENCLAW_STATE_DIR: "  ~/state  " });
    expect(resolveStateDir(env)).toBe(path.resolve(home, "state"));
  });

  it("state dir: prefers existing ~/.openclaw, falls back to an existing legacy dir, else the new default", () => {
    const home = makeTempHome();
    const env = envWithHome(home);
    const newDir = path.join(home, NEW_STATE_DIRNAME);
    const legacyDir = path.join(home, LEGACY_STATE_DIRNAMES[0]);

    expect(resolveStateDir(env)).toBe(newDir);

    fs.mkdirSync(legacyDir, { recursive: true });
    expect(resolveStateDir(env)).toBe(legacyDir);

    fs.mkdirSync(newDir, { recursive: true });
    expect(resolveStateDir(env)).toBe(newDir);
  });

  it("canonical config path: OPENCLAW_CONFIG_PATH is trimmed and ~-expanded (the gateway semantic)", () => {
    const home = makeTempHome();
    const env = envWithHome(home, { OPENCLAW_CONFIG_PATH: "  ~/cfg/openclaw.json5  " });
    expect(resolveCanonicalConfigPath(env)).toBe(path.resolve(home, "cfg", "openclaw.json5"));
  });

  it("canonical config path defaults to <stateDir>/openclaw.json", () => {
    const home = makeTempHome();
    const env = envWithHome(home, { OPENCLAW_STATE_DIR: path.join(home, "state") });
    expect(resolveCanonicalConfigPath(env)).toBe(
      path.join(path.resolve(home, "state"), CONFIG_FILENAME),
    );
  });

  it("active config path prefers an existing legacy filename in the state dir", () => {
    const home = makeTempHome();
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const env = envWithHome(home, { OPENCLAW_STATE_DIR: stateDir });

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
    const explicitEnv = envWithHome(home, { OPENCLAW_CONFIG_PATH: "/explicit/openclaw.json" });
    expect(resolveDefaultConfigCandidates(explicitEnv)).toEqual([
      path.resolve("/explicit/openclaw.json"),
    ]);

    const env = envWithHome(home, { OPENCLAW_STATE_DIR: stateDir });
    const resolvedState = path.resolve(stateDir);
    const expected = [
      path.join(resolvedState, CONFIG_FILENAME),
      ...LEGACY_CONFIG_FILENAMES.map((name) => path.join(resolvedState, name)),
      path.join(home, NEW_STATE_DIRNAME, CONFIG_FILENAME),
      ...LEGACY_CONFIG_FILENAMES.map((name) => path.join(home, NEW_STATE_DIRNAME, name)),
      ...LEGACY_STATE_DIRNAMES.flatMap((dir) => [
        path.join(home, dir, CONFIG_FILENAME),
        ...LEGACY_CONFIG_FILENAMES.map((name) => path.join(home, dir, name)),
      ]),
    ];
    expect(resolveDefaultConfigCandidates(env)).toEqual(expected);
  });
});

// The plugin's resolver (plugin/src/openclaw-paths.ts) deliberately cannot
// import this module: a cross-package import would pull plugin code into the
// gateway graph for a pin's worth of value. Pin its copy of the fact by
// source, patch-pin style. The env-override drift the audit recorded (defect
// candidate 2 in planning/single-source-of-truth/config-write-map.md, #647)
// is closed: both overrides are read trimmed, ~-expanded and resolved on both
// sides. The remaining divergence (no legacy candidates plugin-side, defect
// candidate 3) stays pinned AS a divergence until it is ruled.
describe("canon config-path: plugin resolver source pin", () => {
  const source = readRepoFile("plugin/src/openclaw-paths.ts");

  it("agrees on the config filename and the state-dir join", () => {
    expect(source).toContain(`path.join(getStateDir(), "${CONFIG_FILENAME}")`);
  });

  it("agrees on the env variable names and the getStateDir chain", () => {
    expect(source).toContain("process.env.OPENCLAW_CONFIG_PATH?.trim()");
    expect(source).toContain("process.env.OPENCLAW_STATE_DIR?.trim()");
    expect(source).toContain("if (_stateDir) return _stateDir;");
    expect(source).toContain("return getConfigHome();");
  });

  it("agrees that both env overrides are trimmed, ~-expanded and resolved (#647)", () => {
    expect(source).toContain("if (envDir) return resolveUserPath(envDir);");
    expect(source).toContain("if (explicit) return resolveUserPath(explicit);");
    expect(source).toContain("return path.resolve(trimmed.replace(/^~(?=$|[\\\\/])/, resolveHomeDir()));");
  });

  it("PINNED DIVERGENCE: knows no legacy state dirs or config filenames", () => {
    for (const legacy of [...LEGACY_STATE_DIRNAMES, ...LEGACY_CONFIG_FILENAMES]) {
      expect(source).not.toContain(legacy);
    }
  });
});

// The container preflight (plugin/scripts/docker-setup.mjs) runs before any
// TypeScript exists, so it cannot import either. Same pin technique.
describe("canon config-path: container preflight source pin", () => {
  const source = readRepoFile("plugin/scripts/docker-setup.mjs");

  it("agrees on the config filename and the env variable names", () => {
    expect(source).toContain(
      `process.env.OPENCLAW_CONFIG_PATH || path.join(STATE_DIR, "${CONFIG_FILENAME}")`,
    );
  });

  it('PINNED DIVERGENCE: defaults the state dir to "/data/state" (the gateway default is home-derived)', () => {
    expect(source).toContain('process.env.OPENCLAW_STATE_DIR || "/data/state"');
  });

  it("PINNED DIVERGENCE: knows no legacy state dirs or config filenames", () => {
    for (const legacy of [...LEGACY_STATE_DIRNAMES, ...LEGACY_CONFIG_FILENAMES]) {
      expect(source).not.toContain(legacy);
    }
  });
});
