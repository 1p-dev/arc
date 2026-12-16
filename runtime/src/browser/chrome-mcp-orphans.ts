import fs from "node:fs";
import path from "node:path";
import { isWithin } from "../canon/paths.js";

/**
 * Reap Chromium left behind by the `chrome-devtools-mcp` path.
 *
 * `reapUntrackedBrowserProfiles` already does this for the `player-one` driver,
 * but it delegates to `stopUntrackedPlayerOneChrome`, which returns immediately
 * unless `profile.driver === "player-one"`. Chrome-MCP profiles are exactly the
 * ones with `driver === "existing-session"`, so that reaper has never touched
 * them: their Chromium is never cleaned up, at boot or otherwise (#273, #335).
 *
 * Ownership starts with an exact user-data directory inside one of Player One's
 * managed browser roots (`resolvePlayerOneManagedBrowserRoots`: one on bare
 * metal, two on a k8s tenant). Browser subprocesses that omit the flag inherit
 * ownership only through their live /proc parent chain in the same snapshot. A
 * browser the user launched themselves can therefore never seed an owned tree.
 */

export interface BrowserProcessEntry {
  pid: number;
  /** Parent pid from /proc/<pid>/stat, used to prove ownership of browser children. */
  parentPid?: number;
  /** argv from /proc/<pid>/cmdline. Some Snap launchers pack the command into one entry. */
  cmdline: string[];
  /** Linux /proc start time, used to distinguish a reused pid. */
  startTimeTicks?: string;
  /** Anonymous resident memory from /proc/<pid>/status (RssAnon). */
  rssAnonBytes?: number;
}

export interface BrowserProcessSnapshot {
  /** False when this host cannot provide a trustworthy process inventory. */
  available: boolean;
  processes: BrowserProcessEntry[];
}

/** Chromium uses --user-data-dir; the MCP server takes --userDataDir. */
const USER_DATA_FLAGS = ["--user-data-dir", "--userDataDir"] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function uniqueFlagValue(values: string[]): string | null {
  const first = values[0];
  return first && values.every((value) => value === first) ? first : null;
}

function extractExactFlagValues(cmdline: string[]): string[] | null {
  const values: string[] = [];
  for (let index = 0; index < cmdline.length; index += 1) {
    const arg = cmdline[index] ?? "";
    for (const flag of USER_DATA_FLAGS) {
      if (arg === flag) {
        const value = cmdline[index + 1];
        if (!value || value.startsWith("--")) {
          return null;
        }
        values.push(value);
        index += 1;
        break;
      }
      if (arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1);
        if (!value) {
          return null;
        }
        values.push(value);
        break;
      }
    }
  }
  return values;
}

function isHorizontalWhitespace(value: string | undefined): boolean {
  return value === " " || value === "\t";
}

function parsePackedFlagValue(command: string, flagEnd: number): { value: string; end: number } | null {
  let valueStart = flagEnd;
  if (command[valueStart] === "=") {
    valueStart += 1;
    if (valueStart >= command.length || isHorizontalWhitespace(command[valueStart])) {
      return null;
    }
  } else if (isHorizontalWhitespace(command[valueStart])) {
    while (isHorizontalWhitespace(command[valueStart])) {
      valueStart += 1;
    }
    if (valueStart >= command.length || command[valueStart] === "=") {
      return null;
    }
  } else {
    return null;
  }

  const quote = command[valueStart];
  if (quote === '"' || quote === "'") {
    const quoteEnd = command.indexOf(quote, valueStart + 1);
    if (quoteEnd === -1 || quoteEnd === valueStart + 1) {
      return null;
    }
    const end = quoteEnd + 1;
    if (end < command.length && !isHorizontalWhitespace(command[end])) {
      return null;
    }
    return { value: command.slice(valueStart + 1, quoteEnd), end };
  }

  let end = valueStart;
  while (end < command.length && !isHorizontalWhitespace(command[end])) {
    end += 1;
  }
  const value = command.slice(valueStart, end);
  return value ? { value, end } : null;
}

