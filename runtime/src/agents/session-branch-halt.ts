import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import {
  createSessionAncestryCheck,
  listEverySessionBelow,
  MAX_SUBTREE_DEPTH,
  type SessionTreeNode,
} from "../sessions/session-subtree.js";

/**
 * A manager's stop holds: after the runs are stopped, every session in the
 * stopped branch is halted, idle ones included.
 *
 * In arc run 1 on mai (2026-11-10) the stop ended the running worker at once,
 * but the halted manager was idle, so the stop reached nothing of it. Its own
 * timer woke it ten minutes later; nothing told it it had been halted, so it
 * read its stopped worker as stalled, replaced it and finished the cancelled
 * work. Halting a session therefore does two things, whether or not it had a
 * run to stop: its pending wakes are removed (`session-wakes.ts`), and it is
 * told, in one entry it reads at its next model call, that its manager stopped
 * it and that only its manager resumes it.
 *
 * The branch is the one the stop walked: the stopped session, unless it is a
 * coding-harness session whose turn a stop leaves, and every session the
 * listing puts below it that the stored links prove is there. A stale row
 * claiming a place in the branch is not halted; neither is anything above.
 */

export const BRANCH_HALT_EVENTS = {
  halted: "branch-halt",
  sessionFailed: "branch-halt-session-failed",
} as const;

export type BranchHaltDeps = {
  /** Remove the wakes a session set; the ids removed. */
  cancelWakes: (sessionKey: string) => Promise<string[]>;
  /** Queue the stop notice into a session's transcript, behind its stopped run. */
  recordStop: (params: { sessionKey: string; text: string; idempotencyKey: string }) => Promise<void>;
  /** Every session below, a page at a time. */
  listBelow?: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  /** Proves sessions below one ancestor by the stored links. */
  belowCheck?: (ancestorKey: string) => (sessionKey: string) => boolean;
  log?: TaggedLogger;
};

export type BranchHaltResult = {
  /** The sessions halted, the stopped one first. */
  halted: string[];
  wakesCancelled: number;
  /** Sessions the halt could not finish; each was logged. */
  failed: string[];
};

/** The entry a halted session reads at its next model call. */
export function buildManagerStopNotice(params: { stoppedBy: string; stoppedAtMs: number }): string {
  const at = Number.isFinite(params.stoppedAtMs) ? new Date(params.stoppedAtMs).toISOString() : "an unknown time";
  return (
    `Your manager, ${params.stoppedBy}, stopped this session and everything below it at ${at}. ` +
    "Do nothing more on the work that was stopped until your manager tells you to resume. " +
    "A message from your manager resumes you; a timer or callback that wakes you does not."
  );
}

let defaultLog: TaggedLogger | undefined;

function haltLog(): TaggedLogger {
  defaultLog ??= createTaggedLogger(createSubsystemLogger("agents/branch-halt"), "branch-halt");
  return defaultLog;
}

/** The sessions a stop of `sessionKey` halts, the stopped one first, each once. */
function branchSessions(params: {
  sessionKey: string;
  includeSelf: boolean;
  listBelow: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  isBelow: (sessionKey: string) => boolean;
}): string[] {
  const keys = new Set<string>(params.includeSelf ? [params.sessionKey] : []);
  for (const page of params.listBelow(params.sessionKey)) {
    for (const node of page) {
      if (node.kind === "acp" || !params.isBelow(node.key)) {
        continue;
      }
      keys.add(node.key);
    }
  }
  return [...keys];
}

export async function haltSessionBranch(params: {
  /** The session the manager stopped. */
  sessionKey: string;
  /** False when the stopped session is a coding harness, whose turn is left. */
  includeSelf: boolean;
  /** The manager, as the halted sessions should read it: its label, else its key. */
  stoppedBy: string;
  stoppedAtMs: number;
  deps: BranchHaltDeps;
}): Promise<BranchHaltResult> {
  const { deps } = params;
  const log = deps.log ?? haltLog();
  const result: BranchHaltResult = { halted: [], wakesCancelled: 0, failed: [] };
  let keys: string[];
  try {
    keys = branchSessions({
      sessionKey: params.sessionKey,
      includeSelf: params.includeSelf,
      listBelow: deps.listBelow ?? ((key) => listEverySessionBelow({ sessionKey: key, maxDepth: MAX_SUBTREE_DEPTH })),
      isBelow: (deps.belowCheck ?? ((key) => createSessionAncestryCheck({ ancestorKey: key })))(params.sessionKey),
    });
  } catch (error) {
    // The branch could not be read: the stopped session itself is still halted.
    log.warn(
      { evt: BRANCH_HALT_EVENTS.sessionFailed, session: params.sessionKey, error: String(error) },
      "the branch below could not be read; only the stopped session is halted",
    );
    keys = params.includeSelf ? [params.sessionKey] : [];
    result.failed.push(params.sessionKey);
  }
  const text = buildManagerStopNotice({ stoppedBy: params.stoppedBy, stoppedAtMs: params.stoppedAtMs });
  for (const key of keys) {
    // One session that cannot be halted must not leave the rest awake.
    try {
      const removed = await deps.cancelWakes(key);
      result.wakesCancelled += removed.length;
      await deps.recordStop({ sessionKey: key, text, idempotencyKey: `manager-stop:${key}:${params.stoppedAtMs}` });
      result.halted.push(key);
    } catch (error) {
      log.warn(
        { evt: BRANCH_HALT_EVENTS.sessionFailed, session: key, root: params.sessionKey, error: String(error) },
        "could not halt this session; the rest of the branch goes on",
      );
      result.failed.push(key);
    }
  }
  log.info(
    {
      evt: BRANCH_HALT_EVENTS.halted,
      root: params.sessionKey,
      sessions: result.halted.length,
      wakes: result.wakesCancelled,
      failed: result.failed.length,
    },
    "a manager's stop halted its branch",
  );
  return result;
}
