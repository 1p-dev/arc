import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

type ProcessParent = {
  pid: number;
  ppid: number;
};

const MAX_PROCESSES = 4096;

function readLinuxProcessTable(procRoot = "/proc"): ProcessParent[] {
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const table: ProcessParent[] = [];
  for (const name of names) {
    if (table.length >= MAX_PROCESSES || !/^\d+$/.test(name)) {
      continue;
    }
    try {
      const text = fs.readFileSync(path.join(procRoot, name, "status"), "utf8");
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(text)?.[1]);
      const pid = Number(name);
      if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) {
        table.push({ pid, ppid });
      }
    } catch {
      // Processes can exit while /proc is being scanned.
    }
  }
  return table;
}

function readPsProcessTable(): ProcessParent[] {
  try {
    const result = spawnSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
      return [];
    }
    return result.stdout
      .split(/\r?\n/)
      .slice(0, MAX_PROCESSES)
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(
        (values): values is [number, number] =>
          Number.isInteger(values[0]) &&
          values[0] > 0 &&
          Number.isInteger(values[1]) &&
          values[1] >= 0,
      )
      .map(([pid, ppid]) => ({ pid, ppid }));
  } catch {
    return [];
  }
}

/**
 * Return every descendant of a Unix process, deepest children first. Linux
 * reads /proc directly; other Unix hosts use the standard ps process table.
 */
export function listUnixProcessTreePids(
  rootPid: number,
  options: { procRoot?: string } = {},
): number[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || process.platform === "win32") {
    return [];
  }
  const table =
    process.platform === "linux"
      ? readLinuxProcessTable(options.procRoot ?? "/proc")
      : readPsProcessTable();
  const children = new Map<number, number[]>();
  for (const entry of table) {
    const entries = children.get(entry.ppid) ?? [];
    entries.push(entry.pid);
    children.set(entry.ppid, entries);
  }

  const descendants: number[] = [];
  const seen = new Set<number>([rootPid]);
  const visit = (pid: number) => {
    for (const childPid of children.get(pid) ?? []) {
      if (seen.has(childPid)) {
        continue;
      }
      seen.add(childPid);
      visit(childPid);
      descendants.push(childPid);
    }
  };
  visit(rootPid);
  return descendants;
}
