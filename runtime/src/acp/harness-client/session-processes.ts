/**
 * One session's own processes under an adapter that serves many (Claude Code's adapter runs one Claude Code per
 * session, and each Claude Code its commands), found by the tag every process of the session carries in its
 * environment (`HARNESS_SESSION_TAG_ENV`, handed to the session's CLI through `session/new`), so a stop that did not
 * end by itself ends that session's tree and no sibling's. Today's acpx ended the whole tree, which in a shared
 * process would take every other session with it.
 *
 * Linux reads `/proc`; elsewhere a session's processes cannot be told apart and nothing is ended here (the session is
 * closed over ACP instead).
 */

import fs from "node:fs";
import { endProcessTree } from "../../process/kill-tree.js";
import { listUnixProcessTreePids } from "../../process/unix-process-tree.js";
import { getProcessStartTime } from "../../shared/pid-alive.js";

export type SessionProcessDeps = {
  procRoot?: string;
  platform?: NodeJS.Platform;
  listTree?: (rootPid: number) => number[];
  endTree?: (pid: number, opts: { graceMs: number }) => Promise<number[]>;
};

function readEnviron(procRoot: string, pid: number): string[] {
  try {
    return fs.readFileSync(`${procRoot}/${pid}/environ`, "utf8").split("\0");
  } catch {
    return [];
  }
}

function readParent(procRoot: string, pid: number): number | undefined {
  try {
    const stat = fs.readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    // The command name sits in parentheses and may hold spaces; the parent is the second field after it.
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(parent) ? parent : undefined;
  } catch {
    return undefined;
  }
}

/** The top processes under `rootPid` that carry `name=value`: each tagged one whose parent is not tagged. */
export function findTaggedProcesses(params: {
  rootPid: number;
  tag: { name: string; value: string };
  deps?: SessionProcessDeps;
}): number[] {
  const deps = params.deps ?? {};
  if ((deps.platform ?? process.platform) !== "linux") {
    return [];
  }
  const procRoot = deps.procRoot ?? "/proc";
  const entry = `${params.tag.name}=${params.tag.value}`;
  const descendants = (deps.listTree ?? ((pid) => listUnixProcessTreePids(pid, { procRoot })))(params.rootPid);
  const tagged = new Set(descendants.filter((pid) => readEnviron(procRoot, pid).includes(entry)));
  return [...tagged].filter((pid) => {
    const parent = readParent(procRoot, pid);
    return parent === undefined || !tagged.has(parent);
  });
}

/** Ends every tree of the session's under `rootPid`; resolves with how many processes were ended. Never throws. */
export async function endTaggedProcesses(params: {
  rootPid: number;
  tag: { name: string; value: string };
  graceMs: number;
  deps?: SessionProcessDeps;
}): Promise<number> {
  const endTree = params.deps?.endTree ?? endProcessTree;
  const roots = findTaggedProcesses(params);
  const ended = await Promise.all(roots.map((pid) => endTree(pid, { graceMs: params.graceMs }).catch(() => [])));
  return new Set(ended.flat()).size;
}

/** `/proc/<pid>/stat`'s start time is in clock ticks since boot: 100 a second on every Linux (`getconf CLK_TCK`). */
const CLOCK_TICKS_PER_SECOND = 100;
/** The boot time is in whole seconds, so a start time read from it is this far out at most. */
const START_TIME_SLACK_MS = 2_000;
/** How far up a process's parents are walked looking for the adapter. */
const MAX_ANCESTORS = 64;

/** When `pid` started, in epoch milliseconds, read from `/proc`; undefined when it cannot be read. */
function processStartedAtMs(procRoot: string, pid: number): number | undefined {
  const ticks = getProcessStartTime(pid, { procRoot });
  if (ticks === null) {
    return undefined;
  }
  try {
    const line = fs
      .readFileSync(`${procRoot}/stat`, "utf8")
      .split("\n")
      .find((row) => row.startsWith("btime "));
    const bootSeconds = Number(line?.slice("btime ".length));
    return Number.isFinite(bootSeconds) ? bootSeconds * 1000 + (ticks / CLOCK_TICKS_PER_SECOND) * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `pid` is one of a session's own processes under the adapter at `rootPid`, on Linux; never elsewhere.
 *
 * Under an adapter of the session's own (`wholeTree`) that is any process in its tree. Under an adapter that serves
 * many, the session's processes are those below its own CLI, the topmost process between `pid` and the adapter that
 * carries a session tag, and that tag must be the session's: any process can set the tag in its own environment, so
 * a command of one session that claims another's tag is still below its own session's CLI, and is that session's.
 * With `startedBy`, a process that started after then (its pid reused since the message was sent) is not it.
 */
export function processIsSessions(params: {
  rootPid: number;
  pid: number;
  tag: { name: string; value: string };
  wholeTree: boolean;
  startedBy?: number;
  deps?: Pick<SessionProcessDeps, "procRoot" | "platform">;
}): boolean {
  const { pid, rootPid } = params;
  if ((params.deps?.platform ?? process.platform) !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  const procRoot = params.deps?.procRoot ?? "/proc";
  if (params.startedBy !== undefined) {
    const startedAt = processStartedAtMs(procRoot, pid);
    if (startedAt === undefined || startedAt > params.startedBy + START_TIME_SLACK_MS) {
      return false;
    }
  }
  if (pid === rootPid) {
    return params.wholeTree;
  }
  const prefix = `${params.tag.name}=`;
  let topmostTag: string | undefined;
  let at = pid;
  for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
    const tag = readEnviron(procRoot, at).find((line) => line.startsWith(prefix));
    if (tag !== undefined) {
      topmostTag = tag.slice(prefix.length);
    }
    const parent = readParent(procRoot, at);
    if (parent === undefined || parent <= 0) {
      return false;
    }
    if (parent === rootPid) {
      return params.wholeTree || topmostTag === params.tag.value;
    }
    at = parent;
  }
  return false;
}
