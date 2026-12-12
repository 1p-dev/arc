import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import {
  createSessionAncestryCheck,
  listEverySessionBelow,
  MAX_SUBTREE_DEPTH,
  type SessionTreeNode,
} from "../sessions/session-subtree.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { liftHaltFence } from "./halt-fence.js";
import type { HaltedInput } from "./halted-inputs.js";
import { pendingReasons, type PendingReason } from "./session-pending-work.js";
import type { HaltedWake } from "./session-wakes.js";

/**
 * A manager's stop holds: after the runs are stopped, every session in the
 * stopped branch that the stop reached is halted, idle ones included.
 *
 * In arc run 1 on mai (2026-11-10) the stop ended the running worker at once,
 * but the halted manager was idle, so the stop reached nothing of it. Its own
 * timer woke it ten minutes later; nothing told it it had been halted, so it
 * read its stopped worker as stalled, replaced it and finished the cancelled
 * work. Halting a session therefore does two things, whether or not it had a
 * run to stop. It is quieted: the wakes it set are removed
 * (`session-wakes.ts`), the inputs queued for it before the halt are dropped,
 * the background commands it started are ended (`bash-process-halt.ts`), and
 * it leaves every lock queue it waits in (`locks/service.ts`), so nothing it
 * was waiting for arrives after the notice. And it is
 * told, in one entry read at its next model call, who stopped it, and that its
 * own manager is the one who resumes it.
 *
 * The branch is the one the stop walked: the stopped session, a coding
 * harness included, and every session the listing puts below it that the
 * stored links prove is there. A stale row
 * claiming a place in the branch is not halted; neither is anything above.
 *
 * Of that branch, only what the stop reached is halted: a session whose run it
 * stopped, one with such a run below it, and one that had wakes, queued
 * inputs, background commands or lock waits to end. A session that finished long ago
 * with nothing pending keeps its plain status and hears nothing: arc run 3 on
 * mai halted seven such sessions of an earlier run, which then read "halted"
 * in the tree for good.
 *
 * A kill-all walks everything below its caller the same way, so an idle
 * manager waiting on its own timer, with nothing running below it, is halted
 * with the rest (the arc skills review, must-fix 1: run 1's failure again).
 *
 * A kill ends the session it names, idle or not (`endsSelf`): a manager that
 * kills a session that had finished its turn with nothing pending means it to
 * be over, and the kill's result tells it to replace the session by its label.
 * Left as it was, it read as idle, still holding its position, and the
 * replacement was refused (`team-chat/label-holder.ts`).
 *
 * A kill `alone` halts the session it names and walks nothing below it, so the
 * sessions that report to it carry on and come under whoever takes its
 * position over by its label (`team-chat/position-reports.ts`). Skills run B
 * on mai (2026-11-17): replacing a manager whose workers were to carry on took
 * four calls, because the only halt took the whole branch.
 */

export const BRANCH_HALT_EVENTS = {
  halted: "branch-halt",
  sessionFailed: "branch-halt-session-failed",
} as const;

export type SessionQuieted = {
  /** The scheduled wakes removed. */
  wakes: string[];
  /** The same wakes, each as it can be set again for a session that takes this one's position over. */
  removed?: HaltedWake[];
  /** The inputs queued before the halt that were dropped. */
  queuedInputs: number;
  /** Those of them a person or a teammate wrote, each as a session that takes this one's position over gets it. */
  inputs?: HaltedInput[];
};

