import fsp from "node:fs/promises";
import path from "node:path";

/**
 * What the running processes say about the key-file directories the sweep is
 * about to delete. The launcher's pid in a directory's name says whether the
 * launcher is alive; this says whether anything else still uses the directory:
 * the command the launcher started outlives a launcher that was killed, holds
 * the path in its environment, and may open the key file again at any time.
 *
 * A directory is in use when a process has
 *
 * - a descriptor on it or on a file in it, or it as its working directory
 *   (`/proc/<pid>/fd`, `cwd`, `root`),
 * - a file in it mapped into memory (`maps`),
 * - its name in its environment or its arguments (`environ`, `cmdline`): the
 *   path the launcher hands the command is `$NAME=<dir>/material-<n>`, and a
 *   child, a grandchild and a daemon it started all keep that.
 *
 * Linux only, and it never reads a file's contents, only what each process
 * points at.
 */

/** A name the helper makes, found in any text: the prefix, the pid and the random part. Greedy, so a longer name is never read as a shorter one. */
const HELPER_NAME_IN_TEXT = /\.player-one-vault-materials-\d+(?:-\d+)?/g;

export type ScanTarget = {
  /** The directory's own name, as it appears under the root. */
  name: string;
  /** `device:inode` of the directory and of every file in it, to know them under any path. */
  identities: ReadonlySet<string>;
};

export type ProcessScan = {
  /**
   * False when the process table could not be read in full: `/proc` is missing,
   * or it hides other users' processes (`hidepid`), so pid 1 is not visible. A
   * scan that is not complete proves nothing, and nothing may be deleted on it.
   */
  complete: boolean;
  /** Names of the target directories some process refers to. */
  inUse: Set<string>;
  /**
   * A `player-one-vault file` launcher is running. A directory made by a helper
   * that did not yet put its pid in the name cannot be matched to one launcher,
   * so any such launcher keeps all of them.
   */
  fileLauncherRunning: boolean;
  /** Processes of this user whose descriptors and environment it may not read (a process that cannot be dumped). Reported, not guessed at. */
  unseen: number;
};

export type ScanDeps = {
  /** Where the process table is, so a test can build a small one. */
  procRoot?: string;
  /** Skipped: the sweep's own process holds the directories open while it works. */
  selfPid?: number;
};

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/** The process went away while it was being read, which is not a process that hides anything. */
function vanished(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ESRCH";
}

function helperNamesIn(text: string, wanted: ReadonlySet<string>, found: Set<string>): void {
  for (const match of text.matchAll(HELPER_NAME_IN_TEXT)) {
    if (wanted.has(match[0])) {
      found.add(match[0]);
    }
  }
}

/** Whether the arguments are `player-one-vault file ...`, however the binary was reached. */
function isFileLauncher(cmdline: string): boolean {
  const [program, subcommand] = cmdline.split("\0");
  return path.basename(program ?? "") === "player-one-vault" && subcommand === "file";
}

type Read = { state: "text"; text: string } | { state: "gone" } | { state: "denied" };

async function readText(file: string): Promise<Read> {
  try {
    return { state: "text", text: (await fsp.readFile(file)).toString("latin1") };
  } catch (error) {
    return { state: vanished(error) ? "gone" : "denied" };
  }
}

async function identityOf(link: string): Promise<string | undefined> {
  try {
    const stats = await fsp.stat(link);
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return undefined;
  }
}

async function scanProcess(
  base: string,
  wanted: ReadonlySet<string>,
  identities: ReadonlySet<string>,
  scan: ProcessScan,
  matchedIdentities: Set<string>,
): Promise<void> {
  const cmdline = await readText(path.join(base, "cmdline"));
  if (cmdline.state === "gone") {
    return;
  }
  if (cmdline.state === "text") {
    if (isFileLauncher(cmdline.text)) {
      scan.fileLauncherRunning = true;
    }
    helperNamesIn(cmdline.text, wanted, scan.inUse);
  }
  const environ = await readText(path.join(base, "environ"));
  if (environ.state === "text") {
    helperNamesIn(environ.text, wanted, scan.inUse);
  }
  const maps = await readText(path.join(base, "maps"));
  if (maps.state === "text") {
    helperNamesIn(maps.text, wanted, scan.inUse);
  }

  const links: string[] = [path.join(base, "cwd"), path.join(base, "root")];
  let fdListed = true;
  try {
    for (const fd of await fsp.readdir(path.join(base, "fd"))) {
      links.push(path.join(base, "fd", fd));
    }
  } catch (error) {
    if (vanished(error)) {
      return;
    }
    fdListed = false;
  }
  for (const link of links) {
    let target: string;
    try {
      target = await fsp.readlink(link);
    } catch {
      continue;
    }
    helperNamesIn(target, wanted, scan.inUse);
    // A path that does not say the name (a second link to the key file, the directory mounted elsewhere) still names the same inode.
    if (target.startsWith("/")) {
      const identity = await identityOf(link);
      if (identity !== undefined && identities.has(identity)) {
        matchedIdentities.add(identity);
      }
    }
  }
  if (!fdListed || environ.state === "denied" || maps.state === "denied") {
    scan.unseen += 1;
  }
}

/**
 * Looks at every process the caller can see. `inUse` holds each target a
 * process refers to by name or by inode.
 */
export async function scanProcessesForMaterialDirs(
  targets: readonly ScanTarget[],
  deps: ScanDeps = {},
): Promise<ProcessScan> {
  const procRoot = deps.procRoot ?? "/proc";
  const scan: ProcessScan = { complete: false, inUse: new Set(), fileLauncherRunning: false, unseen: 0 };
  let entries: string[];
  try {
    entries = await fsp.readdir(procRoot);
    // pid 1 is what hidepid hides from another user, and what a /proc that is not this machine's lacks.
    await fsp.stat(path.join(procRoot, "1"));
  } catch {
    return scan;
  }
  scan.complete = true;
  const pids = entries.filter((entry) => /^\d+$/.test(entry) && Number(entry) !== deps.selfPid);

  const wanted = new Set(targets.map((target) => target.name));
  const identities = new Set(targets.flatMap((target) => [...target.identities]));
  const matchedIdentities = new Set<string>();
  for (const pid of pids) {
    await scanProcess(path.join(procRoot, pid), wanted, identities, scan, matchedIdentities);
  }
  for (const target of targets) {
    if ([...target.identities].some((identity) => matchedIdentities.has(identity))) {
      scan.inUse.add(target.name);
    }
  }
  return scan;
}
