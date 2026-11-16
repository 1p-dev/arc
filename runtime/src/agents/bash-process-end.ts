import { killProcessTree } from "../process/kill-tree.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { markExited, type ProcessSession } from "./bash-process-registry.js";

/**
 * Ending one background run: the one path `process kill`, `process remove`
 * and a manager's halt (`bash-process-halt.ts`) share, so the ways a run is
 * stopped cannot drift apart. In order:
 * - a run on a paired computer: its owner's kill, recorded `killed` once the
 *   kill answers that it worked;
 * - a run under the supervisor: cancelled, which kills its process group, then
 *   waited on until it exits. A run already exiting is waited on and never
 *   signalled again, since its pid may already be reaped and reused;
 * - otherwise its pid: its tree killed, then waited on until the pid is gone.
 */

/** How long a stop waits for a run to be gone. */
export const PROCESS_END_CONFIRM_MS = 5_000;
const PROCESS_END_POLL_MS = 25;

export type ProcessEndDeps = {
  supervisor?: Pick<ReturnType<typeof getProcessSupervisor>, "cancel" | "getRecord">;
  killProcessTree?: typeof killProcessTree;
  /**
   * Whether a pid still names a live process. It pairs with `killProcessTree`:
   * a caller that fakes the kill fakes this too, or the wait asks the real host
   * about a pid some unrelated process may hold.
   */
  isProcessAlive?: (pid: number) => boolean;
  /** For tests; every caller waits `PROCESS_END_CONFIRM_MS`. */
  confirmMs?: number;
};

export type ProcessEndOutcome =
  | { ended: true; message?: string }
  | { ended: false; reason: "refused"; message?: string }
  | { ended: false; reason: "not-confirmed" | "no-process" };

export async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, PROCESS_END_POLL_MS));
  }
  return true;
}

/**
 * Is the pid still there, for a stop? A zombie is gone. EPERM is a process we
 * may not signal but that is still running, such as a command that exec'd into
 * `sudo`, so it is not reported as ended (re-check 3 of the
 * background-command halt).
 */
function isStillThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return isPidAlive(pid);
}

/** Kill a pid's tree and wait for the pid to go. One already gone is not signalled. */
export async function endPid(pid: number, deps: ProcessEndDeps = {}): Promise<boolean> {
  const alive = deps.isProcessAlive ?? isStillThere;
  if (!alive(pid)) {
    return true;
  }
  (deps.killProcessTree ?? killProcessTree)(pid, { graceMs: 0 });
  return await waitUntil(() => !alive(pid), deps.confirmMs ?? PROCESS_END_CONFIRM_MS);
}

/** End the run `runId`, whose session the registry may still hold. */
export async function endProcessSession(
  runId: string,
  session: ProcessSession | undefined,
  deps: ProcessEndDeps = {},
): Promise<ProcessEndOutcome> {
  if (session?.remoteKill) {
    try {
      const outcome = await session.remoteKill();
      if (!outcome.ok) {
        return { ended: false, reason: "refused", message: outcome.message };
      }
      markExited(session, session.exitCode ?? null, null, "killed");
      return { ended: true, message: outcome.message };
    } catch (error) {
      return { ended: false, reason: "refused", message: String(error) };
    }
  }
  const supervisor = deps.supervisor ?? getProcessSupervisor();
  const record = supervisor.getRecord(runId);
  if (record) {
    if (record.state === "starting" || record.state === "running") {
      supervisor.cancel(runId, "manual-cancel");
    }
    const exited = await waitUntil(
      () => supervisor.getRecord(runId)?.state === "exited",
      deps.confirmMs ?? PROCESS_END_CONFIRM_MS,
    );
    return exited ? { ended: true } : { ended: false, reason: "not-confirmed" };
  }
  const pid = session?.pid ?? session?.child?.pid;
  if (!session || typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) {
    return { ended: false, reason: "no-process" };
  }
  if (!(await endPid(pid, deps))) {
    return { ended: false, reason: "not-confirmed" };
  }
  markExited(session, null, "SIGKILL", "failed");
  return { ended: true };
}