export type BranchHaltDeps = {
  /**
   * Record the halt on the session's row, beside its status: when, and the
   * key of the stopper ("operator" for the operator's own kill). The tree,
   * a manager's recovery check and the label takeover read it.
   */
  markHalted: (
    sessionKey: string,
    halt: { haltedAt: number; haltedBy: string; wakes?: HaltedWake[]; inputs?: HaltedInput[] },
  ) => Promise<void>;
  /** Remove the session's own wakes and drop its inputs queued before `haltedAtMs`. */
  quiet: (sessionKey: string, haltedAtMs: number) => Promise<SessionQuieted>;
  /**
   * Mark the running background commands the session started
   * (`bash-process-halt.ts`), so no exit during the rest of the halt wakes it;
   * `end` sends their kills and says which really ended. The operator's Stop
   * never comes here.
   */
  markBackgroundCommands: (
    sessionKey: string,
    halt: { haltedAt: number; haltedBy: string },
  ) => {
    marked: number;
    end: () => Promise<{ ended: string[]; notEnded: string[] }>;
    dropOwedExits: () => void;
  };
  /**
   * Take the session out of every lock queue it waits in, with no notice to
   * it; its held claims stay. The resources it left. Roll 52: a harness that
   * queued and ended its turn was killed between turns, and the grant started
   * it again.
   */
  leaveLockQueues: (sessionKey: string) => Promise<string[]>;
  /**
   * Cancel every pending `session_notice` URL the session minted (`run-notice/cancel.ts`)
   * so neither a live POST nor a later lapse wakes the halted session. Returns how many
   * URLs were cancelled.
   */
  cancelRunNotices?: (sessionKey: string) => number | Promise<number>;
  /** Queue the stop notice into a session's transcript, behind its stopped run. */
  recordStop: (params: { sessionKey: string; text: string; idempotencyKey: string }) => Promise<void>;
  /**
   * Tell the manager of the stopped session, which is above the branch, that
   * it was stopped (`session-end-notice.ts`, which leaves out a manager that
   * is the stopper or is halted itself). Only the stopped session's: every
   * other session the halt reaches has its manager inside the branch, and
   * telling that one would wake a session the stop meant to keep still.
   */
  tellManager?: (params: { sessionKey: string; stopperKey?: string; stoppedAtMs: number }) => Promise<void>;
  /** A session as the halted sessions should read it: its label, if it has one. */
  nameOf: (sessionKey: string) => string | undefined;
  /** Every session below, a page at a time. */
  listBelow?: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  /** Proves sessions below one ancestor by the stored links. */
  belowCheck?: (ancestorKey: string) => (sessionKey: string) => boolean;
  log?: TaggedLogger;
};

/**
 * Why a halt marked a session halted: what it had going
 * (`session-pending-work.ts`), or `idle` for a session a kill named that had
 * nothing going (`endsSelf`).
 */
export type HaltReason = PendingReason | "idle";

/**
 * A session the halt marked, as its kill result names it: arc run 4's main
 * chat could not tell from the result that the idle manager was halted, nor
 * whose timer had been removed.
 */
export type HaltedSession = {
  sessionKey: string;
  /** Its label, when it has one. */
  label?: string;
  why: HaltReason[];
  wakesRemoved: number;
};

export type BranchHaltResult = {
  /** The sessions halted, the stopped one first. */
  halted: string[];
  /** The same sessions, each with why it was halted. */
  haltedSessions: HaltedSession[];
  /** Sessions in the branch the stop did not reach: no run stopped at or below them, nothing pending. */
  left: string[];
  wakesRemoved: number;
  queuedInputsDropped: number;
  /** The lock queues the halted sessions were waiting in, which they left. */
  lockWaitsLeft: number;
  /** The pending run-notice URLs the halted sessions had minted that were cancelled. */
  runNoticesCancelled: number;
  /** The background commands the halted sessions had started that it ended. */
  commandsEnded: number;
  /** The process ids of those it could not end, or could not confirm ended. */
  commandsNotEnded: string[];
  /** Sessions the halt could not finish; each was logged. */
  failed: string[];
};

const MAX_NAME_CHARS = 80;

/**
 * A session's name as the notice quotes it. A label is chosen by a model, so
 * it is written as a quoted string, its control characters and line breaks
 * gone and its length capped: it cannot end the sentence it sits in or start
 * an instruction of its own (arc lane F review, finding 5).
 */
export function quoteSessionName(name: string): string {
  const flat = name
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const capped = flat.length > MAX_NAME_CHARS ? `${flat.slice(0, MAX_NAME_CHARS - 1)}…` : flat;
  return JSON.stringify(capped || "(unnamed)");
}

/**
 * The entry a halted session reads at its next model call. `stopper` stopped
 * the branch; `manager` is the session's own manager, who resumes it (arc lane
 * F review, finding 2: below the first level they differ, and once the manager
 * is resumed it is the one to tell the session to go on). Both are already
 * quoted, or a plain phrase such as "The operator".
 */
