import fs from "node:fs";
import path from "node:path";

/**
 * Reap Chromium left behind by the `chrome-devtools-mcp` path.
 *
 * `reapUntrackedBrowserProfiles` already does this for the `openclaw` driver,
 * but it delegates to `stopUntrackedOpenClawChrome`, which returns immediately
 * unless `profile.driver === "openclaw"`. Chrome-MCP profiles are exactly the
 * ones with `driver === "existing-session"`, so that reaper has never touched
 * them: their Chromium is never cleaned up, at boot or otherwise (#273, #335).
 *
 * Ownership is decided strictly, by user-data directory. A process is ours only
 * when its data directory sits inside Easy's managed browser root, so a browser
 * the user launched themselves can never be selected. Parentage is deliberately
 * not used: once the MCP server dies its Chromium is reparented to init, which
 * is the orphan case this exists to clean up.
 */

export interface BrowserProcessEntry {
  pid: number;
  /** argv as read from /proc/<pid>/cmdline, NUL-separated there, split here. */
  cmdline: string[];
}

/** Chromium uses --user-data-dir; the MCP server takes --userDataDir. */
const USER_DATA_FLAGS = ["--user-data-dir", "--userDataDir"] as const;

function extractUserDataDir(cmdline: string[]): string | null {
  for (let index = 0; index < cmdline.length; index += 1) {
    const arg = cmdline[index] ?? "";
    for (const flag of USER_DATA_FLAGS) {
      if (arg === flag) {
        const value = cmdline[index + 1];
        return value && !value.startsWith("--") ? value : null;
      }
      if (arg.startsWith(`${flag}=`)) {
        return arg.slice(flag.length + 1) || null;
      }
    }
  }
  return null;
}

/**
 * Containment by path segment, so a sibling directory whose name merely starts
 * with the root ("/state/browser-scratch" against "/state/browser") is not
 * mistaken for a child.
 */
export function isInsideDirectory(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (resolvedCandidate === resolvedRoot) {
    return true;
  }
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function looksLikeBrowserProcess(cmdline: string[]): boolean {
  const joined = cmdline.join(" ").toLowerCase();
  return (
    joined.includes("chrome-devtools-mcp") ||
    joined.includes("chrome") ||
    joined.includes("chromium")
  );
}

/**
 * Select the processes safe to reap. Strict by design: no user-data directory,
 * or one outside the managed root, means not ours and therefore untouched.
 */
export function selectOwnedBrowserProcesses(params: {
  processes: BrowserProcessEntry[];
  managedRoot: string;
  /** Transports backing live sessions, which must survive. */
  excludePids?: Iterable<number>;
  /**
   * User-data directories of live sessions. Protects a live MCP server's
   * Chromium children, which share its directory but not its pid — the case an
   * in-process gateway restart produces.
   */
  excludeUserDataDirs?: Iterable<string>;
  selfPid?: number;
}): { reap: number[]; declined: Array<{ pid: number; reason: string }> } {
  const exclude = new Set(params.excludePids ?? []);
  const excludeDirs = new Set(
    Array.from(params.excludeUserDataDirs ?? [], (dir) => path.resolve(dir)),
  );
  const selfPid = params.selfPid ?? process.pid;
  const reap: number[] = [];
  const declined: Array<{ pid: number; reason: string }> = [];

  for (const entry of params.processes) {
    if (entry.pid === selfPid || entry.pid <= 1) {
      continue;
    }
    if (!looksLikeBrowserProcess(entry.cmdline)) {
      continue;
    }
    if (exclude.has(entry.pid)) {
      declined.push({ pid: entry.pid, reason: "backs a live session" });
      continue;
    }
    const userDataDir = extractUserDataDir(entry.cmdline);
    if (!userDataDir) {
      declined.push({ pid: entry.pid, reason: "no user-data directory to prove ownership" });
      continue;
    }
    if (!isInsideDirectory(params.managedRoot, userDataDir)) {
      declined.push({
        pid: entry.pid,
        reason: "user-data directory is outside Easy's browser root",
      });
      continue;
    }
    if (excludeDirs.has(path.resolve(userDataDir))) {
      declined.push({ pid: entry.pid, reason: "backs a live session" });
      continue;
    }
    reap.push(entry.pid);
  }

  return { reap, declined };
}

export function readBrowserProcessTable(procRoot = "/proc"): BrowserProcessEntry[] {
  if (process.platform !== "linux") {
    return [];
  }
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  const out: BrowserProcessEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    const pid = Number.parseInt(name, 10);
    try {
      const raw = fs.readFileSync(path.join(procRoot, name, "cmdline"), "utf8");
      const cmdline = raw.split("\0").filter(Boolean);
      if (cmdline.length > 0) {
        out.push({ pid, cmdline });
      }
    } catch {
      // The process exited between readdir and read, or is not ours to inspect.
    }
  }
  return out;
}

export interface ReapOrphanedBrowsersResult {
  reaped: number[];
  declined: Array<{ pid: number; reason: string }>;
}

/**
 * Terminate the selected processes. SIGTERM first so Chromium can flush its
 * profile, then SIGKILL for whatever ignores it. Signalling is best-effort:
 * a process that exits between selection and signal is a success, not an error.
 */
export async function reapOrphanedBrowserProcesses(params: {
  managedRoot: string;
  excludePids?: Iterable<number>;
  excludeUserDataDirs?: Iterable<string>;
  processes?: BrowserProcessEntry[];
  killGraceMs?: number;
  onWarn?: (message: string) => void;
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  wait?: (ms: number) => Promise<void>;
}): Promise<ReapOrphanedBrowsersResult> {
  const processes = params.processes ?? readBrowserProcessTable();
  const { reap, declined } = selectOwnedBrowserProcesses({
    processes,
    managedRoot: params.managedRoot,
    excludePids: params.excludePids,
    excludeUserDataDirs: params.excludeUserDataDirs,
  });
  if (reap.length === 0) {
    return { reaped: [], declined };
  }

  const send =
    params.signal ??
    ((pid: number, sig: NodeJS.Signals) => {
      process.kill(pid, sig);
    });
  const wait =
    params.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (const pid of reap) {
    try {
      send(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  await wait(Math.max(0, params.killGraceMs ?? 2000));
  for (const pid of reap) {
    try {
      send(pid, "SIGKILL");
    } catch {
      // Exited on SIGTERM, which is the expected path.
    }
  }

  params.onWarn?.(
    `Easy browser recovery reaped ${reap.length} orphaned browser process(es) left by a previous session.`,
  );
  return { reaped: reap, declined };
}
