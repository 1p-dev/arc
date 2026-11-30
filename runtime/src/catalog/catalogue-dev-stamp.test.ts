/**
 * A host build of main serves every row its code supports, and a host build
 * off main serves only what its version allows (T-3b8e6c1d4f27).
 *
 * mai runs main, but `build-on-host.sh` takes the stamp's base from
 * `git describe --abbrev=0`, the release tag fewest commits away. v4.0.44 and
 * v4.0.45 were cut on a hotfix line and merged back, so mai stamped
 * `4.0.43-dev.<UTC>.<sha>`, and the catalogue floor dropped every row floored
 * at 4.0.45. The floor now reads that `.<sha>` shape as "runs main". So the
 * deploy gives it only to a commit on main's first-parent line; a hotfix or
 * lane commit, merged back or not, is stamped `<base>-dev.<UTC>+<sha>`, which
 * the floor compares by number.
 *
 * These cases run the script's own git-sync check and stamp lines against a
 * fixture repo shaped like the real tags, then hand the stamp to the floor and
 * to the Settings "last built" date.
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

function cut(re: RegExp, what: string): string {
  const match = re.exec(script);
  if (!match) {
    throw new Error(`${what} not found in build-on-host.sh`);
  }
  return match[0];
}

/** The git sync's on-main check, and the lines that compute the stamp. */
const onMainFunction = cut(/^build_commit_on_main\(\) \{\n[\s\S]*?^\}\n/m, "build_commit_on_main()");
const onMainLines = cut(/^BUILD_ON_MAIN=0\n[\s\S]*?^fi\n/m, "the BUILD_ON_MAIN lines");
const stampLines = cut(/^ {2}build_commit=.*\n(?:.*\n)*? {2}stamp="\$\{DEPLOY_VERSION:-.*\n/m, "the stamp lines");

let repo = "";

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
}

function commit(message: string): string {
  git("commit", "-q", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}

/** The stamp a deploy of the fixture's HEAD computes, with main's tip at `mainRef` ("" if none). */
function deployStamp(mainRef = "refs/heads/main"): string {
  const program = `set -uo pipefail\n${onMainFunction}DEPLOY_MAIN_REF="$1"\n${onMainLines}${stampLines}printf '%s\\n' "$stamp"`;
  return execFileSync("bash", ["-c", program, "_", mainRef], {
    cwd: repo,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: repo, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function shortHead(): string {
  return git("rev-parse", "--short", "HEAD");
}

/** The M.D.HHMM date the Settings page should show for a stamp's UTC part. */
function expectedDate(stamp: string): string {
  const utc = /-dev\.(\d{12})[.+]/.exec(stamp)?.[1] ?? "";
  expect(utc).toHaveLength(12);
  return `${Number(utc.slice(4, 6))}.${Number(utc.slice(6, 8))}.${utc.slice(8, 10)}${utc.slice(10, 12)}`;
}

// Shaped like the real history: v4.0.44 and v4.0.45 cut on a hotfix line off
// v4.0.42, main going on to tag v4.0.43, then the hotfix line merged back. A
// later hotfix commit off v4.0.45 stays off main.
//
// main: m1 (v4.0.42) - m2 - m3 - m4 - m5 (v4.0.43) - merge - m6 (main build)
//          \                                         /
//           hotfix (v4.0.44) - micro (v4.0.45) ------
//                                     \
//                                      later-hotfix (off-main build)
let mainBuild = "";
let offMainBuild = "";
let mergedHotfix = "";

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-dev-stamp-"));
  git("init", "-q", "-b", "main");
  commit("m1");
  git("tag", "v4.0.42");
  git("switch", "-q", "-c", "hotfix");
  commit("hotfix");
  git("tag", "v4.0.44");
  const micro = commit("micro");
  mergedHotfix = micro;
  git("tag", "-a", "v4.0.45", "-m", "4.0.45");
  git("switch", "-q", "main");
  for (const n of ["m2", "m3", "m4", "m5"]) {
    commit(n);
  }
  git("tag", "v4.0.43");
  git("merge", "-q", "--no-ff", "-m", "merge the hotfix line back", "hotfix");
  mainBuild = commit("m6");
  git("tag", "voice-v0.3.84");
  git("switch", "-q", "-c", "later-hotfix", micro);
  offMainBuild = commit("a hotfix after 4.0.45, not on main");
});

afterAll(() => {
  if (repo) {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

describe("a deploy of main past a side-tagged release", () => {
  beforeAll(() => {
    git("switch", "-q", "--detach", mainBuild);
  });

  it("is stamped from the older tag, with the `.<sha>` shape", () => {
    expect(deployStamp()).toMatch(new RegExp(`^4\\.0\\.43-dev\\.\\d{12}\\.${shortHead()}$`));
  });

  it("satisfies a 4.0.45 floor, and the next one", () => {
    const stamp = deployStamp();
    expect(runtimeSatisfiesMinimum(stamp, "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum(stamp, "4.0.46")).toBe(true);
  });

  it("keeps the Settings 'last built' date readable", () => {
    const stamp = deployStamp();
    expect(devDateFromStamp(stamp)).toBe(expectedDate(stamp));
  });

  it("while a release of the older tag still drops the row", () => {
    expect(runtimeSatisfiesMinimum("4.0.43", "4.0.45")).toBe(false);
  });
});

describe("a deploy of a hotfix commit off main", () => {
  beforeAll(() => {
    git("switch", "-q", "--detach", offMainBuild);
  });

  it("is stamped with the `+<sha>` shape", () => {
    expect(deployStamp()).toMatch(new RegExp(`^4\\.0\\.45-dev\\.\\d{12}\\+${shortHead()}$`));
  });

  it("is held to its own version: no row floored at the next release", () => {
    const stamp = deployStamp();
    expect(runtimeSatisfiesMinimum(stamp, "4.0.45")).toBe(true);
    expect(runtimeSatisfiesMinimum(stamp, "4.0.46")).toBe(false);
  });

  it("keeps the Settings 'last built' date readable", () => {
    const stamp = deployStamp();
    expect(devDateFromStamp(stamp)).toBe(expectedDate(stamp));
  });
});

describe("a deploy of a hotfix commit merged back into main", () => {
  beforeAll(() => {
    git("switch", "-q", "--detach", mergedHotfix);
  });

  it("is an ancestor of main but not on its first-parent line", () => {
    expect(() => git("merge-base", "--is-ancestor", mergedHotfix, "main")).not.toThrow();
    expect(git("rev-list", "--first-parent", "main").split("\n")).not.toContain(mergedHotfix);
  });

  it("is stamped with the `+<sha>` shape and held to its own version", () => {
    const stamp = deployStamp();
    expect(stamp).toMatch(new RegExp(`^4\\.0\\.45-dev\\.\\d{12}\\+${shortHead()}$`));
    expect(runtimeSatisfiesMinimum(stamp, "4.0.46")).toBe(false);
  });
});

describe("when the sync could not read main", () => {
  it("counts the build as off main, even a commit on main", () => {
    git("switch", "-q", "--detach", mainBuild);
    const stamp = deployStamp("");
    expect(stamp).toMatch(new RegExp(`^4\\.0\\.43-dev\\.\\d{12}\\+${shortHead()}$`));
    expect(runtimeSatisfiesMinimum(stamp, "4.0.45")).toBe(false);
    expect(deployStamp("refs/deploy/sync-0/missing")).toMatch(/\+/);
  });
});