export function buildManagerStopNotice(params: {
  stopper: string;
  /** The session's own manager; undefined when the halt could not tell. */
  manager?: string;
  managerIsStopper: boolean;
  /** A kill `alone`: only this session was stopped, and the sessions below it carry on. */
  alone?: boolean;
  stoppedAtMs: number;
  /** The process ids of the background commands the halt ended for this session. */
  commandsEnded?: readonly string[];
  /** The locks whose queue the halt took this session out of. */
  lockWaitsLeft?: readonly string[];
  /** How many pending run-notice URLs the halt cancelled for this session. */
  runNoticesCancelled?: number;
}): string {
  const at = Number.isFinite(params.stoppedAtMs) ? new Date(params.stoppedAtMs).toISOString() : "an unknown time";
  const wakes =
    `A timer or callback that wakes you does not resume you.` +
    describeCommandsEnded(params.commandsEnded) +
    describeLockWaitsLeft(params.lockWaitsLeft) +
    describeRunNoticesCancelled(params.runNoticesCancelled);
  if (params.alone) {
    // Its reports carry on, and come under whoever takes its position over.
    const by = params.managerIsStopper ? `${params.stopper}, your manager,` : `${params.stopper}, above you,`;
    const from = params.managerIsStopper ? params.stopper : (params.manager ?? "your own manager");
    return (
      `${by} stopped this session alone at ${at}; the sessions below it carry on. ` +
      `Do nothing more on the work that was stopped until ${from} tells you to resume; ` +
      `a message from ${from} resumes you. ${wakes}`
    );
  }
  if (params.managerIsStopper) {
    return (
      `${params.stopper}, your manager, stopped this session and everything below it at ${at}. ` +
      `Do nothing more on the work that was stopped until ${params.stopper} tells you to resume; ` +
      `a message from ${params.stopper} resumes you. ${wakes}`
    );
  }
  const resumer = params.manager ? `your own manager, ${params.manager},` : "your own manager";
  const from = params.manager ?? "your own manager";
  return (
    `${params.stopper}, above you, stopped the branch this session is in at ${at}. ` +
    `Do nothing more on the work that was stopped until ${resumer} tells you to resume; ` +
    `a message from ${from} resumes you. ${wakes}`
  );
}

const MAX_NAMED_COMMANDS = 5;

/**
 * The notice's one clause on the commands the halt ended, so a session told
 * its completion would arrive does not wait for it (review of the
 * background-command halt, finding 6). Process ids are the registry's own
 * slugs, not a model's words.
 */
function describeCommandsEnded(processIds: readonly string[] | undefined): string {
  if (!processIds || processIds.length === 0) {
    return "";
  }
  const named = processIds.slice(0, MAX_NAMED_COMMANDS).join(", ");
  const more = processIds.length > MAX_NAMED_COMMANDS ? ` and ${processIds.length - MAX_NAMED_COMMANDS} more` : "";
  return ` The halt ended your background commands (${named}${more}).`;
}

/**
 * The notice's one clause on the lock queues the halt took the session out
 * of, so once resumed it waits again rather than for a grant that will not
 * come. Resource names are checked where a claim comes in, and quoted here.
 */
function describeLockWaitsLeft(resources: readonly string[] | undefined): string {
  if (!resources || resources.length === 0) {
    return "";
  }
  const named = resources.slice(0, MAX_NAMED_COMMANDS).map((resource) => JSON.stringify(resource));
  const more = resources.length > MAX_NAMED_COMMANDS ? ` and ${resources.length - MAX_NAMED_COMMANDS} more` : "";
  const [locks, them] = resources.length === 1 ? ["lock", "it"] : ["locks", "them"];
  return (
    ` The halt took you out of the queue for the ${locks} ${named.join(", ")}${more}; ` +
    `once resumed, wait for ${them} again if you still need ${them}.`
  );
}

/**
 * The notice's one clause on the pending run-notice URLs the halt cancelled,
 * included only when at least one URL was cancelled so a resumed session knows
 * to check any remote runs started before the halt and mint fresh URLs.
 */
function describeRunNoticesCancelled(count: number | undefined): string {
  if (!count || count <= 0) {
    return "";
  }
  const noun = count === 1 ? "run-notice URL" : "run-notice URLs";
  return (
    ` The halt cancelled ${count} pending ${noun}; ` +
    `once resumed, check any remote runs you started before the halt and get new URLs with run_notice for new runs.`
  );
}

let defaultLog: TaggedLogger | undefined;

function haltLog(): TaggedLogger {
  defaultLog ??= createTaggedLogger(createSubsystemLogger("agents/branch-halt"), "branch-halt");
  return defaultLog;
}

/**
 * The sessions a stop of `sessionKey` walks, each with its own manager, the
 * stopped one first: everything below it, in one read of the branch. Which of
 * them are halted is decided per session, by what the stop reached and what
 * each had pending.
 */
