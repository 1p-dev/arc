import { logWarn } from "../logger.js";
import { killProcessTree } from "../process/kill-tree.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { listRunningSessions, markExited, type ProcessHaltEnd, type ProcessSession } from "./bash-process-registry.js";

/**
 * A manager's halt also ends the background commands of the sessions it halts
 * (Frank, 2026-11-10: "manager's halt should end background commands yes").
 * A halted session's command otherwise ran on: a build or a crawl the stop was
 * meant to end went on writing, and its exit woke the session to finish the
 * cancelled work.
 *
 * Only the halt does this. The operator's Stop ends that chat's own reply and
 * leaves its background commands, because a dev server left running on purpose
 * is the case against.
 *
 * Each run is marked before it is ended, so its exit wakes no one and is
 * recorded as the halt's rather than as a failure (`markExited`,
 * `registerExecCompletionCallback`). A local run's whole process group is
 * killed through the supervisor, as `process kill` does; a run on a paired
 * computer is ended the way its owner supplies.
 */

export type HaltEndedCommand = {
  processId: string;
  command: string;
};

export type EndBackgroundCommandsDeps = {
  listRunning?: () => ProcessSession[];
  supervisor?: Pick<ReturnType<typeof getProcessSupervisor>, "cancel" | "getRecord">;
  killProcessTree?: typeof killProcessTree;
};

/**
 * End every running background command `sessionKey` started. Returns what it
 * ended; the kills are sent, not awaited, so a halt does not wait on a slow
 * process.
 */
export function endBackgroundCommandsOfSession(
  sessionKey: string,
  halt: ProcessHaltEnd,
  deps: EndBackgroundCommandsDeps = {},
): HaltEndedCommand[] {
  const key = sessionKey.trim();
  if (!key) {
    return [];
  }
  const supervisor = deps.supervisor ?? getProcessSupervisor();
  const terminate = deps.killProcessTree ?? killProcessTree;
  const ended: HaltEndedCommand[] = [];
  for (const session of (deps.listRunning ?? listRunningSessions)()) {
    if (session.exited || session.sessionKey?.trim() !== key) {
      continue;
    }
    session.endedByHalt = { ...halt };
    if (endOne(session, supervisor, terminate)) {
      ended.push({ processId: session.id, command: session.command });
    } else {
      delete session.endedByHalt;
    }
  }
  return ended;
}

function endOne(
  session: ProcessSession,
  supervisor: NonNullable<EndBackgroundCommandsDeps["supervisor"]>,
  terminate: typeof killProcessTree,
): boolean {
  if (session.remoteKill) {
    const remoteKill = session.remoteKill;
    void remoteKill()
      .then((outcome) => {
        if (outcome.ok) {
          markExited(session, session.exitCode ?? null, null, "killed");
        } else {
          logWarn(`halt could not end background command ${session.id}: ${outcome.message ?? "no reason given"}`);
        }
      })
      .catch((error: unknown) => {
        logWarn(`halt could not end background command ${session.id}: ${String(error)}`);
      });
    return true;
  }
  const record = supervisor.getRecord(session.id);
  if (record && record.state !== "exited") {
    // The supervisor kills the run's own process group, and exec's completion
    // records the exit.
    supervisor.cancel(session.id, "manual-cancel");
    return true;
  }
  const pid = session.pid ?? session.child?.pid;
  if (typeof pid === "number" && Number.isFinite(pid) && pid > 0) {
    terminate(pid, { graceMs: 0 });
    return true;
  }
  return false;
}
