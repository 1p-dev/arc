import { withTimeout } from "../infra/timeout.js";
import { logWarn } from "../logger.js";
import { endPid, endProcessSession, PROCESS_END_CONFIRM_MS, type ProcessEndDeps } from "./bash-process-end.js";
import {
  getFinishedSession,
  getSession,
  listRunningSessions,
  type ProcessHaltEnd,
  type ProcessSession,
} from "./bash-process-registry.js";
import { dropDeferredExecWakes, findPreRestartExecCommands, forgetExecExitWakeOf } from "./bash-tools.exec-wake.js";
import {
  forgetDurableWake,
  forgetDurableWakes,
  listDurableWakes,
  type DurableWakeRecord,
} from "./durable-wake-ledger.js";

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
 * process table (re-check, N1). They go through `process kill`'s own path
 * (`bash-process-end.ts`), with its wait, and only what really ended is
 * counted (finding 1):
 * - a local command when its run exits after the supervisor killed its
 *   process group. A process that left the group (`setsid`, `nohup`) keeps the
 *   run open and is reported as not ended.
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

export type HaltCommandsReport = {
  /** The process ids the halt ended. */
  ended: string[];
  /** The process ids it could not end, or could not confirm ended; each was logged. */
  notEnded: string[];
};

export type EndBackgroundCommandsDeps = ProcessEndDeps & {
  listRunning?: () => ProcessSession[];
  findPreRestart?: typeof findPreRestartExecCommands;
  /** The wake ledger, read once for the whole halt rather than once per session. */
  wakeRecords?: readonly DurableWakeRecord[];
};

/** `finished`: it ended by itself, not by the halt's kill. */
type CommandOutcome = { processId: string; ended: boolean | "finished" };

export type HaltCommands = {
  /** The commands marked: each one the halt will end or report as not ended. */
  marked: number;
  /** Send their kills and settle with what really ended. */
  end: () => Promise<HaltCommandsReport>;
  /**
   * Drop the exit notices the session is still owed for commands already over:
   * kept records and the summary its wake budget holds back. Only for a session
   * the halt marks halted; one it leaves keeps them (re-check 2).
   */
  dropOwedExits: () => void;
};

/**
 * A marker for one halt: it reads the wake ledger once, on first use, for
 * every session the halt walks (re-check 2, C1).
 */
export function markerForOneHalt(
  deps: EndBackgroundCommandsDeps = {},
): (sessionKey: string, halt: ProcessHaltEnd) => HaltCommands {
  let wakeRecords: readonly DurableWakeRecord[] | undefined;
  return (sessionKey, halt) =>
    markBackgroundCommandsOfSession(sessionKey, halt, { ...deps, wakeRecords: (wakeRecords ??= listDurableWakes()) });
}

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
    return { marked: 0, end: async () => ({ ended: [], notEnded: [] }), dropOwedExits: () => {} };
  }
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
    kills.push(() => (session.remoteKill ? endRemote(session, deps) : endLocal(session, deps)));
  }
  const owed: string[] = [];
  const isHeldHere = (id: string) => Boolean(getSession(id));
  for (const command of (deps.findPreRestart ?? findPreRestartExecCommands)(key, isHeldHere, deps.wakeRecords)) {
    const pid = command.provenPid;
    if (pid !== undefined) {
      // Dropped now: its exit, whenever it comes, is not for the halted chat.
      forgetDurableWake(command.idempotencyKey);
      kills.push(async () => {
        const gone = await endPid(pid, deps);
        if (!gone) {
          logWarn(`halt could not end background command ${command.processId} (pid ${pid}) from before a restart`);
        }
        return { processId: command.processId, ended: gone };
      });
    } else if (command.unproven) {
      // Alive, but nothing proves the pid is still this command's: never
      // signalled, and said (re-check, N4).
      forgetDurableWake(command.idempotencyKey);
      kills.push(async () => ({ processId: command.processId, ended: false }));
    } else {
      owed.push(command.idempotencyKey);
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
    dropOwedExits: () => {
      forgetDurableWakes(owed);
      dropDeferredExecWakes(key);
    },
  };
}

async function endLocal(session: ProcessSession, deps: ProcessEndDeps): Promise<CommandOutcome> {
  const outcome = await endProcessSession(session.id, session, deps);
  if (!outcome.ended) {
    logWarn(`halt could not confirm background command ${session.id} ended; a process may have left its process group`);
    return { processId: session.id, ended: false };
  }
  // One that finished by itself as the halt marked it keeps its own exit, and
  // is not one the halt ended (re-check, N5).
  return { processId: session.id, ended: getFinishedSession(session.id)?.status === "completed" ? "finished" : true };
}

function endRemote(session: ProcessSession, deps: ProcessEndDeps): Promise<CommandOutcome> {
  // Settled by the kill's own answer, however late: until then the mark stays,
  // so an exit the kill causes after the bound wakes no one (re-check, N3).
  const killing = endProcessSession(session.id, session, deps).then((outcome) => {
    if (outcome.ended) {
      forgetExecExitWakeOf(session);
      return true;
    }
    // Not ended: its real exit, whenever it comes, still reaches the chat.
    delete session.endedByHalt;
    logWarn(
      `halt could not end background command ${session.id} on a paired computer: ${("message" in outcome && outcome.message) || "the computer refused"}`,
    );
    return false;
  });
  return withTimeout(() => killing, {
    timeoutMs: deps.confirmMs ?? PROCESS_END_CONFIRM_MS,
    label: "the paired computer's kill",
  }).then(
    (ended) => ({ processId: session.id, ended }),
    () => {
      logWarn(`halt has not heard whether background command ${session.id} on a paired computer ended`);
      return { processId: session.id, ended: false };
    },
  );
}
