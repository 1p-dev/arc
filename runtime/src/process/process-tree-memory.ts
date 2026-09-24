import * as fs from "node:fs";
import * as path from "node:path";

export interface ProcessTreeMemory {
  /** Each member's VmRSS, summed. A page several members map is counted once per member. */
  rssBytes: number;
  processCount: number;
  /**
   * How the members were found: `children` walked down from the root through
   * `/proc/<pid>/task/<tid>/children`; `scan` read every process on the host
   * and matched parents, which is what a kernel without CONFIG_PROC_CHILDREN
   * leaves.
   */
  discovery: "children" | "scan";
  /**
   * Present when proportional measurement was asked for. Each member counts its
   * Pss from `smaps_rollup`, where a shared page is split between the processes
   * mapping it, so the tree's shared libraries and shared memory are counted
   * once overall rather than once per process. A member whose `smaps_rollup`
   * cannot be read (no such file before Linux 4.14, another owner, a
   * non-dumpable setuid process, or it exited mid-sample) counts its VmRSS
   * instead, which can only over-count, never under-count.
   */
  proportional?: {
    bytes: number;
    rssFallbackCount: number;
  };
}

interface ProcStatus {
  pid: number;
  ppid: number;
  rssBytes: number;
}

const MAX_PROCESSES = 4096;

function readStatus(procRoot: string, pid: number): ProcStatus | null {
  try {
    const text = fs.readFileSync(path.join(procRoot, String(pid), "status"), "utf8");
    const ppid = Number(/^PPid:\s+(\d+)/m.exec(text)?.[1]);
    const rssKiB = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(text)?.[1]);
    if (!Number.isFinite(ppid) || !Number.isFinite(rssKiB)) {
      return null;
    }
    return { pid, ppid, rssBytes: rssKiB * 1024 };
  } catch {
    return null;
  }
}

/** A process's Pss in bytes, or null when `smaps_rollup` is missing, unreadable or has no Pss line. */
function readPssBytes(procRoot: string, pid: number): number | null {
  try {
    const text = fs.readFileSync(path.join(procRoot, String(pid), "smaps_rollup"), "utf8");
    const pssKiB = Number(/^Pss:\s+(\d+)\s+kB/m.exec(text)?.[1]);
    return Number.isFinite(pssKiB) ? pssKiB * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * A process's children as the kernel lists them per thread, since a child
 * belongs to the thread that forked it. `unsupported` when the process is
 * there but no thread publishes the list (a kernel built without
 * CONFIG_PROC_CHILDREN); an empty list when the process has gone.
 */
function readChildPids(procRoot: string, pid: number): number[] | "unsupported" {
  const taskDir = path.join(procRoot, String(pid), "task");
  let tids: string[];
  try {
    tids = fs.readdirSync(taskDir);
  } catch {
    return fs.existsSync(path.join(procRoot, String(pid), "status")) ? "unsupported" : [];
  }
  const pids: number[] = [];
  let published = false;
  for (const tid of tids) {
    if (!/^\d+$/.test(tid)) {
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(path.join(taskDir, tid, "children"), "utf8");
    } catch {
      continue;
    }
    published = true;
    for (const token of text.split(/\s+/)) {
      if (/^\d+$/.test(token)) {
        pids.push(Number(token));
      }
    }
  }
  return published || tids.length === 0 ? pids : "unsupported";
}

/**
 * The tree found from the root down, reading only its own members: the cost
 * follows the size of the tree, not the number of processes on the host. The
 * same members as `scanTree`, including leaving out an orphan the kernel has
 * re-parented away from the tree.
 */
function walkTreeByChildren(procRoot: string, rootPid: number): ProcStatus[] | null | "unsupported" {
  const root = readStatus(procRoot, rootPid);
  if (!root) {
    return null;
  }
  const members = [root];
  const seen = new Set([root.pid]);
  const pending = [root.pid];
  while (pending.length > 0 && members.length < MAX_PROCESSES) {
    const parentPid = pending.pop() as number;
    const childPids = readChildPids(procRoot, parentPid);
    if (childPids === "unsupported") {
      return "unsupported";
    }
    for (const childPid of childPids) {
      if (seen.has(childPid) || members.length >= MAX_PROCESSES) {
        continue;
      }
      const child = readStatus(procRoot, childPid);
      // Gone since the list was read, or its pid already reused elsewhere.
      if (!child || child.ppid !== parentPid) {
        continue;
      }
      seen.add(childPid);
      members.push(child);
      pending.push(childPid);
    }
  }
  return members;
}

/** Every process on the host, matched by parent: the fallback, and the only way before this. */
function scanTree(procRoot: string, rootPid: number): ProcStatus[] | null {
  let names: string[];
  try {
    names = fs.readdirSync(procRoot).slice(0, MAX_PROCESSES * 2);
  } catch {
    return null;
  }
  const statuses = names
    .filter((name) => /^\d+$/.test(name))
    .slice(0, MAX_PROCESSES)
    .map((name) => readStatus(procRoot, Number(name)))
    .filter((status): status is ProcStatus => status !== null);
  const root = statuses.find((status) => status.pid === rootPid);
  if (!root) {
    return null;
  }
  const children = new Map<number, ProcStatus[]>();
  for (const status of statuses) {
    const entries = children.get(status.ppid) ?? [];
    entries.push(status);
    children.set(status.ppid, entries);
  }
  const members: ProcStatus[] = [];
  const seen = new Set<number>();
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || seen.has(current.pid)) {
      continue;
    }
    seen.add(current.pid);
    members.push(current);
    pending.push(...(children.get(current.pid) ?? []));
  }
  return members;
}

