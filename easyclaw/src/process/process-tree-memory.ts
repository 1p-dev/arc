import * as fs from "node:fs";
import * as path from "node:path";

export interface ProcessTreeMemory {
  rssBytes: number;
  processCount: number;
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

/** Measure the aggregate RSS of a process and every descendant. Linux only;
 * failures return null so command execution remains fail-open. */
export function measureProcessTreeMemory(
  rootPid: number,
  procRoot = "/proc",
): ProcessTreeMemory | null {
  if (process.platform !== "linux" && procRoot === "/proc") {
    return null;
  }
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
  const seen = new Set<number>();
  const pending = [root];
  let rssBytes = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || seen.has(current.pid)) {
      continue;
    }
    seen.add(current.pid);
    rssBytes += current.rssBytes;
    pending.push(...(children.get(current.pid) ?? []));
  }
  return { rssBytes, processCount: seen.size };
}
