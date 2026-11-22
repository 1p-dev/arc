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

/**
 * The session tag a process carries (`HARNESS_SESSION_TAG_ENV`), read from its environment on Linux; none elsewhere,
 * for a process gone or another user's. A process's word for who sent a message is its own claim, so this names only
 * which of Arc's sessions the process belongs to, for display.
 */
export function readProcessSessionTag(params: {
  pid: number;
  name: string;
  deps?: Pick<SessionProcessDeps, "procRoot" | "platform">;
}): string | undefined {
  if ((params.deps?.platform ?? process.platform) !== "linux" || !Number.isSafeInteger(params.pid) || params.pid <= 0) {
    return undefined;
  }
  const prefix = `${params.name}=`;
  const entry = readEnviron(params.deps?.procRoot ?? "/proc", params.pid).find((line) => line.startsWith(prefix));
  return entry ? entry.slice(prefix.length) || undefined : undefined;
}
