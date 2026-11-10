import { withTimeout } from "../infra/timeout.js";
import { logWarn } from "../logger.js";
import { killProcessTree } from "../process/kill-tree.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { isPidAlive } from "../shared/pid-alive.js";
import {
  getFinishedSession,
  getSession,
  listRunningSessions,
  markExited,
  type ProcessHaltEnd,
  type ProcessSession,
} from "./bash-process-registry.js";
import { dropDeferredExecWakes, findPreRestartExecCommands, forgetExecExitWakeOf } from "./bash-tools.exec-wake.js";
import { forgetDurableWake } from "./durable-wake-ledger.js";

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
 * Two steps, so the halt can mark every command in the branch before it
 * quiets any session, and quiet every session before it waits on any command
 * (review of the background-command halt, finding 4, and its re-check, N2).
 * Marking is synchronous: each running command is marked, which keeps its exit
 * from waking the session, and its saved exit record is dropped. Ending sends
 * the kills, one per turn of the event loop, because each reads the whole
 * process table (re-check, N1), and counts only what really ended (finding 1):
 * - a local command when its run settles within the bound, after the
 *   supervisor killed its process group, as `process kill` does. A process
 *   that left the group (`setsid`, `nohup`) keeps the run open and is reported
 *   as not ended.
 * - a command on a paired computer when its kill answers that it worked. When
 *   it fails, the mark is cleared and the record kept, so the command's real
 *   exit still reaches the chat. A kill still unanswered at the bound is
 *   reported as not ended but keeps the mark until it answers (re-check, N3).
 * - a command from before a gateway restart, which only its saved exit record
 *   knows, when the record proves its pid and the process is gone after the
 *   kill. Its record is dropped either way, so its exit never reaches the
 *   halted chat.
 * A command the halt already marked is never signalled again, since its pid
 * may by now name another process. One that finished by itself as the halt
 * marked it is in neither list.
 */

/** How long a halt waits for the commands it ended to be gone. */
export const HALT_COMMAND_CONFIRM_MS = 3_000;
const HALT_COMMAND_POLL_MS = 25;

export type HaltCommandsReport = {
  /** The process ids the halt ended. */
  ended: string[];
  /** The process ids it could not end, or could not confirm ended; each was logged. */
  notEnded: string[];
};

export type EndBackgroundCommandsDeps = {
  listRunning?: () => ProcessSession[];
  supervisor?: Pick<ReturnType<typeof getProcessSupervisor>, "cancel" | "getRecord">;
  killProcessTree?: typeof killProcessTree;
  isPidAlive?: (pid: number) => boolean;
  findPreRestart?: typeof findPreRestartExecCommands;
  confirmMs?: number;
};

/** `finished`: it ended by itself, not by the halt's kill. */
type CommandOutcome = { processId: string; ended: boolean | "finished" };

export type HaltCommands = {
  /** The commands marked: each one the halt will end or report as not ended. */
  marked: number;
  /** Send their kills and settle with what really ended. */
  end: () => Promise<HaltCommandsReport>;
};

/**
 * Mark every running background command `sessionKey` started, and every
 * command from before a restart its saved exit records name. Synchronous;
 * nothing is signalled until `end`.
 */
export function markBackgroundCommandsOfSession(
  sessionKey: string,
  halt: ProcessHaltEnd,
  deps: EndBackgroundCommandsDeps = {},
): HaltCommands {
  const key = sessionKey.trim();
  if (!key) {
    return { marked: 0, end: async () => ({ ended: [], notEnded: [] }) };
  }
  const supervisor = deps.supervisor ?? getProcessSupervisor();
  const terminate = deps.killProcessTree ?? killProcessTree;
  const alive = deps.isPidAlive ?? isPidAlive;
  const confirmMs = deps.confirmMs ?? HALT_COMMAND_CONFIRM_MS;
  const kills: Array<() => Promise<CommandOutcome>> = [];
  for (const session of (deps.listRunning ?? listRunningSessions)()) {
    if (session.exited || session.sessionKey?.trim() !== key) {
      continue;
    }
    if (session.endedByHalt) {
      // An earlier halt marked it and sent its kill. Signalling again could
      // reach a stranger under a reused pid; it is still running, so say so.
      kills.push(async () => ({ processId: session.id, ended: false }));
      continue;
    }
    session.endedByHalt = { ...halt };
    if (!session.remoteKill) {
      // A local command's record goes now, so a run that never settles (a
      // daemon holding its output open) is not replayed after a restart.
      forgetExecExitWakeOf(session);
    }
    kills.push(() => endOne(session, { supervisor, terminate, alive, confirmMs }));
  }
  dropDeferredExecWakes(key);
  for (const command of (deps.findPreRestart ?? findPreRestartExecCommands)(key, (id) => Boolean(getSession(id)))) {
    // Dropped now: its exit, whenever it comes, is not for the halted chat.
    forgetDurableWake(command.idempotencyKey);
    const pid = command.provenPid;
    if (pid !== undefined) {
      kills.push(() => {
        terminate(pid, { graceMs: 0 });
        return waitFor(() => !alive(pid), confirmMs).then((gone) => {
          if (!gone) {
            logWarn(`halt could not end background command ${command.processId} (pid ${pid}) from before a restart`);
          }
          return { processId: command.processId, ended: gone };
        });
      });
    } else if (command.unproven) {
      // Alive, but nothing proves the pid is still this command's: never
      // signalled, and said (re-check, N4).
      kills.push(async () => ({ processId: command.processId, ended: false }));
    }
  }
  return {
    marked: kills.length,
    end: async () => {
      const outcomes: Array<Promise<CommandOutcome>> = [];
      for (const kill of kills) {
        // One kill per turn: each reads the whole process table (re-check, N1).
        await new Promise((resolve) => setImmediate(resolve));
        outcomes.push(kill());
      }
      const settled = await Promise.all(outcomes);
      return {
        ended: settled.filter((outcome) => outcome.ended === true).map((outcome) => outcome.processId),
        notEnded: settled.filter((outcome) => outcome.ended === false).map((outcome) => outcome.processId),
      };
    },
  };
}