/** Whether to read PSS: always, never, or decided once the tree's RSS sum is known. */
export type ProportionalOption = boolean | ((tree: { rssBytes: number; processCount: number }) => boolean);

/**
 * Measure the memory of a process and every descendant. Linux only; failures
 * return null so command execution remains fail-open.
 *
 * The tree is found by walking down from the root through the kernel's
 * per-thread children lists, or, where the kernel does not publish them, by
 * reading every process's `status` and matching parents. With
 * `proportional`, each member is then also read from `smaps_rollup`. That read
 * walks the member's page tables, and a Chrome process reserves a very large
 * address space, so it costs milliseconds per process where `status` costs
 * microseconds: pass a predicate to pay it only when the RSS sum calls for it.
 */
export function measureProcessTreeMemory(
  rootPid: number,
  procRoot = "/proc",
  options?: { proportional?: ProportionalOption },
): ProcessTreeMemory | null {
  if (process.platform !== "linux" && procRoot === "/proc") {
    return null;
  }
  const walked = walkTreeByChildren(procRoot, rootPid);
  const discovery = walked === "unsupported" ? "scan" : "children";
  const members = walked === "unsupported" ? scanTree(procRoot, rootPid) : walked;
  if (!members) {
    return null;
  }
  let rssBytes = 0;
  for (const member of members) {
    rssBytes += member.rssBytes;
  }
  const tree = { rssBytes, processCount: members.length, discovery } as const;
  const wanted = options?.proportional;
  if (!(typeof wanted === "function" ? wanted(tree) : wanted)) {
    return tree;
  }
  let proportionalBytes = 0;
  let rssFallbackCount = 0;
  for (const member of members) {
    const pssBytes = readPssBytes(procRoot, member.pid);
    if (pssBytes === null) {
      rssFallbackCount += 1;
      proportionalBytes += member.rssBytes;
    } else {
      proportionalBytes += pssBytes;
    }
  }
  return { ...tree, proportional: { bytes: proportionalBytes, rssFallbackCount } };
}

export type TreeMemoryMeasure = (
  rootPid: number,
  options?: { proportional?: ProportionalOption },
) => ProcessTreeMemory | null;

/** How long a PSS reading of a tree stands before it is read again. */
export const GUARDED_TREE_PSS_REFRESH_MS = 2_000;

export type GuardedTreeSample = {
  /** What the guard compares with the limit. Above the limit only when PSS was read in this sample. */
  bytes: number;
  rssBytes: number;
  processCount: number;
  /** Set when this sample read PSS. */
  proportional?: { bytes: number; rssFallbackCount: number };
};

/**
 * The memory guard's reading of one command's tree, by PSS, at the lowest cost
 * that decides the same way as reading PSS every time.
 *
 * - PSS is never above RSS, so a tree whose RSS sum is within the limit is
 *   within it by PSS too, and nothing more is read. That is every command that
 *   is not near its limit.
 * - A tree over the limit by RSS has its PSS read, and only a PSS reading over
 *   the limit stops it.
 * - While a tree stays over by RSS but under by PSS (a Chrome render: #811
 *   measured its RSS sum at 2.2 to 2.3 times its PSS), the last reading stands
 *   until it is two seconds old, the tree gains or loses a process, or the RSS
 *   sum has grown by more than the room that reading left under the limit,
 *   which covers growth even if every new page were private.
 */
export function createGuardedTreeSampler(params: {
  limitBytes: number;
  measure?: TreeMemoryMeasure;
  now?: () => number;
  refreshMs?: number;
}): (rootPid: number) => GuardedTreeSample | null {
  const measure: TreeMemoryMeasure =
    params.measure ?? ((pid, options) => measureProcessTreeMemory(pid, "/proc", options));
  const now = params.now ?? Date.now;
  const refreshMs = params.refreshMs ?? GUARDED_TREE_PSS_REFRESH_MS;
  const { limitBytes } = params;
  let reading: { pssBytes: number; rssBytes: number; processCount: number; atMs: number } | null = null;

  const needsPss = (tree: { rssBytes: number; processCount: number }): boolean =>
    tree.rssBytes > limitBytes &&
    (!reading ||
      now() - reading.atMs >= refreshMs ||
      tree.processCount !== reading.processCount ||
      tree.rssBytes - reading.rssBytes > limitBytes - reading.pssBytes);

  return (rootPid) => {
    const sample = measure(rootPid, { proportional: needsPss });
    if (!sample) {
      return null;
    }
    const base = { rssBytes: sample.rssBytes, processCount: sample.processCount };
    if (sample.proportional) {
      reading = {
        pssBytes: sample.proportional.bytes,
        rssBytes: sample.rssBytes,
        processCount: sample.processCount,
        atMs: now(),
      };
      return { ...base, bytes: sample.proportional.bytes, proportional: sample.proportional };
    }
    if (sample.rssBytes <= limitBytes || !reading) {
      // Within the limit by RSS, or PSS could not be had: the RSS sum decides.
      return { ...base, bytes: sample.rssBytes };
    }
    // Over by RSS, and the standing PSS reading still covers this growth.
    return { ...base, bytes: reading.pssBytes + Math.max(0, sample.rssBytes - reading.rssBytes) };
  };
}
