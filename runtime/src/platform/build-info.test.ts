import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { __testing as gitCommitTesting } from "../infra/git-commit.js";
import { VERSION } from "../version.js";
import {
  getPlayerOneBuildInfo,
  readPlayerOneBuildStamp,
  resetPlayerOneBuildInfoForTests,
  resolvePlayerOneBuildInfo,
  UNSTAMPED_BUILT_AT,
  UNSTAMPED_COMMIT,
} from "./build-info.js";

/**
 * The build identity as the runtime reports it: version from the stamped
 * package.json (VERSION), commit and build time from the build's own
 * `build-info.json` beside dist. A fixture tree stands in for a built runtime;
 * the module URL points into it the way `dist/platform/build-info.js` sits
 * under `dist/`.
 */

const tempDirs: string[] = [];

function makeTree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-build-info-"));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, "dist", "platform"), { recursive: true });
  return root;
}

function moduleUrlIn(root: string): string {
  return pathToFileURL(path.join(root, "dist", "platform", "build-info.js")).href;
}

function writeStamp(root: string, relative: string, stamp: unknown): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof stamp === "string" ? stamp : JSON.stringify(stamp), "utf-8");
}

const noCheckout = () => null;

afterEach(() => {
  resetPlayerOneBuildInfoForTests();
  gitCommitTesting.clearCachedGitCommits();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("build info: a built gateway", () => {
  it("reads commit and build time from dist/build-info.json and the version from the package stamp", () => {
    const root = makeTree();
    writeStamp(root, "dist/build-info.json", {
      version: "0.0.0",
      commit: "0c81f8a1a76214a0f1fece4f798ca79f0356f3b2",
      builtAt: "2026-08-28T17:04:46.873Z",
    });
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "0.3.176-dev.202608281704.0c81f8a1a",
        commitFallback: noCheckout,
      }),
    ).toEqual({
      version: "0.3.176-dev.202608281704.0c81f8a1a",
      commit: "0c81f8a1a76214a0f1fece4f798ca79f0356f3b2",
      builtAt: "2026-08-28T17:04:46.873Z",
    });
  });

  it("the stamp's own version field is never the platform version", () => {
    // The runtime build writes the stamp BEFORE the image or deploy stamps
    // package.json, so its `version` is the `0.0.0` sentinel on every host.
    const root = makeTree();
    writeStamp(root, "dist/build-info.json", { version: "0.0.0", commit: "abc1234", builtAt: "x" });
    const info = resolvePlayerOneBuildInfo({
      moduleUrl: moduleUrlIn(root),
      version: "0.3.176",
      commitFallback: noCheckout,
    });
    expect(info.version).toBe("0.3.176");
    expect(readPlayerOneBuildStamp(moduleUrlIn(root))).toMatchObject({ version: "0.0.0" });
  });

  it("walks the candidate list: a stamp two levels up is found, the nearest wins", () => {
    const root = makeTree();
    writeStamp(root, "build-info.json", { commit: "farther", builtAt: "far" });
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "v",
        commitFallback: noCheckout,
      }),
    ).toMatchObject({ commit: "farther", builtAt: "far" });
    writeStamp(root, "dist/build-info.json", { commit: "nearer", builtAt: "near" });
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "v",
        commitFallback: noCheckout,
      }),
    ).toMatchObject({ commit: "nearer", builtAt: "near" });
  });

  it("skips an unparseable stamp and keeps walking", () => {
    const root = makeTree();
    writeStamp(root, "dist/build-info.json", "{not json");
    writeStamp(root, "build-info.json", { commit: "good", builtAt: "later" });
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "v",
        commitFallback: noCheckout,
      }),
    ).toMatchObject({ commit: "good", builtAt: "later" });
  });

  it("prefers sibling dist/build-info.json for a top-level dist chunk over a parent stamp", () => {
    const root = makeTree();
    writeStamp(root, "build-info.json", { commit: "parent-stale", builtAt: "old" });
    writeStamp(root, "dist/build-info.json", { commit: "dist-current", builtAt: "new" });
    const topLevelDistUrl = pathToFileURL(path.join(root, "dist", "gateway-cli-chunk.js")).href;
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: topLevelDistUrl,
        version: "4.0.40",
        commitFallback: noCheckout,
      }),
    ).toMatchObject({ commit: "dist-current", builtAt: "new" });
  });

  it("keeps the build's stamped commit when a real git checkout moves ahead of the build", () => {
    const root = makeTree();
    writeStamp(root, "package.json", { name: "player-one", version: "0.0.0" });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "built"],
      { cwd: root },
    );
    const builtSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const builtShort = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const version = `4.0.40-dev.202611262147.${builtShort}`;
    writeStamp(root, "dist/build-info.json", {
      version,
      commit: builtSha,
      builtAt: "2026-11-26T21:47:00.000Z",
    });

    // Advance the checkout ahead of the built dist/.
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "pulled"],
      { cwd: root },
    );
    const movedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    expect(movedHead).not.toBe(builtSha);

    const topLevelDistUrl = pathToFileURL(path.join(root, "dist", "gateway-cli-chunk.js")).href;
    const info = resolvePlayerOneBuildInfo({ moduleUrl: topLevelDistUrl, version });
    expect(info.commit).toBe(builtSha);
    expect(info.commit.startsWith(builtShort)).toBe(true);
    expect(info.commit).not.toBe(movedHead);
  });

  it("never falls back to the checkout's git HEAD when version is stamped but build-info.json is missing", () => {
    const root = makeTree();
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "4.0.40-dev.202611262147.5e3628bccf",
        commitFallback: () => "d3487ab",
      }),
    ).toEqual({
      version: "4.0.40-dev.202611262147.5e3628bccf",
      commit: UNSTAMPED_COMMIT,
      builtAt: UNSTAMPED_BUILT_AT,
    });
  });
});

