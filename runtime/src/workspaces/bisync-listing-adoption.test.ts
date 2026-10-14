import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adoptLegacyBisyncListings,
  legacyStateDirLocalPaths,
  localBisyncWorkdir,
  type BisyncWorkdir,
} from "./bisync-listing-adoption.js";
import { bisyncSessionName } from "./mounts.js";
import { resetRcloneConfigPreparationForTests } from "./rclone-config.js";
import { adoptLegacyBisyncListingsForPair, rcloneHasBisyncBaseline, resetRcloneRunnerModeForTests } from "./sync.js";

// The host step moves the state dir from ~/.easy (mai) or ~/.openclaw (host.example.com) to
// ~/.1p and rewrites every stored local path. rclone names a bisync pair's prior
// listings after both of its paths, so the move renames every pair: rclone finds
// no listings, the pass fails, and the manager's retry runs --resync --force, on
// which the local side wins and remote edits are overwritten. The listings are
// renamed to the pair's new name before the pass instead.

const REMOTE = "gdrive-1:Knowledge";
const NEW_LOCAL = "/home/u/.1p/workspaces/main/knowledge";
const EASY_LOCAL = "/home/u/.easy/workspaces/main/knowledge";
const OPENCLAW_LOCAL = "/home/u/.openclaw/workspaces/main/knowledge";
const NEW_SESSION = bisyncSessionName(NEW_LOCAL, REMOTE);
const EASY_SESSION = bisyncSessionName(EASY_LOCAL, REMOTE);
const OPENCLAW_SESSION = bisyncSessionName(OPENCLAW_LOCAL, REMOTE);

let root: string;
let workdir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bisync-adoption-"));
  workdir = path.join(root, "bisync");
  await fs.mkdir(workdir, { recursive: true });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function write(name: string, content = name, mtime?: Date): Promise<void> {
  const file = path.join(workdir, name);
  await fs.writeFile(file, content);
  if (mtime) {
    await fs.utimes(file, mtime, mtime);
  }
}

async function names(): Promise<string[]> {
  return (await fs.readdir(workdir)).toSorted();
}

describe("legacyStateDirLocalPaths", () => {
  it("spells the .1p segment as each old state-dir name, .easy first", () => {
    expect(legacyStateDirLocalPaths(NEW_LOCAL)).toEqual([
      { dirname: ".easy", localPath: EASY_LOCAL },
      { dirname: ".openclaw", localPath: OPENCLAW_LOCAL },
    ]);
  });

  it("has nothing to offer a path the move never touched", () => {
    // A k8s tenant's state dir is /data/state; a name that merely contains
    // the letters is not the segment.
    expect(legacyStateDirLocalPaths("/data/state/workspaces/main")).toEqual([]);
    expect(legacyStateDirLocalPaths("/home/u/x.1p/workspaces")).toEqual([]);
  });
});

