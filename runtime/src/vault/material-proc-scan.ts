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
 *   child, a grandchild and a daemon it started all keep that,
 * - the launcher's pid as its process group or session (`stat`, readable for
 *   every process): the command inherits the launcher's group, and an orphan keeps
 *   it after the launcher is gone, even when the process cannot be looked into.
 *   A launcher that was not its group's leader leaves nothing to match.
 *
 * Linux only. It reads what each process points at, never a file's contents,
 * and follows no link (only `readlink`), so it cannot wait on a foreign mount.
 *
 * What it cannot see, and so does not claim to rule out: a process this user may
 * not look into (root's, another user's, one that cannot be dumped), unless its
 * arguments or its group show the use (both world-readable); a program that
 * overwrites its own environment and arguments and opens the path from memory;
 * and a process in a pid namespace that is not the caller's or a descendant of it.
 */

/** A name the helper makes, found in any text: the prefix, the pid and the random part. Greedy, so a longer name is never read as a shorter one. */
const HELPER_NAME_IN_TEXT = /\.player-one-vault-materials-\d+(?:-\d+)?/g;

export type ProcessScan = {
  /**
   * False when the process table could not be read in full: `/proc` is missing,
   * it hides other users' processes (`hidepid`, where pid 1 cannot be read), or
   * a read failed in a way that is not "that process is not mine to look at"
   * (out of descriptors, an I/O error). A scan that is not complete proves
   * nothing, and nothing may be deleted on it.
   */
  complete: boolean;
  /** Names of the directories some process refers to. */
  inUse: Set<string>;
  /**
   * A `player-one-vault file` launcher is running. A directory made by a helper
   * that did not yet put its pid in the name cannot be matched to one launcher,
   * so any such launcher keeps all of them.
   */
  fileLauncherRunning: boolean;
  /** Processes of the caller's own user whose descriptors or environment it may not read (a process that cannot be dumped). */
  unseen: number;
};

export type ScanTarget = {
  /** The directory's own name, as it appears under the root. */
  name: string;
  /** The launcher's pid, from the name, when the helper put it there. */
  launcherPid?: number;
};

export type ScanDeps = {
  /** Where the process table is, so a test can build a small one. */
  procRoot?: string;
  /** Skipped: the sweep's own process holds the directories open while it works. */
  selfPid?: number;
  /** The caller's uid, to tell its own unreadable processes from other users'. */
  uid?: number;
  /** Set to stop between processes: the run gave up on the scan, and it must not go on reading. */
  signal?: { cancelled: boolean };
};

type Access = "gone" | "denied" | "failed";

/** What an error from reading a process means: it went away, it is not ours to look at, or the read itself failed. */
function accessOf(error: unknown): Access {
  const code =
    typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  if (code === "ENOENT" || code === "ESRCH") {
    return "gone";
  }
  // A working directory or descriptor deeper than PATH_MAX cannot be read back, which is no more a failure of the scan than a process it may not look into.
  return code === "EACCES" || code === "EPERM" || code === "ENAMETOOLONG" ? "denied" : "failed";
}

function helperNamesIn(text: string, wanted: ReadonlySet<string>, found: Set<string>): void {
  for (const match of text.matchAll(HELPER_NAME_IN_TEXT)) {
    if (wanted.has(match[0])) {
      found.add(match[0]);
    }
  }
}

/**
 * Whether these are the arguments of a launcher that makes key-file directories:
 * `player-one-vault file ...` or `player-one-vault helper file ...`, however the
 * binary was reached.
 */
function isFileLauncher(argv: string[], exe: string | undefined): boolean {
  const named = (value: string | undefined) =>
    path.basename(value ?? "").replace(/ \(deleted\)$/, "") === "player-one-vault";
  if (!named(argv[0]) && !named(exe)) {
    return false;
  }
  return argv[1] === "file" || (argv[1] === "helper" && argv[2] === "file");
}

type Read = { state: "text"; text: string } | { state: Access };

async function readText(file: string): Promise<Read> {
  try {
    return { state: "text", text: (await fsp.readFile(file)).toString("latin1") };
  } catch (error) {
    return { state: accessOf(error) };
  }
}