function endOne(
  session: ProcessSession,
  deps: {
    supervisor: NonNullable<EndBackgroundCommandsDeps["supervisor"]>;
    terminate: typeof killProcessTree;
    alive: (pid: number) => boolean;
    confirmMs: number;
  },
): Promise<CommandOutcome> {
  const processId = session.id;
  if (session.remoteKill) {
    return endRemote(session, session.remoteKill, deps.confirmMs);
  }
  const record = deps.supervisor.getRecord(processId);
  if (record && (record.state === "starting" || record.state === "running")) {
    // The supervisor kills the run's own process group, and exec's completion
    // records the exit when the run settles.
    deps.supervisor.cancel(processId, "manual-cancel");
  } else if (!record) {
    const pid = session.pid ?? session.child?.pid;
    if (typeof pid === "number" && Number.isFinite(pid) && pid > 0 && deps.alive(pid)) {
      deps.terminate(pid, { graceMs: 0 });
      return waitFor(() => session.exited || !deps.alive(pid), deps.confirmMs).then((gone) => {
        if (gone && !session.exited) {
          markExited(session, null, "SIGKILL", "killed");
        }
        return reportLocal(session, gone);
      });
    }
  }
  // A record already exiting was stopped by someone else: wait, never signal twice.
  return waitFor(() => session.exited, deps.confirmMs).then((gone) => reportLocal(session, gone));
}

function reportLocal(session: ProcessSession, gone: boolean): CommandOutcome {
  if (gone && getFinishedSession(session.id)?.exitFailure?.kind !== "branch-halt") {
    // It finished by itself as the halt marked it, and keeps its own exit
    // (re-check, N5): not one the halt ended.
    return { processId: session.id, ended: "finished" };
  }
  if (!gone) {
    logWarn(`halt could not confirm background command ${session.id} ended; a process may have left its process group`);
  }
  return { processId: session.id, ended: gone };
}

function endRemote(
  session: ProcessSession,
  remoteKill: NonNullable<ProcessSession["remoteKill"]>,
  confirmMs: number,
): Promise<CommandOutcome> {
  // Settled by the kill's own answer, however late: until then the mark stays,
  // so an exit the kill causes after the bound wakes no one (re-check, N3).
  const killing = remoteKill()
    .then((outcome) => (outcome.ok ? undefined : (outcome.message ?? "the computer refused")))
    .catch((error: unknown) => String(error))
    .then((failure) => {
      if (failure === undefined) {
        forgetExecExitWakeOf(session);
        markExited(session, session.exitCode ?? null, null, "killed");
        return true;
      }
      // Not ended: its real exit, whenever it comes, still reaches the chat.
      delete session.endedByHalt;
      logWarn(`halt could not end background command ${session.id} on a paired computer: ${failure}`);
      return false;
    });
  return withTimeout(() => killing, { timeoutMs: confirmMs, label: "the paired computer's kill" }).then(
    (ended) => ({ processId: session.id, ended }),
    () => {
      logWarn(`halt has not heard whether background command ${session.id} on a paired computer ended`);
      return { processId: session.id, ended: false };
    },
  );
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, HALT_COMMAND_POLL_MS));
  }
  return true;
}

/**
 * The sessions with a background command running, for a kill-all: a running
 * command is unfinished work, so the subtree it is in is halted with the rest
 * (review of the background-command halt, finding 5).
 */
export function sessionsWithRunningCommands(listRunning: () => ProcessSession[] = listRunningSessions): Set<string> {
  const keys = new Set<string>();
  for (const session of listRunning()) {
    const key = session.sessionKey?.trim();
    if (key && !session.exited) {
      keys.add(key);
    }
  }
  return keys;
}