function extractPackedFlagValues(command: string): string[] | null {
  const flags = USER_DATA_FLAGS.map(escapeRegExp).join("|");
  const pattern = new RegExp(`(^|[ \\t])(${flags})(?=$|[ =\\t])`, "g");
  const values: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(command)) !== null) {
    const flagEnd = match.index + (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const parsed = parsePackedFlagValue(command, flagEnd);
    if (!parsed) {
      return null;
    }
    values.push(parsed.value);
    pattern.lastIndex = parsed.end;
  }
  return values;
}

export function extractBrowserUserDataDir(cmdline: string[]): string | null {
  const values = cmdline.length === 1 ? extractPackedFlagValues(cmdline[0] ?? "") : extractExactFlagValues(cmdline);
  return values ? uniqueFlagValue(values) : null;
}

/**
 * Containment by path segment, so a sibling directory whose name merely starts
 * with the root ("/state/browser-scratch" against "/state/browser") is not
 * mistaken for a child.
 */
export function isInsideDirectory(root: string, candidate: string): boolean {
  // Through the canon API, which also compares by realpath: the managed root
  // is derived (`<configHome>/browser`) while `userDataDir` is PERSISTED in the
  // browser profile, so the two can reach one directory by different paths.
  return isWithin(root, candidate);
}

/**
 * Is `candidate` inside any of the managed browser roots? Every ownership check
 * asks this rather than `isInsideDirectory` against one root, because the
 * default profile and the other managed profiles live under different roots on
 * a k8s tenant (`resolvePlayerOneManagedBrowserRoots`).
 */
export function isInsideManagedBrowserRoots(managedRoots: readonly string[], candidate: string): boolean {
  return managedRoots.some((root) => isInsideDirectory(root, candidate));
}

const BROWSER_EXECUTABLE_PATTERN =
  /^(?:chrome|chrome_crashpad_handler|chrome-headless-shell|headless_shell|chrome-wrapper|chromium|chromium-browser|google-chrome|google-chrome-stable|brave|brave-browser|msedge|microsoft-edge)$/;

function extractPackedExecutable(command: string): string {
  const trimmed = command.trimStart();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    const end = trimmed.indexOf(quote, 1);
    return end > 1 ? trimmed.slice(1, end) : trimmed.slice(1);
  }
  return trimmed.match(/^\S+/)?.[0] ?? "";
}

function looksLikeBrowserProcess(cmdline: string[]): boolean {
  const executableArg = cmdline.length === 1 ? extractPackedExecutable(cmdline[0] ?? "") : (cmdline[0] ?? "");
  const executable = path
    .basename(executableArg)
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (BROWSER_EXECUTABLE_PATTERN.test(executable)) {
    return true;
  }

  const hasExactMcpExecutable = cmdline.some((arg) => {
    const normalized = arg.replaceAll("\\", "/").toLowerCase();
    return normalized.split("/").some((segment) => /^(?:chrome-devtools-mcp|chrome-devtools-mcp@[^/]+)$/.test(segment));
  });
  if (hasExactMcpExecutable) {
    return true;
  }

  if (cmdline.length !== 1) {
    return false;
  }
  const packed = (cmdline[0] ?? "").replaceAll("\\", "/").toLowerCase();
  return /(?:^|\s)chrome-devtools-mcp(?:@\S+)?(?=$|\s)/.test(packed);
}

function parseLinuxProcStat(stat: string): {
  parentPid?: number;
  startTimeTicks?: string;
} {
  const commandEnd = stat.lastIndexOf(")");
  const fieldsAfterCommand =
    commandEnd >= 0
      ? stat
          .slice(commandEnd + 1)
          .trim()
          .split(/\s+/)
      : [];
  const startTimeTicks = fieldsAfterCommand[19];
  const parsedParentPid = Number.parseInt(fieldsAfterCommand[1] ?? "", 10);
  return {
    ...(Number.isSafeInteger(parsedParentPid) && parsedParentPid > 0 ? { parentPid: parsedParentPid } : {}),
    ...(startTimeTicks ? { startTimeTicks } : {}),
  };
}

/** Read the PID-reuse-resistant Linux identity used by visual-browser diagnostics. */
export function readBrowserProcessStartTimeTicks(pid: number, procRoot = "/proc"): string | null {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 1) {
    return null;
  }
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    return parseLinuxProcStat(stat).startTimeTicks ?? null;
  } catch {
    return null;
  }
}