function branchSessions(params: {
  sessionKey: string;
  includeSelf: boolean;
  targetManagerKey?: string;
  listBelow: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  isBelow: (sessionKey: string) => boolean;
}): { managers: Map<string, string | undefined>; listed: SessionTreeNode[] } {
  const listed: SessionTreeNode[] = [];
  for (const page of params.listBelow(params.sessionKey)) {
    for (const node of page) {
      if (params.isBelow(node.key)) {
        listed.push(node);
      }
    }
  }
  const managers = new Map<string, string | undefined>();
  if (params.includeSelf) {
    managers.set(params.sessionKey, params.targetManagerKey);
  }
  for (const node of listed) {
    if (managers.has(node.key)) {
      continue;
    }
    managers.set(node.key, node.parentKey ?? undefined);
  }
  return { managers, listed };
}

/**
 * The sessions the stop reached: each in `stopped`, and every session above
 * one of them up to `rootKey`, by the listing's links. The listing comes
 * nearest level first, and a climb ends at the root, at a session already
 * reached (everything above it was reached with it), or where the chain leaves
 * the listing.
 */
function sessionsReached(
  rootKey: string,
  listed: readonly SessionTreeNode[],
  stopped: ReadonlySet<string>,
): Set<string> {
  const parentOf = new Map(listed.map((node) => [node.key, node.parentKey ?? undefined]));
  const reached = new Set<string>();
  for (const key of stopped) {
    let current: string | undefined = key;
    for (let hops = 0; current !== undefined && !reached.has(current) && hops <= listed.length + 1; hops += 1) {
      reached.add(current);
      if (current === rootKey) {
        break;
      }
      current = parentOf.get(current);
    }
  }
  return reached;
}

/**
 * The sessions a halt is still at work on, counted, since two halts can
 * overlap: between removing a session's wakes and writing them on its row the
 * session already reads as ended, and a take-over by label then would find no
 * record and the halt would write it onto the old row after the position had
 * passed (review of the take-over's wakes, finding 4). The take-over refuses
 * until the halt is done (`team-chat/label-takeover.ts`).
 */
const beingHalted = resolveGlobalMap<string, number>(Symbol.for("player-one.sessionsBeingHalted"));

function markBeingHalted(sessionKeys: readonly string[], by: 1 | -1): void {
  for (const key of sessionKeys.map((sessionKey) => sessionKey.toLowerCase())) {
    const count = (beingHalted.get(key) ?? 0) + by;
    if (count > 0) {
      beingHalted.set(key, count);
    } else {
      beingHalted.delete(key);
    }
  }
}

/** Is a halt still at work on this session? */
export function isSessionBeingHalted(sessionKey: string): boolean {
  return (beingHalted.get(sessionKey.toLowerCase()) ?? 0) > 0;
}

