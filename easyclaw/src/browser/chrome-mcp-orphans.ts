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
  /** argv from /proc/<pid>/cmdline. Some Snap launchers pack the command into one entry. */
  cmdline: string[];
  /** Linux /proc start time, used to distinguish a reused pid. */
  startTimeTicks?: string;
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

function parsePackedFlagValue(
  command: string,
  flagEnd: number,
): { value: string; end: number } | null {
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
  const values =
    cmdline.length === 1
      ? extractPackedFlagValues(cmdline[0] ?? "")
      : extractExactFlagValues(cmdline);
  return values ? uniqueFlagValue(values) : null;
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

const BROWSER_EXECUTABLE_PATTERN =
  /^(?:chrome|chrome-wrapper|chromium|chromium-browser|google-chrome|google-chrome-stable|brave|brave-browser|msedge|microsoft-edge)$/;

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
  const executableArg =
    cmdline.length === 1 ? extractPackedExecutable(cmdline[0] ?? "") : (cmdline[0] ?? "");
  const executable = path
    .basename(executableArg)
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (BROWSER_EXECUTABLE_PATTERN.test(executable)) {
    return true;
  }

  const hasExactMcpExecutable = cmdline.some((arg) => {
    const normalized = arg.replaceAll("\\", "/").toLowerCase();
    return normalized
      .split("/")
      .some((segment) => /^(?:chrome-devtools-mcp|chrome-devtools-mcp@[^/]+)$/.test(segment));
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

/**
 * Select the processes safe to reap. Strict by design: no user-data directory,
 * or one outside the managed root, means not ours and therefore untouched.
 */
export function selectOwnedBrowserProcesses(params: {
  processes: BrowserProcessEntry[];
  managedRoot: string;
  /** When set, select only processes using one of these exact directories. */
  includeUserDataDirs?: Iterable<string>;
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
  const includeDirs = params.includeUserDataDirs
    ? new Set(Array.from(params.includeUserDataDirs, (dir) => path.resolve(dir)))
    : null;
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
    const userDataDir = extractBrowserUserDataDir(entry.cmdline);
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
    if (includeDirs && !includeDirs.has(path.resolve(userDataDir))) {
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

function readBrowserProcessTableInternal(
  procRoot: string,
  options: { required: boolean },
): BrowserProcessEntry[] {
  if (process.platform !== "linux") {
    if (options.required) {
      throw new Error("browser process inspection requires Linux /proc");
    }
    return [];
  }
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch (err) {
    if (options.required) {
      throw new Error(`browser process inspection could not read ${procRoot}: ${String(err)}`);
    }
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
        let startTimeTicks: string | undefined;
        try {
          const stat = fs.readFileSync(path.join(procRoot, name, "stat"), "utf8");
          const commandEnd = stat.lastIndexOf(")");
          const fieldsAfterCommand =
            commandEnd >= 0
              ? stat
                  .slice(commandEnd + 1)
                  .trim()
                  .split(/\s+/)
              : [];
          startTimeTicks = fieldsAfterCommand[19];
        } catch {
          // Command-line ownership is still useful when start-time metadata races away.
        }
        out.push({ pid, cmdline, ...(startTimeTicks ? { startTimeTicks } : {}) });
      }
    } catch {
      // The process exited between readdir and read, or is not ours to inspect.
    }
  }
  return out;
}

export function readBrowserProcessTable(procRoot = "/proc"): BrowserProcessEntry[] {
  return readBrowserProcessTableInternal(procRoot, { required: false });
}

function readBrowserProcessTableRequired(procRoot = "/proc"): BrowserProcessEntry[] {
  return readBrowserProcessTableInternal(procRoot, { required: true });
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
  managedRoot: string;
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
  const read =
    params.readProcesses ?? (() => params.processes ?? readBrowserProcessTableRequired());
  const scan = () => {
    const processes = read();
    return {
      processes,
      selection: selectOwnedBrowserProcesses({
        processes,
        managedRoot: params.managedRoot,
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
    initialScan.processes
      .filter((entry) => initial.reap.includes(entry.pid))
      .map((entry) => [entry.pid, entry]),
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
  const wait =
    params.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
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
  managedRoot: string;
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
      `Easy browser recovery reaped ${result.terminated.length} orphaned browser process(es) left by a previous session.`,
    );
  }
  if (result.remaining.length > 0) {
    params.onWarn?.(
      `Easy browser recovery could not stop ${result.remaining.length} ownership-proved browser process(es).`,
    );
  }
  return {
    reaped: result.terminated,
    remaining: result.remaining,
    declined: result.declined,
  };
}