/**
 * Select browser processes descended from an exact, still-live process identity.
 *
 * This is diagnostic-only. It deliberately does not broaden the managed-profile
 * selector used by the destructive orphan reaper.
 */
export function selectBrowserProcessDescendants(params: {
  processes: BrowserProcessEntry[];
  rootPid: number;
  rootStartTimeTicks: string;
  selfPid?: number;
}): number[] {
  if (!Number.isSafeInteger(params.rootPid) || params.rootPid <= 1 || !params.rootStartTimeTicks) {
    return [];
  }
  const root = params.processes.find((entry) => entry.pid === params.rootPid);
  if (!root || root.startTimeTicks !== params.rootStartTimeTicks) {
    return [];
  }

  const selfPid = params.selfPid ?? process.pid;
  const byPid = new Map(params.processes.map((entry) => [entry.pid, entry]));
  const descendsFromRoot = (entry: BrowserProcessEntry): boolean => {
    let current: BrowserProcessEntry | undefined = entry;
    const seen = new Set<number>();
    while (current && !seen.has(current.pid)) {
      if (current.pid === root.pid) {
        return true;
      }
      seen.add(current.pid);
      current = current.parentPid ? byPid.get(current.parentPid) : undefined;
    }
    return false;
  };

  return params.processes
    .filter(
      (entry) =>
        entry.pid > 1 && entry.pid !== selfPid && looksLikeBrowserProcess(entry.cmdline) && descendsFromRoot(entry),
    )
    .map((entry) => entry.pid);
}

/**
 * Select the processes safe to reap. Strict by design: ownership requires either
 * an exact managed user-data directory or descent from such a browser process in
 * this same inventory. An outside or unproved tree remains untouched.
 */
export function selectOwnedBrowserProcesses(params: {
  processes: BrowserProcessEntry[];
  /** `resolvePlayerOneManagedBrowserRoots()` in production. */
  managedRoots: readonly string[];
  /** When set, select only processes using one of these exact directories. */
  includeUserDataDirs?: Iterable<string>;
  /** Transports backing live sessions, which must survive. */
  excludePids?: Iterable<number>;
  /**
   * User-data directories of live sessions. Protects a live MCP server's
   * Chromium children, which share its directory but not its pid — the case an
   * in-process runtime restart produces.
   */
  excludeUserDataDirs?: Iterable<string>;
  selfPid?: number;
}): { reap: number[]; declined: Array<{ pid: number; reason: string }> } {
  const exclude = new Set(params.excludePids ?? []);
  const excludeDirs = new Set(Array.from(params.excludeUserDataDirs ?? [], (dir) => path.resolve(dir)));
  const includeDirs = params.includeUserDataDirs
    ? new Set(Array.from(params.includeUserDataDirs, (dir) => path.resolve(dir)))
    : null;
  const selfPid = params.selfPid ?? process.pid;
  type Ownership = "owned" | "protected" | "foreign" | "out-of-scope" | "unknown";
  const candidates = params.processes.filter(
    (entry) => entry.pid !== selfPid && entry.pid > 1 && looksLikeBrowserProcess(entry.cmdline),
  );
  const byPid = new Map(candidates.map((entry) => [entry.pid, entry]));
  const ownership = new Map<number, Ownership>();

  // Direct profile evidence is authoritative. Chrome subprocesses commonly
  // omit --user-data-dir, so a second pass below inherits only from a proved
  // browser ancestor in this same /proc snapshot.
  for (const entry of candidates) {
    if (exclude.has(entry.pid)) {
      ownership.set(entry.pid, "protected");
      continue;
    }
    const userDataDir = extractBrowserUserDataDir(entry.cmdline);
    if (!userDataDir) {
      ownership.set(entry.pid, "unknown");
      continue;
    }
    if (!isInsideManagedBrowserRoots(params.managedRoots, userDataDir)) {
      ownership.set(entry.pid, "foreign");
      continue;
    }
    const resolvedUserDataDir = path.resolve(userDataDir);
    if (includeDirs && !includeDirs.has(resolvedUserDataDir)) {
      ownership.set(entry.pid, "out-of-scope");
      continue;
    }
    ownership.set(entry.pid, excludeDirs.has(resolvedUserDataDir) ? "protected" : "owned");
  }

  const resolveOwnership = (entry: BrowserProcessEntry, seen = new Set<number>()): Ownership => {
    const direct = ownership.get(entry.pid) ?? "unknown";
    if (direct !== "unknown") {
      return direct;
    }
    if (seen.has(entry.pid) || !entry.parentPid) {
      return "unknown";
    }
    seen.add(entry.pid);
    const parent = byPid.get(entry.parentPid);
    if (!parent) {
      return "unknown";
    }
    const inherited = resolveOwnership(parent, seen);
    if (inherited !== "unknown") {
      ownership.set(entry.pid, inherited);
    }
    return inherited;
  };

  const reap: number[] = [];
  const declined: Array<{ pid: number; reason: string }> = [];
  for (const entry of candidates) {
    const result = resolveOwnership(entry);
    if (result === "owned") {
      reap.push(entry.pid);
    } else if (result === "protected") {
      declined.push({ pid: entry.pid, reason: "backs a live session" });
    } else if (result === "foreign") {
      declined.push({
        pid: entry.pid,
        reason: "user-data directory is outside Player One's browser root",
      });
    } else if (result === "unknown") {
      declined.push({ pid: entry.pid, reason: "no user-data directory to prove ownership" });
    }
  }

  return { reap, declined };
}