describe("build info: an unstamped checkout", () => {
  it("reports the commit from the checkout and unknown for the build time", () => {
    const root = makeTree();
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "0.0.0",
        commitFallback: () => "deadbee",
      }),
    ).toEqual({ version: "0.0.0", commit: "deadbee", builtAt: UNSTAMPED_BUILT_AT });
  });

  it("reports dev when no commit is reachable at all", () => {
    const root = makeTree();
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "0.0.0",
        commitFallback: noCheckout,
      }),
    ).toEqual({ version: "0.0.0", commit: UNSTAMPED_COMMIT, builtAt: UNSTAMPED_BUILT_AT });
  });

  it("a stamp with a blank commit falls back the same way", () => {
    const root = makeTree();
    writeStamp(root, "dist/build-info.json", { commit: "  ", builtAt: "2026-08-28T00:00:00Z" });
    expect(
      resolvePlayerOneBuildInfo({
        moduleUrl: moduleUrlIn(root),
        version: "0.0.0",
        commitFallback: () => "fromgit",
      }),
    ).toEqual({ version: "0.0.0", commit: "fromgit", builtAt: "2026-08-28T00:00:00Z" });
  });

  it("passes the 0.0.0 sentinel through verbatim: nothing invents a version", () => {
    // The plugin's former stamp reader fabricated a `M.D.HHMM` date for the
    // sentinel at every boot, which fed the update gate a version that no
    // release tag could ever exceed. The runtime reports what it is.
    const root = makeTree();
    const info = resolvePlayerOneBuildInfo({
      moduleUrl: moduleUrlIn(root),
      version: "0.0.0",
      commitFallback: noCheckout,
    });
    expect(info.version).toBe("0.0.0");
    expect(info.version).not.toMatch(/^\d{1,2}\.\d{1,2}\.\d{4}$/);
  });

  it("a module URL that is not a file URL yields no stamp", () => {
    expect(readPlayerOneBuildStamp("data:text/javascript,")).toBeNull();
  });
});

describe("build info: the running gateway", () => {
  it("reports its own VERSION and caches the identity for the process", () => {
    const first = getPlayerOneBuildInfo();
    expect(first.version).toBe(VERSION);
    expect(first.commit.length).toBeGreaterThan(0);
    expect(first.builtAt.length).toBeGreaterThan(0);
    expect(getPlayerOneBuildInfo()).toBe(first);
    resetPlayerOneBuildInfoForTests();
    expect(getPlayerOneBuildInfo()).not.toBe(first);
    expect(getPlayerOneBuildInfo()).toEqual(first);
  });
});
