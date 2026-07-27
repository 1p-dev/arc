import { spawn } from "node:child_process";
import { listUnixProcessTreePids } from "./unix-process-tree.js";

const DEFAULT_GRACE_MS = 3000;
const MAX_GRACE_MS = 60_000;

/**
 * Best-effort process-tree termination with graceful shutdown.
 * - Windows: use taskkill /T to include descendants. Sends SIGTERM-equivalent
 *   first (without /F), then force-kills if process survives.
 * - Unix: signal the private process group and a captured descendant tree,
 *   then force-kill survivors after the grace period.
 *
 * This gives child processes a chance to clean up (close connections, remove
 * temp files, terminate their own children) before being hard-killed.
 */
export function killProcessTree(pid: number, opts?: { graceMs?: number }): void {
  if (!Number.isFinite(pid) || pid <= 0) {
    return;
  }

  const graceMs = normalizeGraceMs(opts?.graceMs);

  if (process.platform === "win32") {
    killProcessTreeWindows(pid, graceMs);
    return;
  }

  killProcessTreeUnix(pid, graceMs);
}

function normalizeGraceMs(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_GRACE_MS;
  }
  return Math.max(0, Math.min(MAX_GRACE_MS, Math.floor(value)));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalUnixTarget(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function killProcessTreeUnix(pid: number, graceMs: number): void {
  // Service-managed commands have historically run inside the gateway's
  // process group. Capture descendants before touching the root so that a
  // fast-exiting shell cannot orphan children and hide them from later scans.
  const capturedPids = [pid, ...listUnixProcessTreePids(pid)];
  const signalCapturedTree = (signal: NodeJS.Signals) => {
    const groupSignaled = signalUnixTarget(-pid, signal);
    let anySignaled = groupSignaled;
    for (const targetPid of capturedPids) {
      anySignaled = signalUnixTarget(targetPid, signal) || anySignaled;
    }
    return anySignaled;
  };

  if (!signalCapturedTree("SIGTERM")) {
    return;
  }

  // Re-scan any surviving captured branch before the hard kill. This covers a
  // child that forked during the grace window while retaining the original
  // snapshot for children already re-parented away from the shell.
  setTimeout(() => {
    const groupAlive = isProcessAlive(-pid);
    const alivePids = capturedPids.filter((targetPid) => isProcessAlive(targetPid));
    if (!groupAlive && alivePids.length === 0) {
      return;
    }
    const forcePids = new Set(alivePids);
    for (const targetPid of alivePids) {
      for (const descendantPid of listUnixProcessTreePids(targetPid)) {
        forcePids.add(descendantPid);
      }
    }
    if (groupAlive) {
      signalUnixTarget(-pid, "SIGKILL");
    }
    for (const targetPid of forcePids) {
      signalUnixTarget(targetPid, "SIGKILL");
    }
  }, graceMs).unref(); // Don't block event loop exit
}

function runTaskkill(args: string[]): void {
  try {
    spawn("taskkill", args, {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
  } catch {
    // Ignore taskkill spawn failures
  }
}

function killProcessTreeWindows(pid: number, graceMs: number): void {
  // Step 1: Try graceful termination (taskkill without /F)
  runTaskkill(["/T", "/PID", String(pid)]);

  // Step 2: Wait grace period, then force kill only if pid still exists.
  // This avoids unconditional delayed /F kills after graceful shutdown.
  setTimeout(() => {
    if (!isProcessAlive(pid)) {
      return;
    }
    runTaskkill(["/F", "/T", "/PID", String(pid)]);
  }, graceMs).unref(); // Don't block event loop exit
}