function readBrowserProcessTableInternal(procRoot: string, options: { required: boolean }): BrowserProcessSnapshot {
  if (process.platform !== "linux") {
    if (options.required) {
      throw new Error("browser process inspection requires Linux /proc");
    }
    return { available: false, processes: [] };
  }
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch (err) {
    if (options.required) {
      throw new Error(`browser process inspection could not read ${procRoot}: ${String(err)}`, {
        cause: err,
      });
    }
    return { available: false, processes: [] };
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
        let parentPid: number | undefined;
        let startTimeTicks: string | undefined;
        try {
          const stat = fs.readFileSync(path.join(procRoot, name, "stat"), "utf8");
          ({ parentPid, startTimeTicks } = parseLinuxProcStat(stat));
        } catch {
          // Command-line ownership is still useful when start-time metadata races away.
        }
        let rssAnonBytes: number | undefined;
        try {
          const status = fs.readFileSync(path.join(procRoot, name, "status"), "utf8");
          const rssAnonKiB = /^RssAnon:\s+(\d+)\s+kB\s*$/m.exec(status)?.[1];
          if (rssAnonKiB) {
            const parsedKiB = Number.parseInt(rssAnonKiB, 10);
            const parsedBytes = parsedKiB * 1024;
            if (Number.isSafeInteger(parsedBytes) && parsedBytes >= 0) {
              rssAnonBytes = parsedBytes;
            }
          }
        } catch {
          // A raced or restricted status file leaves memory unknown, not zero.
        }
        out.push({
          pid,
          cmdline,
          ...(parentPid !== undefined ? { parentPid } : {}),
          ...(startTimeTicks ? { startTimeTicks } : {}),
          ...(rssAnonBytes !== undefined ? { rssAnonBytes } : {}),
        });
      }
    } catch {
      // The process exited between readdir and read, or is not ours to inspect.
    }
  }
  return { available: true, processes: out };
}

export function readBrowserProcessSnapshot(procRoot = "/proc"): BrowserProcessSnapshot {
  return readBrowserProcessTableInternal(procRoot, { required: false });
}

export function readBrowserProcessTable(procRoot = "/proc"): BrowserProcessEntry[] {
  return readBrowserProcessSnapshot(procRoot).processes;
}

function readBrowserProcessTableRequired(procRoot = "/proc"): BrowserProcessEntry[] {
  return readBrowserProcessTableInternal(procRoot, { required: true }).processes;
}

export interface ReapOrphanedBrowsersResult {
  reaped: number[];
  remaining: number[];
  declined: Array<{ pid: number; reason: string }>;
}

export interface TerminateOwnedBrowserProcessesResult {
  matched: number[];
  terminated: number[];
  remaining: number[];
  declined: Array<{ pid: number; reason: string }>;
}

/**
 * Terminate an ownership-proved browser set and re-prove ownership before
 * every escalation. A reused pid or a process that changed command line is
 * never signalled merely because it appeared in the first scan.
 */
