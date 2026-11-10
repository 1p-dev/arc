import { logWarn } from "../logger.js";
import { killProcessTree } from "../process/kill-tree.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { isPidAlive } from "../shared/pid-alive.js";
import {
  getSession,
  listRunningSessions,
  markExited,
  type ProcessHaltEnd,
  type ProcessSession,
} from "./bash-process-registry.js";
import { findPreRestartExecCommands, forgetExecExitWakeOf } from "./bash-tools.exec-wake.js";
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
 * Two steps, so the halt can mark every command in the branch before it waits
 * on any (review of the background-command halt, finding 4). The first is
 * synchronous: each running command is marked, which keeps its exit from
 * waking the session, its saved exit record is dropped, and its kill is sent.
 * The second is the returned promise, which counts only what really ended
 * (finding 1):
 * - a local command when its run settles within the bound, after the
 *   supervisor killed its process group, as `process kill` does. A process
 *   that left the group (`setsid`, `nohup`) keeps the run open and is reported
 *   as not ended.
 * - a command on a paired computer when its kill answers that it worked. When
 *   it fails, the mark is cleared and the record kept, so the command's real
 *   exit still reaches the chat.
 * - a command from before a gateway restart, which only its saved exit record
 *   knows, when the record proves its pid and the process is gone after the
 *   kill. Its record is dropped either way, so its exit never reaches the
 *   halted chat.
 * A command the halt already marked is never signalled again, since its pid
 * may by now name another process.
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

type CommandOutcome = { processId: string; ended: boolean };

/**
 * End every running background command `sessionKey` started. Marks each and
 * sends its kill before returning; the promise settles with what really ended.
 */
export function endBackgroundCommandsOfSession(
  sessionKey: string,
  halt: ProcessHaltEnd,
  deps: EndBackgroundCommandsDeps = {},
): Promise<HaltCommandsReport> {
  const key = sessionKey.trim();
  if (!key) {
    return Promise.resolve({ ended: [], notEnded: [] });
  }
  const supervisor = deps.supervisor ?? getProcessSupervisor();
  const terminate = deps.killProcessTree ?? killProcessTree;
  const alive = deps.isPidAlive ?? isPidAlive;
  const confirmMs = deps.confirmMs ?? HALT_COMMAND_CONFIRM_MS;
  const outcomes: Array<Promise<CommandOutcome>> = [];
  for (const session of (deps.listRunning ?? listRunningSessions)()) {
    if (session.exited || session.sessionKey?.trim() !== key) {
      continue;
    }
    if (session.endedByHalt) {
      // An earlier halt marked it and sent its kill. Signalling again could
      // reach a stranger under a reused pid; it is still running, so say so.
      outcomes.push(Promise.resolve({ processId: session.id, ended: false }));
      continue;
    }
    session.endedByHalt = { ...halt };
    outcomes.push(endOne(session, { supervisor, terminate, alive, confirmMs }));
  }
  for (const command of (deps.findPreRestart ?? findPreRestartExecCommands)(key, (id) => Boolean(getSession(id)))) {
    // Dropped now: its exit, whenever it comes, is not for the halted chat.
    forgetDurableWake(command.idempotencyKey);
    if (command.provenPid === undefined) {
      continue;
    }
    const pid = command.provenPid;
    terminate(pid, { graceMs: 0 });
    outcomes.push(
      waitFor(() => !alive(pid), confirmMs).then((gone) => {
        if (!gone) {
          logWarn(`halt could not end background command ${command.processId} (pid ${pid}) from before a restart`);
        }
        return { processId: command.processId, ended: gone };
      }),
    );
  }
  return Promise.all(outcomes).then((settled) => ({
    ended: settled.filter((outcome) => outcome.ended).map((outcome) => outcome.processId),
    notEnded: settled.filter((outcome) => !outcome.ended).map((outcome) => outcome.processId),
  }));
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
    return endRemote(session, deps.confirmMs);
  }
  // A local command: its record goes now, so a run that never settles (a
  // daemon holding its output open) is not replayed after a restart.
  forgetExecExitWakeOf(session);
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
  if (!gone) {
    logWarn(`halt could not confirm background command ${session.id} ended; a process may have left its process group`);
  }
  return { processId: session.id, ended: gone };
}

async function endRemote(session: ProcessSession, confirmMs: number): Promise<CommandOutcome> {
  const remoteKill = session.remoteKill;
  let failure: string | undefined;
  try {
    const outcome = remoteKill ? await withTimeout(remoteKill(), confirmMs) : undefined;
    if (outcome?.ok) {
      forgetExecExitWakeOf(session);
      markExited(session, session.exitCode ?? null, null, "killed");
      return { processId: session.id, ended: true };
    }
    failure = outcome ? (outcome.message ?? "the computer refused") : "the computer did not answer in time";
  } catch (error) {
    failure = String(error);
  }
  // Not ended: its real exit, whenever it comes, still reaches the chat.
  delete session.endedByHalt;
  logWarn(`halt could not end background command ${session.id} on a paired computer: ${failure}`);
  return { processId: session.id, ended: false };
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

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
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
