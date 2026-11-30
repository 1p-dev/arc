/**
 * A host build of main serves every row its code supports (T-3b8e6c1d4f27).
 *
 * mai runs main, but `build-on-host.sh` takes the stamp's base from
 * `git describe --abbrev=0`, the release tag fewest commits away. v4.0.44 and
 * v4.0.45 were cut on a hotfix line and merged back, so mai stamped
 * `4.0.43-dev.<UTC>.<sha>`, and the catalogue floor dropped every row floored
 * at 4.0.45. These cases run the script's own stamp lines against a fixture
 * repo shaped like the real tags, then hand the stamp to the floor and to the
 * Settings "last built" date.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { devDateFromStamp } from "../platform/component-versions.js";
import { runtimeSatisfiesMinimum } from "./catalogue-format.js";

vi.mock("../knowledge/fold-manager.js", () => ({
  foldStatus: () => ({ configured: false }),
  foldHealth: async () => ({}),
}));
vi.mock("../search/search-indexer.js", () => ({
  getSearchIndexerStatus: () => undefined,
}));

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = fs.readFileSync(path.join(repoRoot, "scripts", "deploy", "remote", "build-on-host.sh"), "utf8");

/** The deploy's own lines that compute the stamp, from `build_commit=` to `stamp=`. */
function stampLines(): string {
  const match = /^ {2}build_commit=.*\n(?:.*\n)*? {2}stamp="\$\{DEPLOY_VERSION:-.*\n/m.exec(script);
  if (!match) {
    throw new Error("the stamp lines were not found in build-on-host.sh");
  }
  return match[0];
}

let repo = "";

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
}

function commit(message: string): void {
  git("commit", "-q", "--allow-empty", "-m", message);
}

/** The stamp a deploy of the fixture's HEAD computes. */
function deployStamp(): string {
  return execFileSync("bash", ["-c", `set -uo pipefail\n${stampLines()}printf '%s\\n' "$stamp"`], {
    cwd: repo,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: repo, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

// Shaped like the real history: v4.0.44 and v4.0.45 cut on a hotfix line off
// v4.0.42, main going on to tag v4.0.43, then the hotfix line merged back.
//
// main: m1 (v4.0.42) - m2 - m3 - m4 - m5 (v4.0.43) - merge - m6 (the build)
//          \                                         /
//           hotfix (v4.0.44) - micro (v4.0.45) ------
beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-dev-stamp-"));
  git("init", "-q", "-b", "main");
  commit("m1");
  git("tag", "v4.0.42");
  git("switch", "-q", "-c", "hotfix");
  commit("hotfix");
  git("tag", "v4.0.44");
  commit("micro");
  git("tag", "-a", "v4.0.45", "-m", "4.0.45");
  git("switch", "-q", "main");
  for (const n of ["m2", "m3", "m4", "m5"]) {
    commit(n);
  }
  git("tag", "v4.0.43");
  git("merge", "-q", "--no-ff", "-m", "merge the hotfix line back", "hotfix");
  commit("m6");
  git("tag", "voice-v0.3.84");
});

afterAll(() => {
  if (repo) {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

describe("a deploy of main past a side-tagged release", () => {
  it("is stamped from the older tag, as on mai", () => {
    const short = git("rev-parse", "--short", "HEAD");
    expect(deployStamp()).toMatch(new RegExp(`^4\\.0\\.43-dev\\.\\d{12}\\.${short}$`));
  });

  it("still satisfies a 4.0.45 floor, and the next one", () => {
    const stamp = deployStamp();
    expect(runtimeSatisfiesMinimum(stamp, "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum(stamp, "4.0.46")).toBe(true);
  });

  it("keeps the Settings 'last built' date readable", () => {
    const stamp = deployStamp();
    const utc = /-dev\.(\d{12})\./.exec(stamp)?.[1] ?? "";
    expect(utc).toHaveLength(12);
    expect(devDateFromStamp(stamp)).toBe(
      `${Number(utc.slice(4, 6))}.${Number(utc.slice(6, 8))}.${utc.slice(8, 10)}${utc.slice(10, 12)}`,
    );
  });

  it("while a release of the older tag still drops the row", () => {
    expect(runtimeSatisfiesMinimum("4.0.43", "4.0.45")).toBe(false);
  });
});