export async function terminateOwnedBrowserProcesses(params: {
  managedRoots: readonly string[];
  includeUserDataDirs?: Iterable<string>;
  excludePids?: Iterable<number>;
  excludeUserDataDirs?: Iterable<string>;
  processes?: BrowserProcessEntry[];
  readProcesses?: () => BrowserProcessEntry[];
  killGraceMs?: number;
  verifyGraceMs?: number;
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  wait?: (ms: number) => Promise<void>;
}): Promise<TerminateOwnedBrowserProcessesResult> {
  const read = params.readProcesses ?? (() => params.processes ?? readBrowserProcessTableRequired());
  const scan = () => {
    const processes = read();
    return {
      processes,
      selection: selectOwnedBrowserProcesses({
        processes,
        managedRoots: params.managedRoots,
        includeUserDataDirs: params.includeUserDataDirs,
        excludePids: params.excludePids,
        excludeUserDataDirs: params.excludeUserDataDirs,
      }),
    };
  };
  const initialScan = scan();
  const initial = initialScan.selection;
  if (initial.reap.length === 0) {
    return { matched: [], terminated: [], remaining: [], declined: initial.declined };
  }
  const initialByPid = new Map(
    initialScan.processes.filter((entry) => initial.reap.includes(entry.pid)).map((entry) => [entry.pid, entry]),
  );
  const isSameInitialProcess = (entry: BrowserProcessEntry): boolean => {
    const original = initialByPid.get(entry.pid);
    if (!original) {
      return false;
    }
    if (original.startTimeTicks !== undefined && entry.startTimeTicks !== undefined) {
      return original.startTimeTicks === entry.startTimeTicks;
    }
    if (original.startTimeTicks !== entry.startTimeTicks) {
      return false;
    }
    return JSON.stringify(original.cmdline) === JSON.stringify(entry.cmdline);
  };
  const survivingInitialPids = (current: ReturnType<typeof scan>): number[] => {
    const selected = new Set(current.selection.reap);
    return current.processes
      .filter((entry) => selected.has(entry.pid) && isSameInitialProcess(entry))
      .map((entry) => entry.pid);
  };

  const send =
    params.signal ??
    ((pid: number, sig: NodeJS.Signals) => {
      process.kill(pid, sig);
    });
  const wait = params.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const signalAll = (pids: number[], sig: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        send(pid, sig);
      } catch {
        // The process exited between the ownership scan and the signal.
      }
    }
  };

  signalAll(initial.reap, "SIGTERM");
  await wait(Math.max(0, params.killGraceMs ?? 2000));

  const afterTerm = survivingInitialPids(scan());
  signalAll(afterTerm, "SIGKILL");
  if (afterTerm.length > 0) {
    await wait(Math.max(0, params.verifyGraceMs ?? 100));
  }

  const remaining = survivingInitialPids(scan());
  const remainingSet = new Set(remaining);
  return {
    matched: initial.reap,
    terminated: initial.reap.filter((pid) => !remainingSet.has(pid)),
    remaining,
    declined: initial.declined,
  };
}

/**
 * Terminate the selected processes. SIGTERM first so Chromium can flush its
 * profile, then SIGKILL for whatever ignores it. Signalling is best-effort:
 * a process that exits between selection and signal is a success, not an error.
 */
export async function reapOrphanedBrowserProcesses(params: {
  managedRoots: readonly string[];
  excludePids?: Iterable<number>;
  excludeUserDataDirs?: Iterable<string>;
  processes?: BrowserProcessEntry[];
  readProcesses?: () => BrowserProcessEntry[];
  killGraceMs?: number;
  verifyGraceMs?: number;
  onWarn?: (message: string) => void;
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  wait?: (ms: number) => Promise<void>;
}): Promise<ReapOrphanedBrowsersResult> {
  const result = await terminateOwnedBrowserProcesses(params);

  if (result.terminated.length > 0) {
    params.onWarn?.(
      `Player One browser recovery reaped ${result.terminated.length} orphaned browser process(es) left by a previous session.`,
    );
  }
  if (result.remaining.length > 0) {
    params.onWarn?.(
      `Player One browser recovery could not stop ${result.remaining.length} ownership-proved browser process(es).`,
    );
  }
  return {
    reaped: result.terminated,
    remaining: result.remaining,
    declined: result.declined,
  };
}