export async function haltSessionBranch(params: {
  /** The session the manager stopped. */
  sessionKey: string;
  /** False when only what is below the session is stopped (a kill of everything below the caller). */
  includeSelf: boolean;
  /** With `includeSelf`: the session is halted whatever it had going, since a kill named it. */
  endsSelf?: boolean;
  /** With `includeSelf`: only the session itself is halted, and nothing below it is walked. */
  alone?: boolean;
  /** The session that stopped the branch; undefined for the operator's own kill. */
  stopperKey?: string;
  /** The stopped session's own manager (its spawner), when known. */
  targetManagerKey?: string;
  stoppedAtMs: number;
  /**
   * The sessions whose live run this stop ended. They, and every session above
   * one of them in the branch, are halted; any other session in the branch only
   * if the halt removed a wake, a queued input or a background command of its
   * own.
   */
  stopped: ReadonlySet<string>;
  deps: BranchHaltDeps;
}): Promise<BranchHaltResult> {
  const { deps } = params;
  const log = deps.log ?? haltLog();
  const result: BranchHaltResult = {
    halted: [],
    haltedSessions: [],
    left: [],
    wakesRemoved: 0,
    queuedInputsDropped: 0,
    lockWaitsLeft: 0,
    runNoticesCancelled: 0,
    commandsEnded: 0,
    commandsNotEnded: [],
    failed: [],
  };
  let managers: Map<string, string | undefined>;
  let reached: Set<string>;
  try {
    const branch = branchSessions({
      sessionKey: params.sessionKey,
      includeSelf: params.includeSelf,
      targetManagerKey: params.targetManagerKey,
      listBelow: params.alone
        ? () => []
        : (deps.listBelow ?? ((key) => listEverySessionBelow({ sessionKey: key, maxDepth: MAX_SUBTREE_DEPTH }))),
      isBelow: (deps.belowCheck ?? ((key) => createSessionAncestryCheck({ ancestorKey: key })))(params.sessionKey),
    });
    managers = branch.managers;
    reached = sessionsReached(params.sessionKey, branch.listed, params.stopped);
  } catch (error) {
    // The branch could not be read: the stopped session itself is still halted.
    log.warn(
      { evt: BRANCH_HALT_EVENTS.sessionFailed, session: params.sessionKey, error: String(error) },
      "the branch below could not be read; only the stopped session is halted",
    );
    managers = new Map(params.includeSelf ? [[params.sessionKey, params.targetManagerKey]] : []);
    reached = new Set(params.stopped);
    result.failed.push(params.sessionKey);
  }
  // A take-over waits until the halt is done with these sessions, so the wakes
  // it removes are on each row before the position can pass on.
  const halting = [...managers.keys()];
  const beganAtMs = Date.now();
  markBeingHalted(halting, 1);
  try {
    const nameOf = (key: string) => quoteSessionName(deps.nameOf(key) ?? key);
    const stopper = params.stopperKey ? nameOf(params.stopperKey) : "The operator";
    const halt = { haltedAt: params.stoppedAtMs, haltedBy: params.stopperKey ?? "operator" };
    // Three passes. Every session's commands are marked first, in one pass with
    // no await, so an exit during the halt wakes nothing (review of the
    // background-command halt, finding 4). Then every session is quieted and
    // marked halted before any command is waited on, so a timer due during that
    // wait is already gone (re-check, N2). Then the commands are ended, and the
    // notices, which name them, are written last.
    const none = { ended: [] as string[], notEnded: [] as string[] };
    const commandsFailed = (key: string, error: unknown) => {
      log.warn(
        {
          evt: BRANCH_HALT_EVENTS.sessionFailed,
          session: key,
          root: params.sessionKey,
          error: String(error),
        },
        "could not end this session's background commands; the rest of the halt goes on",
      );
      return none;
    };
    const commandsOf = new Map<string, ReturnType<BranchHaltDeps["markBackgroundCommands"]>>();
    for (const key of managers.keys()) {
      try {
        commandsOf.set(key, deps.markBackgroundCommands(key, halt));
      } catch (error) {
        commandsFailed(key, error);
      }
    }
    const toNotify: Array<{
      key: string;
      managerKey: string | undefined;
      lockWaitsLeft: string[];
      runNoticesCancelled: number;
      marked: Omit<HaltedSession, "sessionKey">;
    }> = [];
    for (const [key, managerKey] of managers) {
      // A turn of the event loop per session: a quiet with nothing to remove
      // settles without yielding, and a kill-all walks every session below
      // (re-check 2 of the background-command halt).
      await new Promise((resolve) => setImmediate(resolve));
      // One session that cannot be halted must not leave the rest awake.
      try {
        const quieted = await deps.quiet(key, params.stoppedAtMs);
        result.wakesRemoved += quieted.wakes.length;
        result.queuedInputsDropped += quieted.queuedInputs;
        // A queued lock claim is pending work too: its grant would wake the
        // session. A lock store that cannot be read does not stop the halt.
        const lockWaitsLeft = await deps.leaveLockQueues(key).catch((error: unknown) => {
          log.warn(
            {
              evt: BRANCH_HALT_EVENTS.sessionFailed,
              session: key,
              root: params.sessionKey,
              error: String(error),
            },
            "could not take this session out of its lock queues; the rest of the halt goes on",
          );
          return [] as string[];
        });
        result.lockWaitsLeft += lockWaitsLeft.length;
        // Pending run-notice URLs are pending wakes too: their post or expiry
        // would wake the session, so cancel them before the pending check and
        // halt the session when any were active (T-1212).
        let runNoticesCancelled = 0;
        if (deps.cancelRunNotices) {
          try {
            runNoticesCancelled = await deps.cancelRunNotices(key);
          } catch (error) {
            log.warn(
              {
                evt: BRANCH_HALT_EVENTS.sessionFailed,
                session: key,
                root: params.sessionKey,
                error: String(error),
              },
              "could not cancel this session's run-notice URLs; the rest of the halt goes on",
            );
          }
        }
        result.runNoticesCancelled += runNoticesCancelled;
        const pending: HaltReason[] = pendingReasons({
          running: params.stopped.has(key),
          runBelow: reached.has(key),
          wakes: quieted.wakes.length,
          commands: commandsOf.get(key)?.marked ?? 0,
          queuedInputs: quieted.queuedInputs,
          lockWaits: lockWaitsLeft.length,
          runNotices: runNoticesCancelled,
        });
        const named = params.includeSelf && params.endsSelf === true && key === params.sessionKey;
        const why: HaltReason[] = pending.length === 0 && named ? ["idle"] : pending;
        if (why.length === 0) {
          // Finished before the stop, with nothing pending: it keeps its status.
          result.left.push(key);
          continue;
        }
        // The wakes it removed are kept beside the halt, so a session that takes
        // this one's position over has them again (`team-chat/position-takeover.ts`).
        await deps.markHalted(key, {
          ...halt,
          ...(quieted.removed?.length ? { wakes: quieted.removed } : {}),
          ...(quieted.inputs?.length ? { inputs: quieted.inputs } : {}),
        });
        // Exits it is still owed go only now that it is halted; a session the
        // halt leaves keeps them (re-check 2).
        commandsOf.get(key)?.dropOwedExits();
        const label = deps.nameOf(key);
        toNotify.push({
          key,
          managerKey,
          lockWaitsLeft,
          runNoticesCancelled,
          marked: { ...(label ? { label } : {}), why, wakesRemoved: quieted.wakes.length },
        });
      } catch (error) {
        log.warn(
          {
            evt: BRANCH_HALT_EVENTS.sessionFailed,
            session: key,
            root: params.sessionKey,
            error: String(error),
          },
          "could not halt this session; the rest of the branch goes on",
        );
        result.failed.push(key);
      }
    }
    const reports = new Map(
      await Promise.all(
        [...commandsOf].map(
          async ([key, commands]) =>
            [key, await commands.end().catch((error: unknown) => commandsFailed(key, error))] as const,
        ),
      ),
    );
    for (const report of reports.values()) {
      result.commandsEnded += report.ended.length;
      result.commandsNotEnded.push(...report.notEnded);
    }
    for (const { key, managerKey, lockWaitsLeft, runNoticesCancelled, marked } of toNotify) {
      try {
        const text = buildManagerStopNotice({
          stopper,
          manager: managerKey ? nameOf(managerKey) : undefined,
          managerIsStopper: managerKey !== undefined && managerKey === params.stopperKey,
          ...(params.alone ? { alone: true } : {}),
          stoppedAtMs: params.stoppedAtMs,
          commandsEnded: reports.get(key)?.ended,
          lockWaitsLeft,
          runNoticesCancelled,
        });
        await deps.recordStop({
          sessionKey: key,
          text,
          idempotencyKey: `manager-stop:${key}:${params.stoppedAtMs}`,
        });
        // Running or idle: the halt knows who stopped it, which its run's end does not.
        if (params.includeSelf && key === params.sessionKey && deps.tellManager) {
          await deps
            .tellManager({
              sessionKey: key,
              ...(params.stopperKey ? { stopperKey: params.stopperKey } : {}),
              stoppedAtMs: params.stoppedAtMs,
            })
            .catch((error: unknown) => {
              log.warn(
                { evt: BRANCH_HALT_EVENTS.sessionFailed, session: key, error: String(error) },
                "could not tell the stopped session's manager; the halt stands",
              );
            });
        }
        result.halted.push(key);
        result.haltedSessions.push({ sessionKey: key, ...marked });
      } catch (error) {
        log.warn(
          {
            evt: BRANCH_HALT_EVENTS.sessionFailed,
            session: key,
            root: params.sessionKey,
            error: String(error),
          },
          "could not tell this session it was halted; the rest of the branch goes on",
        );
        result.failed.push(key);
      }
    }
    log.info(
      {
        evt: BRANCH_HALT_EVENTS.halted,
        root: params.sessionKey,
        sessions: result.halted.length,
        left: result.left.length,
        wakes: result.wakesRemoved,
        queued: result.queuedInputsDropped,
        lockWaits: result.lockWaitsLeft,
        runNoticesCancelled: result.runNoticesCancelled,
        commands: result.commandsEnded,
        commandsNotEnded: result.commandsNotEnded.length,
        failed: result.failed.length,
      },
      "a manager's stop halted its branch",
    );
    return result;
  } finally {
    markBeingHalted(halting, -1);
    // The halt is written (`haltedAt`) or left nothing to halt: the fence a stop
    // put up when it cut the turn has done its work (`halt-fence.ts`).
    for (const key of new Set([...halting, params.sessionKey])) {
      liftHaltFence(key, beganAtMs);
    }
  }
}
