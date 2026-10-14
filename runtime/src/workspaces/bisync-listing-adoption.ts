/**
 * Bisync listings a pair left under an old state-dir spelling, adopted onto the
 * name the pair has now (rulings 45 and 46: old data keeps working).
 *
 * rclone files a pair's prior listings under a session name made from both of
 * its paths ({@link bisyncSessionName}). The host step moves the state dir from
 * its old name (`LEGACY_STATE_DIRNAMES`: mai's and host.example.com's) to `~/.1p` and
 * rewrites every stored local path, so a mount's local path changes, and with
 * it the session name, while its
 * listings stay filed under the old one. rclone then finds no prior listings,
 * the pass fails, and the manager's retry runs `--resync --force`, on which the
 * local side wins: every edit made on the remote since the last pass is
 * overwritten. Renaming the listings to the current name before the pass makes
 * the move invisible to rclone, and the rename is what makes it happen once.
 *
 * Only listings are adopted: the `.lst` files and their `-old`, `-new` and
 * `-err` variants. A `.lck` lock is not, because a lock from a gateway that is
 * gone is the stale lock the mount manager already recovers from. A pair that
 * already has its own listing keeps it.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { PLAYER_ONE_STATE_DIRNAME } from "../canon/config-path.js";
import { LEGACY_STATE_DIRNAMES } from "../canon/legacy-names.js";
import { bisyncSessionName } from "./mounts.js";
import { bisyncListingSession } from "./rclone-config.js";

/** The bisync workdir, wherever the engine keeps it: a local directory, or the daemon's over rc. */
export type BisyncWorkdir = {
  /** The file names in the workdir; empty when it does not exist yet. */
  list(): Promise<string[]>;
  /** A file's modification time, in milliseconds since the epoch. */
  modifiedAt(name: string): Promise<number>;
  /** Rename a file inside the workdir, replacing any file of the new name. */
  rename(from: string, to: string): Promise<void>;
};

export type BisyncListingAdoption = {
  /** The old state-dir name the listings were filed under. */
  legacyDirname: string;
  files: number;
};

/**
 * `localPath` with each `.1p` segment spelt as each old state-dir name in
 * turn, in `LEGACY_STATE_DIRNAMES` order. Empty when the path has no `.1p`
 * segment, which is every host the move never touched.
 */
export function legacyStateDirLocalPaths(localPath: string): Array<{ dirname: string; localPath: string }> {
  const segments = localPath.split(/([\\/])/u);
  if (!segments.includes(PLAYER_ONE_STATE_DIRNAME)) {
    return [];
  }
  return LEGACY_STATE_DIRNAMES.map((dirname) => ({
    dirname,
    localPath: segments.map((segment) => (segment === PLAYER_ONE_STATE_DIRNAME ? dirname : segment)).join(""),
  }));
}

/**
 * Rename the listings this pair left under an old state-dir spelling to the
 * session name it has now. Does nothing when the pair already has its own
 * `.path1.lst` (the file the baseline probe looks for), or when no old
 * spelling has one. When both old spellings have one, the newer is taken: it
 * is the one the last pass wrote.
 */
export async function adoptLegacyBisyncListings(input: {
  localPath: string;
  remoteFsPath: string;
  workdir: BisyncWorkdir;
}): Promise<BisyncListingAdoption | null> {
  const legacyPaths = legacyStateDirLocalPaths(input.localPath);
  if (legacyPaths.length === 0) {
    return null;
  }
  const session = bisyncSessionName(input.localPath, input.remoteFsPath);
  const bySession = new Map<string, string[]>();
  for (const name of await input.workdir.list()) {
    const owner = bisyncListingSession(name);
    if (owner) {
      bySession.set(owner, [...(bySession.get(owner) ?? []), name]);
    }
  }
  if (bySession.get(session)?.includes(`${session}.path1.lst`)) {
    return null;
  }

  let chosen: { dirname: string; session: string; files: string[]; modifiedAt: number } | undefined;
  for (const legacy of legacyPaths) {
    const legacySession = bisyncSessionName(legacy.localPath, input.remoteFsPath);
    const files = bySession.get(legacySession);
    const baseline = `${legacySession}.path1.lst`;
    if (legacySession === session || !files?.includes(baseline)) {
      continue;
    }
    const modifiedAt = await input.workdir.modifiedAt(baseline);
    if (!chosen || modifiedAt > chosen.modifiedAt) {
      chosen = { dirname: legacy.dirname, session: legacySession, files, modifiedAt };
    }
  }
  if (!chosen) {
    return null;
  }

  // The baseline goes last. A gateway stopped part way leaves the old
  // `.path1.lst` in place, so the next pass finds the pair unadopted and
  // finishes the job rather than running on half a set.
  const baseline = `${chosen.session}.path1.lst`;
  const ordered = [...chosen.files.filter((file) => file !== baseline), baseline];
  for (const file of ordered) {
    await input.workdir.rename(file, `${session}${file.slice(chosen.session.length)}`);
  }
  console.info(
    `[workspace-sync] adopted ${ordered.length} bisync listing file${ordered.length === 1 ? "" : "s"} ` +
      `a pair left under the old state dir ${chosen.dirname}, so this pass does not re-baseline`,
  );
  return { legacyDirname: chosen.dirname, files: ordered.length };
}

/** A bisync workdir that is a local directory: the gateway's own child. */
export function localBisyncWorkdir(dir: string): BisyncWorkdir {
  return {
    async list() {
      try {
        return await fs.readdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return [];
        }
        throw error;
      }
    },
    async modifiedAt(name) {
      return (await fs.stat(path.join(dir, name))).mtimeMs;
    },
    async rename(from, to) {
      await fs.rename(path.join(dir, from), path.join(dir, to));
    },
  };
}