/** The process group and session of a process, from `/proc/<pid>/stat` (`pid (comm) state ppid pgrp session ...`, where comm may hold spaces and parentheses). */
function groupsOf(stat: string): number[] {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return [Number(fields[2]), Number(fields[3])].filter((id) => Number.isInteger(id) && id > 1);
}

async function scanProcess(
  base: string,
  wanted: ReadonlySet<string>,
  namesByLauncher: ReadonlyMap<number, string[]>,
  scan: ProcessScan,
  failed: { value: boolean },
  ownUid: number | undefined,
): Promise<void> {
  const cmdline = await readText(path.join(base, "cmdline"));
  if (cmdline.state === "gone") {
    return;
  }
  const stat = await readText(path.join(base, "stat"));
  if (stat.state === "text") {
    for (const group of groupsOf(stat.text)) {
      for (const name of namesByLauncher.get(group) ?? []) {
        scan.inUse.add(name);
      }
    }
  } else if (stat.state === "failed") {
    failed.value = true;
  }
  let argv: string[] = [];
  if (cmdline.state === "text") {
    argv = cmdline.text.split("\0");
    helperNamesIn(cmdline.text, wanted, scan.inUse);
  } else if (cmdline.state === "failed") {
    failed.value = true;
  }
  let denied = false;
  for (const file of ["environ", "maps"]) {
    const read = await readText(path.join(base, file));
    if (read.state === "text") {
      helperNamesIn(read.text, wanted, scan.inUse);
    } else if (read.state === "failed") {
      failed.value = true;
    } else if (read.state === "denied") {
      denied = true;
    }
  }

  const links: string[] = [path.join(base, "cwd"), path.join(base, "root")];
  try {
    for (const fd of await fsp.readdir(path.join(base, "fd"))) {
      links.push(path.join(base, "fd", fd));
    }
  } catch (error) {
    const access = accessOf(error);
    if (access === "gone") {
      return;
    }
    denied ||= access === "denied";
    failed.value ||= access === "failed";
  }
  for (const link of links) {
    try {
      helperNamesIn(await fsp.readlink(link), wanted, scan.inUse);
    } catch (error) {
      failed.value ||= accessOf(error) === "failed";
    }
  }
  let exe: string | undefined;
  try {
    exe = await fsp.readlink(path.join(base, "exe"));
  } catch {
    // Another user's process: its arguments are all there is to go on.
  }
  if (isFileLauncher(argv, exe)) {
    scan.fileLauncherRunning = true;
  }
  if (denied && ownUid !== undefined) {
    try {
      scan.unseen += (await fsp.stat(base)).uid === ownUid ? 1 : 0;
    } catch {
      // Gone since.
    }
  }
}

/** Looks at every process the caller can see. `inUse` holds each name some process refers to. */
export async function scanProcessesForMaterialDirs(
  targets: readonly ScanTarget[],
  deps: ScanDeps = {},
): Promise<ProcessScan> {
  const procRoot = deps.procRoot ?? "/proc";
  const scan: ProcessScan = { complete: false, inUse: new Set(), fileLauncherRunning: false, unseen: 0 };
  let entries: string[];
  try {
    entries = await fsp.readdir(procRoot);
  } catch {
    return scan;
  }
  // Pid 1 is what hidepid=2 hides from another user and hidepid=1 lists but does not let be read, and a /proc that is not this machine's lacks it.
  if ((await readText(path.join(procRoot, "1", "cmdline"))).state !== "text") {
    return scan;
  }
  const failed = { value: false };
  const names = new Set(targets.map((target) => target.name));
  const namesByLauncher = new Map<number, string[]>();
  for (const target of targets) {
    if (target.launcherPid !== undefined) {
      namesByLauncher.set(target.launcherPid, [...(namesByLauncher.get(target.launcherPid) ?? []), target.name]);
    }
  }
  for (const entry of entries) {
    if (deps.signal?.cancelled) {
      return scan;
    }
    if (/^\d+$/.test(entry) && Number(entry) !== deps.selfPid) {
      await scanProcess(path.join(procRoot, entry), names, namesByLauncher, scan, failed, deps.uid);
    }
  }
  scan.complete = !failed.value;
  return scan;
}