describe("adoptLegacyBisyncListings", () => {
  const adopt = (localPath = NEW_LOCAL) =>
    adoptLegacyBisyncListings({ localPath, remoteFsPath: REMOTE, workdir: localBisyncWorkdir(workdir) });

  it("renames the listings a pair left under ~/.easy to the name it has now, once", async () => {
    await write(`${EASY_SESSION}.path1.lst`, "listing one");
    await write(`${EASY_SESSION}.path2.lst`, "listing two");
    await write(`${EASY_SESSION}.path1.lst-old`);
    await write(`${EASY_SESSION}.path2.lst-old`);

    await expect(adopt()).resolves.toEqual({ legacyDirname: ".easy", files: 4 });
    expect(await names()).toEqual(
      [
        `${NEW_SESSION}.path1.lst`,
        `${NEW_SESSION}.path1.lst-old`,
        `${NEW_SESSION}.path2.lst`,
        `${NEW_SESSION}.path2.lst-old`,
      ].toSorted(),
    );
    // Renamed, not rewritten: the listing rclone reads is the one it wrote.
    await expect(fs.readFile(path.join(workdir, `${NEW_SESSION}.path1.lst`), "utf8")).resolves.toBe("listing one");
    await expect(fs.readFile(path.join(workdir, `${NEW_SESSION}.path2.lst`), "utf8")).resolves.toBe("listing two");

    // The second pass finds the pair's own listing and does nothing.
    await expect(adopt()).resolves.toBeNull();
    expect(console.info).toHaveBeenCalledTimes(1);
  });

  it("adopts host.example.com's ~/.openclaw spelling too", async () => {
    await write(`${OPENCLAW_SESSION}.path1.lst`);
    await write(`${OPENCLAW_SESSION}.path2.lst`);

    await expect(adopt()).resolves.toEqual({ legacyDirname: ".openclaw", files: 2 });
    expect(await names()).toEqual([`${NEW_SESSION}.path1.lst`, `${NEW_SESSION}.path2.lst`]);
  });

  it("leaves a lock behind: a lock from a gateway that is gone is the stale lock the manager recovers from", async () => {
    await write(`${EASY_SESSION}.path1.lst`);
    await write(`${EASY_SESSION}.path2.lst`);
    await write(`${EASY_SESSION}.lck`);

    await adopt();
    expect(await names()).toContain(`${EASY_SESSION}.lck`);
    expect(await names()).not.toContain(`${NEW_SESSION}.lck`);
  });

  it("never touches another pair, even one whose name starts with this pair's", async () => {
    const sibling = bisyncSessionName(EASY_LOCAL, `${REMOTE}.old`);
    await write(`${EASY_SESSION}.path1.lst`);
    await write(`${EASY_SESSION}.path2.lst`);
    await write(`${sibling}.path1.lst`);
    await write(`${sibling}.path2.lst`);

    await adopt();
    expect(await names()).toEqual(
      [
        `${NEW_SESSION}.path1.lst`,
        `${NEW_SESSION}.path2.lst`,
        `${sibling}.path1.lst`,
        `${sibling}.path2.lst`,
      ].toSorted(),
    );
  });

  it("keeps the pair's own listing when it already has one", async () => {
    await write(`${NEW_SESSION}.path1.lst`, "current");
    await write(`${NEW_SESSION}.path2.lst`, "current");
    await write(`${EASY_SESSION}.path1.lst`, "old");
    await write(`${EASY_SESSION}.path2.lst`, "old");

    await expect(adopt()).resolves.toBeNull();
    await expect(fs.readFile(path.join(workdir, `${NEW_SESSION}.path1.lst`), "utf8")).resolves.toBe("current");
    expect(await names()).toContain(`${EASY_SESSION}.path1.lst`);
  });

  it("takes the newer set when the pair has listings under both old names", async () => {
    await write(`${EASY_SESSION}.path1.lst`, "easy", new Date("2026-10-10T00:00:00Z"));
    await write(`${EASY_SESSION}.path2.lst`, "easy");
    await write(`${OPENCLAW_SESSION}.path1.lst`, "openclaw", new Date("2026-08-01T00:00:00Z"));
    await write(`${OPENCLAW_SESSION}.path2.lst`, "openclaw");

    await expect(adopt()).resolves.toMatchObject({ legacyDirname: ".easy" });
    await expect(fs.readFile(path.join(workdir, `${NEW_SESSION}.path1.lst`), "utf8")).resolves.toBe("easy");
  });

  it("finishes a half-done adoption, renaming the baseline last", async () => {
    // A gateway stopped part way through: path2 already moved, the rest not.
    // Because the baseline goes last, the pair still reads as unadopted.
    await write(`${NEW_SESSION}.path2.lst`, "moved");
    await write(`${EASY_SESSION}.path1.lst-old`);
    await write(`${EASY_SESSION}.path1.lst`, "baseline");

    const renames: string[] = [];
    const local = localBisyncWorkdir(workdir);
    const recording: BisyncWorkdir = {
      ...local,
      rename: async (from, to) => {
        renames.push(from);
        await local.rename(from, to);
      },
    };
    await adoptLegacyBisyncListings({ localPath: NEW_LOCAL, remoteFsPath: REMOTE, workdir: recording });

    expect(renames).toEqual([`${EASY_SESSION}.path1.lst-old`, `${EASY_SESSION}.path1.lst`]);
    expect(await names()).toEqual(
      [`${NEW_SESSION}.path1.lst`, `${NEW_SESSION}.path1.lst-old`, `${NEW_SESSION}.path2.lst`].toSorted(),
    );
    await expect(fs.readFile(path.join(workdir, `${NEW_SESSION}.path2.lst`), "utf8")).resolves.toBe("moved");
  });

  it("does not look at the workdir for a path the move never touched", async () => {
    const list = vi.fn(async () => [] as string[]);
    await expect(
      adoptLegacyBisyncListings({
        localPath: "/data/state/workspaces/main",
        remoteFsPath: REMOTE,
        workdir: { list, modifiedAt: async () => 0, rename: async () => undefined },
      }),
    ).resolves.toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it("answers nothing when the workdir does not exist yet", async () => {
    await fs.rm(workdir, { recursive: true });
    await expect(adopt()).resolves.toBeNull();
  });
});

describe("the pass adopts before the baseline probe asks (gateway child)", () => {
  beforeEach(() => {
    vi.stubEnv("WORKSPACE_SYNC_RCLONE_MODE", "child");
    vi.stubEnv("WORKSPACE_SYNC_RCLONE_HOME", root);
    vi.stubEnv("WORKSPACE_SYNC_RCLONE_CACHE_DIR", root);
    resetRcloneRunnerModeForTests();
    resetRcloneConfigPreparationForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetRcloneRunnerModeForTests();
    resetRcloneConfigPreparationForTests();
  });

  it("finds the moved pair baselined, so it is not re-baselined", async () => {
    await write(`${EASY_SESSION}.path1.lst`);
    await write(`${EASY_SESSION}.path2.lst`);
    const pair = { localPath: NEW_LOCAL, remoteFsPath: REMOTE };

    // Without the adoption the probe says "never baselined": a --resync pass.
    await expect(rcloneHasBisyncBaseline(pair)).resolves.toBe(false);
    await adoptLegacyBisyncListingsForPair(pair);
    await expect(rcloneHasBisyncBaseline(pair)).resolves.toBe(true);
  });

  it("never throws: a workdir it cannot read leaves the pass as it was", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await fs.rm(workdir, { recursive: true });
    await fs.writeFile(workdir, "not a directory");
    await expect(
      adoptLegacyBisyncListingsForPair({ localPath: NEW_LOCAL, remoteFsPath: REMOTE }),
    ).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
