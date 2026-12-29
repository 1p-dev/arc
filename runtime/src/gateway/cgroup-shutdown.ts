import * as fs from "node:fs";
import * as path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";

const logClose = createSubsystemLogger("gateway");

/**
 * Maximum time to wait after sending SIGTERM to remaining processes in the
 * gateway's own systemd service cgroup before returning (systemd's
 * KillMode=mixed SIGKILL remains the backstop once MainPID exits).
 */
export const CLOSE_CGROUP_STOP_GRACE_MS = 2_000;

const DEFAULT_POLL_MS = 50;

export type CgroupShutdownOptions = {
  /** Maximum wait after SIGTERM before returning (default CLOSE_CGROUP_STOP_GRACE_MS). */
  waitMs?: number;
  /** Polling interval for checking whether signaled PIDs exited (default 50 ms). */
  pollMs?: number;
  /** Override platform for tests (default process.platform). */
  platform?: NodeJS.Platform;
  /** Override /proc/self/cgroup path for tests. */
  procSelfCgroupPath?: string;
  /** Override /sys/fs/cgroup root for tests. */
  cgroupRoot?: string;
  /** Override self PID for tests (default process.pid). */
  selfPid?: number;
  /** Override parent PID for tests (default process.ppid). */
  parentPid?: number;
  /** Override process signaling for tests (default process.kill). */
  killProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** Override environment variables for tests (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Override parent-PID lookup for tests (reads /proc/<pid>/stat on live host). */
  readParentPid?: (pid: number) => number | null;
  /** Override sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Override clock for tests. */
  now?: () => number;
};

export type CgroupShutdownResult = {
  /** Resolved cgroup.procs path if running inside a systemd .service cgroup, else null. */
  cgroupProcsPath: string | null;
  /** PIDs that were sent SIGTERM (never includes self, parent, or PID <= 1). */
  signaledPids: number[];
  /** Signaled PIDs still listed in cgroup.procs when the wait ended. */
  remainingPids: number[];
};

function readTextSafe(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Resolve our own systemd `.service` cgroup's `cgroup.procs` path from
 * `/proc/self/cgroup` (cgroup v2 unified hierarchy).
 *
 * Returns null off Linux, when `/proc/self/cgroup` is absent, when running in
 * the root cgroup (`/` — e.g. containers where PID 1 already tears down the
 * PID namespace), or when the cgroup path is not a systemd `.service` unit
 * (e.g. an interactive `session-*.scope` where signaling siblings would kill
 * the operator's shell).
 */
export function resolveOwnSystemdServiceCgroupProcsPath(opts?: {
  platform?: NodeJS.Platform;
  procSelfCgroupPath?: string;
  cgroupRoot?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux") {
    return null;
  }
  const env = opts?.env ?? process.env;
  const isLiveHostProbe = opts?.procSelfCgroupPath === undefined && opts?.cgroupRoot === undefined;
  // Never sweep the live host's cgroup from a test runner (e.g. GitHub-hosted
  // runners execute jobs inside a systemd `.service` unit).
  if (isLiveHostProbe && (Boolean(env.VITEST) || env.NODE_ENV === "test")) {
    return null;
  }
  const procSelfCgroupPath = opts?.procSelfCgroupPath ?? "/proc/self/cgroup";
  const raw = readTextSafe(procSelfCgroupPath);
  if (!raw) {
    return null;
  }
  const v2Line = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("0::"));
  if (!v2Line) {
    return null;
  }
  const relPath = v2Line.slice(3).trim();
  if (!relPath || relPath === "/" || !relPath.startsWith("/")) {
    return null;
  }
  // Only sweep processes belonging to a systemd `.service` unit cgroup,
  // never the root cgroup or an interactive user `.scope`.
  if (!relPath.endsWith(".service") || relPath.split("/").includes("..")) {
    return null;
  }
  const normalizedRel = path.posix.normalize(relPath);
  if (!normalizedRel.startsWith("/") || normalizedRel === "/") {
    return null;
  }
  // When the gateway knows its own systemd unit, never sweep a different unit.
  const configuredUnit = env.PLAYER_ONE_SYSTEMD_UNIT?.trim();
  if (configuredUnit) {
    const expectedUnit = configuredUnit.endsWith(".service") ? configuredUnit : `${configuredUnit}.service`;
    if (path.posix.basename(normalizedRel) !== expectedUnit) {
      return null;
    }
  }
  const cgroupRoot = opts?.cgroupRoot ?? "/sys/fs/cgroup";
  const procsPath = path.join(cgroupRoot, normalizedRel, "cgroup.procs");
  if (!fs.existsSync(procsPath)) {
    return null;
  }
  return procsPath;
}

function defaultReadParentPid(pid: number): number | null {
  const raw = readTextSafe(`/proc/${pid}/stat`);
  if (!raw) {
    return null;
  }
  // Process comm is wrapped in parentheses and may contain spaces or parentheses.
  const closeParen = raw.lastIndexOf(")");
  if (closeParen === -1) {
    return null;
  }
  const fields = raw
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  // Field 0 is state, field 1 is ppid.
  const ppid = Number.parseInt(fields[1] ?? "", 10);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

function collectAncestorsAboveParent(parentPid: number, readParentPid: (pid: number) => number | null): Set<number> {
  const ancestors = new Set<number>();
  if (!Number.isInteger(parentPid) || parentPid <= 1) {
    return ancestors;
  }
  let current = readParentPid(parentPid);
  for (let hops = 0; hops < 64 && current !== null && current > 1; hops++) {
    if (ancestors.has(current)) {
      break;
    }
    ancestors.add(current);
    current = readParentPid(current);
  }
  return ancestors;
}

export function readCgroupProcsPids(procsPath: string): number[] {
  const raw = readTextSafe(procsPath);
  if (!raw) {
    return [];
  }
  const pids = new Set<number>();
  for (const token of raw.split(/\s+/)) {
    if (!token) {
      continue;
    }
    const pid = Number.parseInt(token, 10);
    if (Number.isInteger(pid) && pid > 1) {
      pids.add(pid);
    }
  }
  return [...pids];
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function defaultKill(pid: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid, signal);
}

/**
 * Under `KillMode=mixed`, systemd sends SIGTERM only to MainPID on stop and
 * SIGKILLs remaining cgroup processes once MainPID exits. Processes the
 * gateway did not stop itself (such as non-isolated ACP adapters, Sidekick
 * bridges, or exec children like `git` holding `.git/index.lock`) would
 * otherwise jump straight to SIGKILL without a chance to clean up.
 *
 * Called on full gateway shutdown AFTER the drain and hosted-app teardown:
 * sends SIGTERM to every remaining PID in this service's own `cgroup.procs`
 * except self and parent, then waits up to `waitMs` (default 2 s) for them to
 * exit. No-op off systemd; never touches PIDs outside our own cgroup.
 */
export async function terminateSystemdCgroupChildren(opts: CgroupShutdownOptions = {}): Promise<CgroupShutdownResult> {
  const isLiveHostProbe = opts.procSelfCgroupPath === undefined && opts.cgroupRoot === undefined;
  const procsPath = resolveOwnSystemdServiceCgroupProcsPath({
    platform: opts.platform,
    procSelfCgroupPath: opts.procSelfCgroupPath,
    cgroupRoot: opts.cgroupRoot,
    env: opts.env,
  });
  if (!procsPath) {
    return { cgroupProcsPath: null, signaledPids: [], remainingPids: [] };
  }

  const selfPid = opts.selfPid ?? process.pid;
  const parentPid = opts.parentPid ?? process.ppid;
  const killProcess = opts.killProcess ?? defaultKill;
  const readParentPid = opts.readParentPid ?? (isLiveHostProbe ? defaultReadParentPid : () => null);
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const waitMs = Math.max(0, opts.waitMs ?? CLOSE_CGROUP_STOP_GRACE_MS);
  const pollMs = Math.max(1, opts.pollMs ?? DEFAULT_POLL_MS);

  const allPids = readCgroupProcsPids(procsPath);
  const allPidsSet = new Set(allPids);
  const higherAncestors = collectAncestorsAboveParent(parentPid, readParentPid);
  // If an ancestor above our immediate parent lives in the same `.service`
  // cgroup, this process is nested inside another service (such as a hosted CI
  // runner or SSH daemon), not running as that unit's own gateway.
  for (const ancestor of higherAncestors) {
    if (allPidsSet.has(ancestor)) {
      return { cgroupProcsPath: null, signaledPids: [], remainingPids: [] };
    }
  }

  const candidates = allPids.filter((pid) => pid !== selfPid && pid !== parentPid && !higherAncestors.has(pid));
  if (candidates.length === 0) {
    return { cgroupProcsPath: procsPath, signaledPids: [], remainingPids: [] };
  }

  const signaled: number[] = [];
  for (const pid of candidates) {
    try {
      killProcess(pid, "SIGTERM");
      signaled.push(pid);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") {
        logClose.warn(`close: could not SIGTERM cgroup pid ${pid}: ${String(err)}`);
      }
    }
  }

  if (signaled.length === 0) {
    return { cgroupProcsPath: procsPath, signaledPids: [], remainingPids: [] };
  }

  const signaledSet = new Set(signaled);
  const stillRunning = (): number[] => {
    const liveInCgroup = new Set(readCgroupProcsPids(procsPath));
    const remaining: number[] = [];
    for (const pid of signaledSet) {
      if (!liveInCgroup.has(pid)) {
        continue;
      }
      try {
        killProcess(pid, 0);
        remaining.push(pid);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EPERM") {
          remaining.push(pid);
        }
      }
    }
    return remaining;
  };

  const deadline = now() + waitMs;
  let remaining = stillRunning();
  while (remaining.length > 0 && now() < deadline) {
    const nextWait = Math.min(pollMs, Math.max(1, deadline - now()));
    await sleep(nextWait);
    remaining = stillRunning();
  }

  if (remaining.length > 0) {
    logClose.info(
      `close: sent SIGTERM to ${signaled.length} cgroup child(ren); ${remaining.length} still running after ${waitMs} ms (systemd SIGKILL backstop will reap them)`,
    );
  }
  return {
    cgroupProcsPath: procsPath,
    signaledPids: signaled,
    remainingPids: remaining,
  };
}
