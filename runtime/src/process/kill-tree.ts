import { spawn } from "node:child_process";
import fs from "node:fs";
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
  // Service-managed commands have historically run inside the runtime's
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

const END_POLL_MS = 50;
/** How long the processes still there after SIGKILL get to go before the end gives up waiting. */
const END_KILL_WAIT_MS = 2000;

/**
 * End a process and every process under it, and resolve once they are gone:
 * SIGTERM to the whole tree, then SIGKILL to whatever is left after the grace.
 * The tree is captured before the first signal, so a child its parent's death
 * re-parents is still ended, and a process in a group or session of its own
 * (the shell a coding CLI starts for each command) is reached by its pid.
 * Resolves with the pids it found running, none when the root had gone; it
 * never throws.
 */
export async function endProcessTree(pid: number, opts?: { graceMs?: number }): Promise<number[]> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return [];
  }
  const graceMs = normalizeGraceMs(opts?.graceMs);
  if (process.platform === "win32") {
    return await endProcessTreeWindows(pid, graceMs);
  }
  const captured = [pid, ...listUnixProcessTreePids(pid)].filter(isRunningProcess);
  if (captured.length === 0) {
    return [];
  }
  const signalTree = (pids: readonly number[], signal: NodeJS.Signals) => {
    signalUnixTarget(-pid, signal);
    for (const targetPid of pids) {
      signalUnixTarget(targetPid, signal);
    }
  };
  signalTree(captured, "SIGTERM");
  if (await waitUntilGone(captured, graceMs)) {
    return captured;
  }
  // What is left, with anything it started during the grace.
  const left = captured.filter(isRunningProcess);
  const survivors = new Set(left);
  for (const survivor of left) {
    for (const descendant of listUnixProcessTreePids(survivor)) {
      survivors.add(descendant);
    }
  }
  signalTree([...survivors], "SIGKILL");
  await waitUntilGone([...survivors], END_KILL_WAIT_MS);
  return captured;
}

/**
 * Whether a process is running: a zombie has ended and only waits for its
 * parent to read its exit, so it counts as gone (Linux reads its state).
 */
function isRunningProcess(pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      // The state follows the command name, which is in parentheses and may hold any character.
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntilGone(pids: readonly number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (pids.some(isRunningProcess)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, END_POLL_MS));
  }
  return true;
}

async function endProcessTreeWindows(pid: number, graceMs: number): Promise<number[]> {
  if (!isRunningProcess(pid)) {
    return [];
  }
  await runTaskkillToEnd(["/T", "/PID", String(pid)]);
  if (!(await waitUntilGone([pid], graceMs))) {
    await runTaskkillToEnd(["/F", "/T", "/PID", String(pid)]);
    await waitUntilGone([pid], END_KILL_WAIT_MS);
  }
  return [pid];
}

async function runTaskkillToEnd(args: string[]): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      const child = spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    } catch {
      resolve();
    }
  });
}
